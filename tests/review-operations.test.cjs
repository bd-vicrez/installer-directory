const test = require("node:test"),
  assert = require("node:assert/strict"),
  load = require("./load-module.cjs");
const { NextRequest } = require("next/server");
const { deriveActions, decorateActions } = load("lib/action-queue.ts");
const { claimRecoveryStatus } = load("lib/claim-recovery.ts");
const actor = "Vicrez Installer Agent (AI)";
test("shop lookup preserves ordering and keeps inboxes, holds and unknowns private", async () => {
  const row = {
    status: "active",
    quote_routing_enabled: true,
    routing_email: "private@example.test",
  };
  const rows = [
    { ...row, id: "b" },
    { ...row, id: "c", owner_inquiry_paused: true },
    { ...row, id: "d", google_status: "CLOSED_TEMPORARILY" },
    { ...row, id: "a", routing_email: "second@example.test" },
  ];
  let limited = false,
    response = [true, null];
  const { GET } = load("app/api/quote-availability/batch/route.ts", {
    "@/lib/db-pool": { getPool: () => ({ query: async () => ({ rows }) }) },
    "@/lib/directory-rfq": {
      withinRateLimit: async () => !limited,
      rfqFetch: async (path, body) => {
        assert.equal(
          body.recipients.join(","),
          "private@example.test,second@example.test",
        );
        return Response.json({ available: response });
      },
    },
  });
  const get = (params) =>
    GET(new NextRequest("https://example.test/?" + params));
  for (const p of [
    "",
    "id=one&id=one",
    "id=a@b.test",
    Array.from({ length: 25 }, (_, i) => "id=" + i).join("&"),
  ])
    assert.equal((await get(p)).status, 400);
  const params = "id=a&id=b&id=c&id=d&id=e";
  const result = await get(params);
  assert.match(result.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await result.json(), {
    available: [null, true, false, false, false],
  });
  for (response of [[], [true, "1"], null])
    assert.equal((await get(params)).status, 503);
  limited = true;
  assert.equal((await get(params)).status, 429);
});
test("quote options fail closed and widening works with restored custom distances", () => {
  const { wider, parseAvailability, availabilityLabel } = load(
    "lib/quote-options.ts",
  );
  assert.deepEqual(
    [10, 20, 25, 50, 100, 250].map(wider),
    [25, 25, 50, 100, 250, 250],
  );
  assert.throws(() => parseAvailability(["a", "b"], [true]));
  assert.equal(parseAvailability(["a"], ["true"]).a, "unknown");
  assert.match(availabilityLabel("direct", false), /No contact/);
});
test("use a worker deadline only for automation, and a default only on unassigned holds or pending owner corrections", () => {
  const now = Date.now(),
    old = new Date(now - 2 * 86400000),
    next = new Date(now + 86400000);
  const reviewer = { id: "reviewer", display_name: "QA reviewer" };
  const items = deriveActions({
    claims: [{ id: "c", status: "needs_information", submitted_at: old }],
    corrections: [
      { id: "p", status: "pending", created_at: old },
      { id: "r", status: "approved", created_at: old },
    ],
  });
  const a = {
    task_key: "claim:c",
    actor,
    automation_owner: actor,
    due_at: old,
    next_check_at: next,
    automation_state: "awaiting_business_confirmation",
  };
  const q = decorateActions(items, [a], now, reviewer);
  assert.equal(q.length, 2);
  assert.equal(q[0].kind, "correction");
  assert.equal(q[0].assigned_to, "reviewer");
  assert.equal(q[1].overdue, false);
  assert.equal(q[1].lane, "shop");
  assert.equal(q[1].assigned_to, null);
  const held = decorateActions(
    items,
    [{ ...a, automation_paused: true }],
    now,
    reviewer,
  ).find((x) => x.kind === "claim");
  assert.equal(held.lane, "staff");
  assert.equal(held.overdue, true);
  assert.equal(held.assigned_to, "reviewer");
  const human = decorateActions(
    items,
    [{ ...a, actor: "human", assigned_to: "current" }],
    now,
    reviewer,
  ).find((x) => x.kind === "claim");
  assert.equal(human.assigned_to, "current");
  assert.equal(human.overdue, true);
});
test("recovery never unpauses a human assignment, owner edit, inactive shop or conflict", () => {
  const row = {
    status: "needs_information",
    owner_name: actor,
    reviewer: actor,
    assignment_actor: actor,
    automation_state: "staff_attention",
    relationship: "owner",
    recovery_count: 0,
    evidence: {
      decision: { reason: "business_contact_not_corroborated" },
      automatic_recheck: { matches: true, reason: "business_website_domain" },
    },
  };
  assert.equal(claimRecoveryStatus(row).can_requeue, true);
  for (const extra of [
    { assigned_to: "staff" },
    { consent_version: "owner-profile-v1" },
    { owner_grant_id: "x" },
    { active_listing: false },
    { ownership_conflict: true },
    { recovery_count: 3 },
  ])
    assert.equal(claimRecoveryStatus({ ...row, ...extra }).can_requeue, false);
});
test("monitor escalates once, resets recovery on interruption and waits for sustained health", () => {
  const { incidentStep } = load("lib/quote-delivery-alerts.ts");
  const start = new Date("2026-01-01"),
    now = start.getTime() + 6 * 3600000;
  assert.equal(incidentStep({}, false, now), "opened");
  const a = { opened_at: start };
  assert.equal(incidentStep(a, false, now - 1), "idle");
  assert.equal(incidentStep(a, false, now), "escalated");
  a.escalated_at = new Date(now);
  assert.equal(incidentStep(a, false, now + 86400000), "idle");
  assert.equal(incidentStep(a, true, now), "verifying");
  a.healthy_since = new Date(now);
  assert.equal(incidentStep(a, true, now + 60000), "idle");
  assert.equal(incidentStep(a, false, now + 60000), "interrupted");
  assert.equal(incidentStep(a, true, now + 900000), "recovered");
});
test("confirmed delivery supersedes only the original automatic warning", async () => {
  const origin = "https://example.test";
  const row = {
    state: "new",
    actor: "Vicrez quote delivery monitor",
    public_message:
      "Your request is saved, but notification delivery needs review. No shop receipt or appointment is confirmed.",
  };
  let status = "provider_delivered";
  const { POST } = load("app/api/inquiry-progress/route.ts", {
    "@/lib/db": { getPool: () => ({ query: async () => ({ rows: [row] }) }) },
    "@/lib/directory-rfq": {
      withinRateLimit: async () => true,
      rfqFetch: async () => Response.json({ status, submission_id: 45 }),
    },
  });
  const view = async () =>
    (
      await POST(
        new NextRequest(origin, {
          method: "POST",
          headers: { origin, "Content-Type": "application/json" },
          body: JSON.stringify({ action: "view", token: "a".repeat(45) }),
        }),
      )
    ).json();
  const latest = await view();
  assert.equal(latest.staff_update, null);
  assert.equal(latest.submission_id, undefined);
  status = "provider_accepted";
  assert.equal((await view()).staff_update.public_message, row.public_message);
  status = "provider_delivered";
  row.actor = "human";
  assert.equal((await view()).staff_update.public_message, row.public_message);
});

import type { Pool } from "pg";
import { rfqFetch, UUID } from "./directory-rfq";
import { InputError, textField } from "./onboarding";
import { listingFreshness } from "./listing-freshness";
import { pilotMissing } from "./pilot";
export const ACTION_KINDS = [
  "application",
  "claim",
  "correction",
  "inquiry",
  "pilot",
  "notification",
  "operation",
  "freshness",
];
export type ActionItem = {
  key: string;
  kind: string;
  record_id: string;
  title: string;
  reason: string;
  href: string;
  source_due_at: string | null;
  priority: "urgent" | "normal";
  created_at: string;
  source_status: string;
  source_updated_at: string;
  assigned_to?: string | null;
  assignee?: string | null;
  assignee_active?: boolean;
  due_at?: string | null;
  workflow?: string;
  note?: string;
  version?: number;
  overdue?: boolean;
};
const iso = (v: any) => new Date(v).toISOString();
const addHours = (v: any, h: number) =>
  new Date(new Date(v).getTime() + h * 3600000).toISOString();
// SQLite timestamps are UTC even when they lack an explicit suffix.
const sqliteDate = (v: string) =>
  v && !/[Zz]|[+-]\d\d:\d\d$/.test(v) ? v.replace(" ", "T") + "Z" : v;
export function deriveActions(data: any, now = Date.now()): ActionItem[] {
  const items: ActionItem[] = [];
  const add = (
    kind: string,
    row: any,
    title: string,
    reason: string,
    href: string,
    due: string | null,
    urgent = false,
  ) =>
    items.push({
      key: kind + ":" + row.id,
      kind,
      record_id: String(row.id),
      title,
      reason,
      href,
      source_due_at: due,
      priority: urgent ? "urgent" : "normal",
      created_at: iso(row.created_at),
      source_status: row.status || "",
      source_updated_at: iso(row.updated_at || row.created_at),
    });
  for (const row of data.applications || [])
    if (["pending", "needs_information"].includes(row.status))
      add(
        "application",
        {
          ...row,
          created_at: row.submitted_at,
          updated_at: row.reviewed_at || row.submitted_at,
        },
        row.business_name + " · " + row.application_id,
        row.status === "needs_information"
          ? "Applicant information needed"
          : "Application review needed",
        "/admin/applications#request-" + encodeURIComponent(row.id),
        addHours(row.submitted_at, 24),
      );
  for (const row of data.claims || [])
    if (["pending", "needs_information", "verified"].includes(row.status))
      add(
        "claim",
        {
          ...row,
          created_at: row.submitted_at,
          updated_at: row.reviewed_at || row.submitted_at,
        },
        row.business_name + " · CLM-" + row.id.slice(0, 8).toUpperCase(),
        row.owner_grant_id
          ? "Owner profile changes awaiting review"
          : "Ownership or listing correction review",
        "/admin/claims#request-" + encodeURIComponent(row.id),
        addHours(row.submitted_at, 24),
      );
  for (const row of data.corrections || [])
    if (row.status === "pending")
      add(
        "correction",
        row,
        row.business_name + " · " + row.reference,
        "Review the owner's proposed listing corrections",
        "/admin/claims#correction-review",
        addHours(row.created_at, 24),
      );
  const followups = new Map(
    (data.followups || []).map((r: any) => [String(r.submission_id), r]),
  );
  for (const r of data.inquiries || []) {
    if (["closed", "withdrawn"].includes(r.customer_state)) continue;
    const f: any = followups.get(String(r.submission_id)),
      created = sqliteDate(r.created_at),
      latestReply = r.last_response_at ? sqliteDate(r.last_response_at) : null;
    const terminal = f && ["booked", "declined"].includes(f.state),
      unhandledReply =
        latestReply &&
        (!f ||
          new Date(latestReply).getTime() > new Date(f.updated_at).getTime());
    const routing =
      ["failed", "needs_review"].includes(r.routing_state) ||
      Number(r.failed_deliveries) > 0;
    const unsent =
      Number(r.pending_deliveries) > 0 &&
      now - new Date(created).getTime() > 3600000;
    const unanswered = Number(r.unanswered_over_48h) > 0;
    const due = f?.next_followup_at ? iso(f.next_followup_at) : null;
    const alternative =
      r.customer_state === "alternative_requested" &&
      (!f ||
        Date.parse(sqliteDate(r.customer_action_at)) >
          Date.parse(f.updated_at));
    if (terminal && !due && !unhandledReply && !alternative) continue;
    let reason = alternative
      ? "Customer requested help finding another shop"
      : routing
        ? "Routing or notification delivery needs review"
        : unhandledReply
          ? "New shop response needs staff review"
          : r.escalation_due && !terminal
            ? "Escalation: no shop response after 72 elapsed hours"
            : unsent
              ? "Notification still pending after one hour"
              : unanswered
                ? "No shop response recorded after 48 hours; check direct conversations"
                : due
                  ? "Scheduled customer/shop follow-up"
                  : !f || f.state === "new"
                    ? "Saved inquiry needs initial follow-up"
                    : f.state === "quoted"
                      ? "Estimate sent; record the customer decision"
                      : "Contact started; record the next outcome";
    const sourceDue =
      due ||
      (unhandledReply ? addHours(latestReply, 24) : addHours(created, 48));
    add(
      "inquiry",
      {
        id: r.submission_id,
        created_at: created,
        updated_at: latestReply || f?.updated_at || created,
        status: f?.state || "new",
      },
      "VZ-" + r.submission_id + " · " + r.service,
      reason,
      "/admin/inquiries?request=" + r.submission_id,
      sourceDue,
      !!alternative ||
        (!terminal && (routing || unsent || unanswered || r.escalation_due)),
    );
  }
  for (const r of data.freshness || []) {
    const fresh = listingFreshness(r, now);
    if (fresh.current) continue;
    add(
      "freshness",
      {
        id: r.id,
        created_at: r.owner_granted_at || r.updated_at,
        status: "confirmation_needed",
      },
      r.business_name,
      "Owner must reconfirm current services, hours and availability",
      "/admin/owners#shop-" + encodeURIComponent(r.id),
      fresh.last_confirmed_at
        ? fresh.details_unchanged
          ? fresh.next_due_at
          : iso(r.updated_at)
        : addHours(r.owner_granted_at, 168),
    );
  }
  for (const r of data.pilot || []) {
    const missing = pilotMissing(r.evidence, r),
      active = r.decision === "active" && !missing.length;
    if (active || ["paused", "declined"].includes(r.decision)) continue;
    const notice = r.outreach_state,
      reason =
        r.decision === "active"
          ? "Participation evidence or current contact needs revalidation"
          : notice
            ? "Invitation " + notice + "; awaiting shop confirmation"
            : "Pilot candidate needs participation review";
    add(
      "pilot",
      {
        ...r,
        id: r.installer_id,
        created_at: r.created_at || r.updated_at,
        status: r.decision,
      },
      r.business_name,
      reason,
      "/admin/pilot#shop-" + encodeURIComponent(r.installer_id),
      notice ? addHours(r.outreach_at, 7 * 24) : null,
      r.decision === "active",
    );
  }
  for (const r of data.notifications || [])
    add(
      "notification",
      { ...r, created_at: r.created_at, status: r.state },
      r.reference + " · " + r.kind,
      "Notification " +
        r.state +
        ": " +
        (r.last_error || "Review provider evidence before retrying"),
      "/admin/operations",
      iso(r.created_at),
      true,
    );
  for (const r of data.runs || []) {
    const age = now - new Date(r.checked_at).getTime();
    const maxAge =
      r.name === "backup"
        ? 36 * 3600000
        : ["installer-verification", "installer-support-sync", "installer-decisions"].includes(r.name)
          ? 2 * 3600000
          : [
                "installer-agent",
                "contact-health",
                "candidate-promotion",
              ].includes(r.name)
            ? 30 * 3600000
            : 15 * 60000;
    if (r.ok && age < maxAge) continue;
    add(
      "operation",
      {
        id: r.name,
        created_at: r.checked_at,
        status: r.ok ? "stale" : "failed",
      },
      r.name.replaceAll("-", " ") + " check",
      r.ok
        ? "Scheduled check is overdue"
        : "Scheduled check reported a failure",
      "/admin/operations",
      iso(r.checked_at),
      true,
    );
  }
  return items;
}
export function decorateActions(
  items: ActionItem[],
  assignments: any[],
  now = Date.now(),
  reviewer?: { id: string; display_name: string },
) {
  const byKey = new Map(assignments.map((a) => [a.task_key, a]));
  return items
    .map((item) => {
      const a = byKey.get(item.key),
        agent = a?.actor === "Vicrez Installer Agent (AI)" && !a.assigned_to,
        escalated = agent && item.kind === "application" && a.automation_state === "staff_attention",
        automatic = agent && !escalated && !a.automation_paused && a.automation_owner,
        autoDue =
          automatic &&
          a.next_check_at &&
          ["application", "claim"].includes(item.kind),
        due = autoDue
          ? iso(a.next_check_at)
          : a?.due_at
            ? iso(a.due_at)
            : item.source_due_at;
      // Resolve a default at read time. Never seize human work or turn a
      // recoverable hold into a manual override just by loading the queue.
      const fallback =
        reviewer &&
        !a?.assigned_to &&
        (escalated || (!a && item.kind === "correction") ||
          (agent && item.kind === "claim" && a.automation_paused))
          ? reviewer
          : null;
      const lane = automatic
        ? [
            "awaiting_business_confirmation",
            "awaiting_information",
            "needs_information",
          ].includes(a.automation_state)
          ? "shop"
          : "automatic"
        : !agent && a?.workflow === "waiting"
          ? "waiting"
          : "staff";
      return {
        ...item,
        assigned_to: a?.assigned_to || fallback?.id || null,
        assignee: a?.display_name || fallback?.display_name || null,
        default_reviewer: !!fallback,
        lane,
        automatic_due: !!autoDue,
        review_step: agent ? a.next_step : null,
        assignee_active: a?.assignee_active ?? true,
        due_at: due,
        custom_due_at: autoDue ? null : a?.due_at ? iso(a.due_at) : null,
        workflow: a?.workflow || "open",
        note: a?.note || "",
        version: a?.version || 0,
        automation_owner: automatic || null,
        escalation_owner: a?.escalation_owner || null,
        automation_state: a?.automation_state || null,
        support_ticket_id: a?.zendesk_ticket_id || null,
        overdue: !!due && new Date(due).getTime() < now,
      };
    })
    .sort(
      (a, b) =>
        Number(b.priority === "urgent") - Number(a.priority === "urgent") ||
        Number(b.overdue) - Number(a.overdue) ||
        (a.due_at ? Date.parse(a.due_at) : Infinity) -
          (b.due_at ? Date.parse(b.due_at) : Infinity) ||
        a.key.localeCompare(b.key),
    );
}
export async function loadActionQueue(pool: Pool) {
  const warnings: string[] = [];
  const [
    applications,
    claims,
    followups,
    pilot,
    notifications,
    runs,
    assignments,
    staff,
    freshness,
    corrections,
  ] = await Promise.all([
    pool.query(
      "SELECT id,application_id,business_name,status,submitted_at,reviewed_at FROM applications WHERE status IN ('pending','needs_information') ORDER BY submitted_at LIMIT 1001",
    ),
    pool.query(
      "SELECT c.id,c.status,c.owner_grant_id,c.submitted_at,c.reviewed_at,i.business_name FROM directory_claims c JOIN installers i ON i.id=c.installer_id WHERE c.status IN ('pending','needs_information','verified') ORDER BY c.submitted_at LIMIT 1001",
    ),
    pool.query(
      "SELECT submission_id,state,next_followup_at,updated_at FROM directory_inquiry_followup",
    ),
    pool.query(
      `SELECT p.*,i.business_name,i.status,i.routing_email,i.quote_routing_enabled,i.owner_inquiry_paused,i.google_status,n.state AS outreach_state,o.queued_at AS outreach_at FROM directory_shop_pilot p JOIN installers i ON i.id=p.installer_id LEFT JOIN directory_pilot_outreach o ON o.installer_id=p.installer_id AND o.campaign='installer-pilot-2026-09' LEFT JOIN directory_notifications n ON n.id=o.notification_id ORDER BY p.updated_at LIMIT 1001`,
    ),
    pool.query(
      "SELECT id,kind,reference,state,last_error,created_at FROM directory_notifications WHERE state IN ('failed','not_delivered','uncertain','held') ORDER BY created_at LIMIT 1001",
    ),
    pool.query(
      "SELECT name,checked_at,ok FROM directory_operation_runs WHERE name IN ('backup','notifications','notification-delivery','operations-client','installer-agent','installer-verification','contact-health','candidate-promotion','quote-delivery')",
    ),
    pool.query(
      "SELECT a.*,s.display_name,s.active AS assignee_active,c.owner_name AS automation_owner,c.escalation_owner,c.state AS automation_state,c.paused AS automation_paused,c.zendesk_ticket_id,c.next_check_at,c.next_step FROM directory_action_assignments a LEFT JOIN directory_staff_users s ON s.id=a.assigned_to LEFT JOIN directory_automation_cases c ON c.task_key=a.task_key",
    ),
    pool.query(
      "SELECT u.id,u.username,u.display_name,u.username=s.review_username AS is_reviewer FROM directory_staff_users u LEFT JOIN directory_security_settings s ON s.id=1 WHERE u.active ORDER BY u.display_name",
    ),
    pool.query(
      "SELECT i.*,(SELECT MIN(g.created_at) FROM directory_owner_grants g WHERE g.installer_id=i.id AND g.active) AS owner_granted_at FROM installers i WHERE i.status='active' AND EXISTS(SELECT 1 FROM directory_owner_grants g WHERE g.installer_id=i.id AND g.active) ORDER BY i.owner_reconfirmed_at NULLS FIRST LIMIT 1001",
    ),
    pool.query(
      "SELECT c.id,c.reference,c.created_at,c.status,i.business_name FROM directory_listing_corrections c JOIN installers i ON i.id=c.installer_id WHERE c.status='pending' ORDER BY c.created_at LIMIT 1001",
    ),
  ]);
  let inquiries: any[] = [];
  try {
    const r = await rfqFetch("/internal/directory-rfq/action-items");
    if (!r.ok) throw Error();
    const data = await r.json();
    if (!Array.isArray(data.items)) throw Error();
    inquiries = data.items;
    if (data.limited)
      warnings.push("Only the newest 5,000 inquiry records are included.");
    if (data.worker_recent === false)
      warnings.push("The inquiry delivery worker has not checked in recently.");
  } catch {
    warnings.push(
      "Inquiry service unavailable. Inquiry tasks are missing from this view; retry before assessing the full queue.",
    );
  }
  for (const [label, rows] of [
    ["Applications", applications.rows],
    ["Ownership requests", claims.rows],
    ["Listing corrections", corrections.rows],
    ["Pilot candidates", pilot.rows],
    ["Notification issues", notifications.rows],
    ["Listing freshness", freshness.rows],
  ] as const)
    if (rows.length > 1000)
      warnings.push(label + ": the oldest 1,000 records are shown.");
  const items = decorateActions(
    deriveActions({
      applications: applications.rows.slice(0, 1000),
      claims: claims.rows.slice(0, 1000),
      corrections: corrections.rows.slice(0, 1000),
      followups: followups.rows,
      pilot: pilot.rows.slice(0, 1000),
      notifications: notifications.rows.slice(0, 1000),
      runs: runs.rows,
      inquiries,
      freshness: freshness.rows.slice(0, 1000),
    }),
    assignments.rows,
    Date.now(),
    staff.rows.find((u) => u.is_reviewer),
  );
  return {
    items,
    staff: staff.rows,
    warnings,
    checked_at: new Date().toISOString(),
  };
}
export function actionInput(b: any) {
  const kind = textField(b.kind, "task type", 1, 30),
    record_id = textField(b.record_id, "task reference", 1, 100);
  if (
    !ACTION_KINDS.includes(kind) ||
    !["open", "in_progress", "waiting"].includes(b.workflow) ||
    !Number.isInteger(b.version) ||
    b.version < 0
  )
    throw new InputError("Choose a current task and work status.");
  if (b.assigned_to !== null && !UUID.test(b.assigned_to || ""))
    throw new InputError(
      "Choose an active named staff account, or leave unassigned.",
    );
  if (b.due_at !== null && typeof b.due_at !== "string")
    throw new InputError("Choose a valid due date.");
  const due = b.due_at ? new Date(b.due_at) : null;
  if (
    due &&
    (!Number.isFinite(due.getTime()) ||
      Math.abs(due.getTime() - Date.now()) > 366 * 86400000)
  )
    throw new InputError("Choose a due date within one year.");
  if (b.workflow === "waiting" && !due)
    throw new InputError("Set a follow-up date for a waiting task.");
  return {
    kind,
    record_id,
    key: kind + ":" + record_id,
    assigned_to: b.assigned_to,
    due_at: due ? due.toISOString() : null,
    workflow: b.workflow,
    note: textField(b.note, "work note", 10, 1500),
    version: b.version,
  };
}

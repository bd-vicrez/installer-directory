// Run on a disposable schema with the review migration installed.
const fs = require("node:fs"),
  assert = require("node:assert/strict"),
  crypto = require("node:crypto");
const { NextRequest } = require("next/server");
const load = require("./load-module.cjs");
const cfg = JSON.parse(fs.readFileSync(process.env.INSTALLER_QA_CONFIG));
assert.equal(cfg.host, "127.0.0.1");
assert.equal(cfg.dbname, "installer_agent_qa");
const db = new (require("pg").Pool)({
  ...cfg,
  database: cfg.dbname,
  ssl: false,
});
const email = "qa.reviewer@vicrez.com";
process.env.ADMIN_SECRET = crypto.randomBytes(40).toString("hex");
process.env.DIRECTORY_STAFF_ALERT_EMAILS = "qa@vicrez.com";
const admin = {
  requireAdmin: async () => null,
  adminIdentity: () => ({ username: "administrator" }),
  generateToken: () => "test",
};
let health = true;
const mocks = {
  "@/lib/db": { getPool: () => db },
  "@/lib/admin-auth": admin,
  "@/lib/directory-rfq": {
    UUID: /^[a-z0-9-]{36}$/,
    withinRateLimit: async () => true,
    rfqFetch: async (path) =>
      Response.json(
        path.endsWith("delivery-monitor")
          ? { enabled: true, provider_evidence_ok: health, alerts: [] }
          : { items: [], worker_recent: true },
      ),
  },
};
const api = load("app/api/admin/security/route.ts", mocks);
const actions = load("app/api/admin/actions/route.ts", mocks);
const { staffLogin } = load("lib/staff-login.ts", mocks);
const { totpCode } = load("lib/staff-security.ts");
const { operationHealth, queueStaffDigest } = load(
  "lib/operations-health.ts",
  mocks,
);
const { queueQuoteDeliveryAlerts } = load(
  "lib/quote-delivery-alerts.ts",
  mocks,
);
const origin = "https://example.test",
  req = (body) =>
    new NextRequest(origin, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify(body),
    });
async function main() {
  const op = () => queueQuoteDeliveryAlerts(db);
  health = false;
  assert.equal(
    (await Promise.all([op(), op(), op()])).reduce((s, r) => s + r.queued, 0),
    1,
  );
  await db.query(
    "UPDATE directory_quote_monitor_state SET opened_at=now()-interval '7 hours'",
  );
  assert.equal((await op()).queued, 1);
  assert.equal((await op()).queued, 0);
  health = true;
  assert.equal((await op()).queued, 0);
  await db.query(
    "UPDATE directory_quote_monitor_state SET healthy_since=now()-interval '16 minutes',last_check_at=now()-interval '15 minutes'",
  );
  assert.equal((await op()).queued, 0);
  await db.query(
    "UPDATE directory_quote_monitor_state SET healthy_since=now()-interval '16 minutes'",
  );
  assert.equal((await op()).queued, 1);
  assert.equal((await op()).queued, 0);
  assert.equal(
    (
      await db.query(
        "SELECT * FROM directory_notifications WHERE outcome='staff_recovered'",
      )
    ).rows.length,
    1,
  );
  console.log(
    "PASS overlapping incidents, single escalation and sustained recovery",
  );
  const username = email,
    password = crypto.randomBytes(24).toString("hex"),
    body = {
      action: "start",
      display_name: "Test reviewer",
      username,
      password,
    };
  assert.equal(
    (await api.POST(req({ ...body, username: "user@outside.test" }))).status,
    400,
  );
  const setup = await (await api.POST(req(body))).json();
  assert.ok(setup.secret);
  assert.equal(
    (await db.query("SELECT count(*) FROM directory_staff_users")).rows[0]
      .count,
    "0",
  );
  const code = totpCode(setup.secret, Math.floor(Date.now() / 30000));
  const confirm = {
    action: "confirm",
    enrollment_id: setup.enrollment_id,
    code,
  };
  const enroll = await (await api.POST(req(confirm))).json();
  assert.ok(enroll.success);
  assert.equal((await api.POST(req(confirm))).status, 400);
  assert.equal((await api.POST(req(body))).status, 409);
  assert.equal(await staffLogin(username, password, code), null);
  const user = await staffLogin(username, password, enroll.recovery_codes[0]);
  assert.ok(user.id);
  assert.equal(
    await staffLogin(username, password, enroll.recovery_codes[0]),
    null,
  );
  assert.ok(
    await staffLogin(
      username,
      password,
      totpCode(setup.secret, Math.floor(Date.now() / 30000) + 1),
    ),
  );
  const settings = await (await api.GET(req({}))).json();
  assert.equal(settings.named_only, false);
  assert.equal(settings.users.length, 1);
  assert.equal(settings.review_username, email);
  console.log(
    "PASS email account, MFA, duplicate prevention, recovery code and replay checks",
  );
  const grant = crypto.randomUUID(),
    fix = crypto.randomUUID(),
    cid = crypto.randomUUID(),
    actor = "Vicrez Installer Agent (AI)";
  await db.query(
    "INSERT INTO installers(id,legacy_id,business_name,slug,city,state,zip_code,phone,date_added,updated_at) VALUES ('a','a','Test shop','test-shop','Spring','TX','77373','5555555555','today',now())",
  );
  await db.query(
    "INSERT INTO directory_owner_grants(id,installer_id,email,name,evidence_kind,evidence_id,actor,note) VALUES($1,'a','owner@example.test','Test','claim','test','test','test')",
    [grant],
  );
  await db.query(
    "INSERT INTO directory_listing_corrections(id,reference,request_id,installer_id,grant_id,grant_version,payload_hash,snapshot_hash,before_data,changes,note,location_hash) VALUES($1,'FIX-QA',$1,'a',$2,1,'qa','qa','{}','{}','qa','qa')",
    [fix, grant],
  );
  await db.query(
    "INSERT INTO directory_claims(id,request_id,payload_hash,installer_id,name,email,relationship,correction,consent_version,status,reviewer) VALUES($1,$1,'qa','a','QA','qa@example.test','owner','qa','listing-claim-v1','needs_information',$2)",
    [cid, actor],
  );
  await db.query(
    "INSERT INTO directory_automation_cases(task_key,kind,record_id,owner_name,escalation_owner,state,next_step,next_check_at,paused) VALUES($1,'claim',$2,$3,'test','staff_attention','held',now(),true)",
    ["claim:" + cid, cid, actor],
  );
  await db.query(
    "INSERT INTO directory_action_assignments(task_key,kind,record_id,actor) VALUES ($1,'claim',$2,$3)",
    ["claim:" + cid, cid, actor],
  );
  const { queueCorrectionNotices } = load("lib/operations-health.ts", mocks);
  assert.equal(await queueCorrectionNotices(db), 1);
  assert.equal(await queueCorrectionNotices(db), 0);
  const notice = (
    await db.query(
      "SELECT * FROM directory_notifications WHERE reference='FIX-QA'",
    )
  ).rows[0];
  assert.equal(notice.kind, "staff");
  assert.equal(notice.recipient, "qa@vicrez.com");
  const list = async () => (await (await actions.GET(req({}))).json()).items;
  const items = await list();
  for (const kind of ["claim", "correction"])
    assert.equal(items.find((i) => i.kind === kind).assigned_to, user.id);
  const save = () =>
    actions.PATCH(
      req({
        kind: "correction",
        record_id: fix,
        workflow: "open",
        note: "Independent review",
        version: 0,
        assigned_to: user.id,
        due_at: null,
      }),
    );
  assert.equal((await save()).status, 200);
  assert.equal((await save()).status, 409);
  assert.equal((await operationHealth(db)).counts.corrections_pending, 1);
  assert.ok((await queueStaffDigest(db)).actionable > 0);
  await db.query("UPDATE directory_listing_corrections SET status='approved'");
  assert.equal(
    (await list()).some((i) => i.kind === "correction"),
    false,
  );
  await db.query("UPDATE directory_staff_users SET active=false");
  assert.equal(
    (await list()).find((i) => i.kind === "claim").assigned_to,
    null,
  );
  console.log(
    "PASS ownership defaults, staff takeover, stale saves, corrections, digest and inactive staff",
  );
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.end());

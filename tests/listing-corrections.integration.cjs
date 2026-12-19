// Only run against a freshly provisioned, empty local test database.
const assert = require("node:assert/strict"),
  fs = require("node:fs");
const { Pool } = require("pg"),
  { randomUUID, createHash } = require("node:crypto");
const { NextRequest } = require("next/server");
const load = require("./load-module.cjs");
const cfg = JSON.parse(
  fs.readFileSync(process.env.INSTALLER_QA_CONFIG, "utf8"),
);
assert.equal(cfg.host, "127.0.0.1");
assert.equal(cfg.dbname, "installer_agent_qa");
const pool = new Pool({ ...cfg, database: cfg.dbname, ssl: false });
const q = (...args) => pool.query(...args).then((r) => r.rows);
const secret = "a".repeat(43),
  grant = randomUUID(),
  origin = "https://directory.example";
const addr = {
  street_address: "22820 N Fwy Service Rd #5P",
  city: "Spring",
  state: "TX",
  zip_code: "77373",
};
const candidate = {
  formatted_address: "22820 N Fwy Service Rd #5p, Spring, TX 77373, USA",
  lat: 30.0957021,
  lng: -95.4329281,
  checked_at: new Date().toISOString(),
  eligible: true,
  precision: "ROOFTOP",
};
const invalidations = [];
const mocks = {
  "@/lib/db": { getPool: () => pool },
  "@/lib/owner-quote-setup": { ownerSetupStatus: async () => null },
  "@/lib/contact-refresh": {
    refreshContactPages: (slug) => invalidations.push(slug),
  },
  "@/lib/address-review": { addressCandidate: async () => candidate },
};
process.env.ADMIN_SECRET = randomUUID() + randomUUID();
process.env.ADMIN_USERNAME = "reviewer";
const token = load("lib/admin-auth.ts", mocks).generateToken();
const api = (name) => load("app/api/" + name + "/route.ts", mocks);
const owner = api("owner/listing-corrections"),
  admin = api("admin/listing-corrections"),
  shop = api("owner/shop");
const send = async (
  fn,
  method,
  body,
  status = 200,
  role = "owner",
  from = origin,
) => {
  const r = await fn(
    new NextRequest(origin + "/api/test", {
      method,
      headers: {
        origin: from,
        cookie:
          role === "owner"
            ? "vicrez_owner=" + secret
            : role === "admin"
              ? "admin_token=" + token
              : "",
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
  const data = await r.json();
  assert.equal(r.status, status, method + " " + status + " " + data.error);
  return data;
};
const getShop = () => send(shop.GET, "GET"),
  queue = async () =>
    (await send(admin.GET, "GET", undefined, 200, "admin")).records;
const submit = (b, status, role, from) =>
  send(owner.POST, "POST", b, status, role, from);
const decide = (b, status) => send(admin.PATCH, "PATCH", b, status, "admin");
const body = async (changes) => ({
  changes,
  snapshot_hash: (await getShop()).shop.snapshot_hash,
  request_id: randomUUID(),
  confirm: true,
  note: "See the contact page for revised business information.",
});
const approval = {
  action: "approved",
  confirm: true,
  evidence: "Private verified contact source",
};
const decline = {
  ...approval,
  action: "rejected",
  public_message: "Check with staff and update your request.",
};
async function run() {
  assert.equal(
    (
      await q("SELECT count(*)::int n FROM pg_tables WHERE schemaname='public'")
    )[0].n,
    0,
  );
  await pool.query(`CREATE TABLE installers(id text primary key,status text default 'active',business_name text default 'Test',street_address text default '33 Old Ave',city text default 'Houston',state text default 'TX',zip_code text default '77092',slug text,phone text default '(832) 555-0100',website text,google_place_id text default 'untouched',lat float default 29,lng float default -95,updated_at timestamp,location_evidence jsonb,routing_email text default 'private@example.test',quote_routing_enabled bool default false,public_email_approved bool default false,owner_details jsonb default '{}');
 CREATE TABLE directory_schema_migrations(id text primary key);
 CREATE TABLE directory_owner_grants(id uuid primary key,installer_id text,email text,name text,version int default 1,active bool default true);
 CREATE TABLE directory_owner_sessions(token_hash text,grant_id uuid,version int default 1,expires_at timestamptz default now()+interval '1 hour');
 CREATE TABLE directory_shop_photos(id uuid,installer_id text,caption text,width int,height int,created_at timestamp);
 CREATE TABLE directory_claims(id text,installer_id text,owner_grant_id uuid,consent_version text,details jsonb,correction text,public_message text,status text,submitted_at timestamp,request_id text,payload_hash text,name text,email text,relationship text);
 CREATE TABLE directory_review_audit(kind text,record_id text,actor text,action text,note text,before_data jsonb,after_data jsonb);
 CREATE TABLE directory_data_review(id text primary key,installer_id text,candidate jsonb,status text,reviewer text,note text,reviewed_at timestamp);
 CREATE TABLE directory_security_settings(id int,named_only bool);
 INSERT INTO installers(id,slug) VALUES ('s','current-slug'),('other','second-shop');
 INSERT INTO directory_data_review VALUES ('location-s','s','{"lat":10}','pending');
 INSERT INTO directory_security_settings VALUES (1,false)`);
  await pool.query(
    fs.readFileSync("migrations/20261219_listing_corrections.sql", "utf8"),
  );
  await q(
    "INSERT INTO directory_owner_grants(id,installer_id,email,name) VALUES($1,'s','owner@example.test','Fixture')",
    [grant],
  );
  await q(
    "INSERT INTO directory_owner_sessions(token_hash,grant_id) VALUES($1,$2)",
    [createHash("sha256").update(secret).digest("hex"), grant],
  );
  await q(
    "INSERT INTO directory_claims(id,installer_id,owner_grant_id,consent_version,status) VALUES ('original','s',$1,'listing-claim-v1','verified')",
    [grant],
  );
  const b = await body({
    ...addr,
    phone: "3466411371",
    website: "www.astrowraps.com",
  });
  assert.equal(
    (await getShop()).requests[0].consent_version,
    "listing-claim-v1",
  );
  const proposal = {
    action: "proposal",
    request_id: randomUUID(),
    agreement: true,
    correction: "Updated service coverage and hours.",
    service_details: "Body kits by appointment",
    photo_ids: [],
  };
  await send(shop.POST, "POST", proposal);
  assert.equal(
    (
      await q(
        "SELECT count(*)::int n FROM directory_claims WHERE consent_version='owner-profile-v1'",
      )
    )[0].n,
    1,
  );
  await submit(b, 401, "none");
  await submit(b, 403, "owner", "https://wrong.example");
  await send(admin.GET, "GET", undefined, 401);
  await send(admin.PATCH, "PATCH", {}, 401);
  await send(admin.PATCH, "PATCH", {}, 403, "admin", "https://wrong.example");
  await submit({ ...b, installer_id: "other" }, 400);
  await submit(
    { ...b, changes: { ...addr, routing_email: "attacker@example.test" } },
    400,
  );
  await submit({ ...b, snapshot_hash: "0".repeat(64) }, 409);
  await submit({ ...b, confirm: false }, 400);
  const [r1, r2] = await Promise.all([submit(b), submit(b)]);
  assert.equal(r1.reference, r2.reference);
  await submit({ ...b, note: "Changed duplicate" }, 409);
  await submit({ ...b, request_id: randomUUID() }, 409);
  const list = await queue();
  assert.equal(list.length, 1);
  assert.equal(list[0].stale, false);
  assert.ok(!JSON.stringify(list).includes("@example"));
  const { id } = list[0];
  assert.equal((await getShop()).shop.snapshot.city, "Houston");
  await decide({ ...approval, id }, 409);
  await decide({ action: "locate", id });
  const pin = (await queue())[0].candidate;
  assert.equal(pin.eligible, true);
  const approvalMove = {
    ...approval,
    id,
    candidate_checked_at: pin.checked_at,
  };
  await decide({ ...approvalMove, confirm: false }, 400);
  await decide({ ...approvalMove, candidate_checked_at: "mismatch" }, 409);
  await decide(approvalMove);
  await decide(approvalMove, 409);
  const updated = await getShop();
  assert.equal(updated.shop.snapshot.city, "Spring");
  assert.equal(updated.corrections[0].status, "approved");
  assert.ok(!JSON.stringify(updated).includes(approval.evidence));
  const rows = await q("SELECT * FROM installers WHERE id='s'");
  const first = rows[0];
  assert.equal(first.street_address, addr.street_address);
  assert.equal(first.lat, candidate.lat);
  assert.equal(first.lng, candidate.lng);
  assert.equal(first.phone, "(346) 641-1371");
  assert.equal(first.website, "https://www.astrowraps.com/");
  assert.equal(first.routing_email, "private@example.test");
  assert.equal(first.quote_routing_enabled, false);
  assert.equal(first.public_email_approved, false);
  assert.equal(
    (await q("SELECT city FROM installers WHERE id='other'"))[0].city,
    "Houston",
  );
  assert.deepEqual(
    (await q("SELECT candidate FROM directory_data_review"))[0].candidate,
    {},
  );
  const phone = { phone: "3465550132" };
  await submit(await body(phone));
  const second = (await queue())[0];
  await decide({ ...decline, id: second.id, action: "needs_information" });
  assert.equal(
    (await getShop()).corrections[0].public_message,
    decline.public_message,
  );
  await submit(await body(phone));
  const third = (await queue())[0];
  await q(
    "UPDATE installers SET website='https://new.example.org/' WHERE id='s'",
  );
  assert.equal((await queue())[0].stale, true);
  await decide({ ...approval, id: third.id }, 409);
  await decide({ ...decline, id: third.id });
  await submit(await body(phone));
  await decide({ ...approval, id: (await queue())[0].id });
  assert.equal((await getShop()).shop.snapshot.phone, "(346) 555-0132");
  assert.equal(
    (await q("SELECT lat FROM installers WHERE id='s'"))[0].lat,
    candidate.lat,
  );
  await submit(await body({ phone: "3465550133" }));
  const fourth = (await queue())[0];
  await q("UPDATE directory_owner_grants SET active=false");
  await submit(b, 401);
  await decide({ ...approval, id: fourth.id }, 409);
  await q("UPDATE directory_owner_grants SET active=true,version=version+1");
  await decide({ ...approval, id: fourth.id }, 409);
  await decide({ ...decline, id: fourth.id });
  assert.deepEqual(invalidations, ["current-slug", "current-slug"]);
  assert.equal(
    (await q("SELECT count(*)::int n FROM directory_review_audit"))[0].n,
    5,
  );
  console.log(
    "PASS isolated PostgreSQL migration, login, scope, replay, simultaneous submit, address, map, phone, site, reviewer privacy, revision, stale and reissued access, audit, cache, routing isolation",
  );
}
run()
  .catch((e) => {
    console.error(e.message, e.stack.split("\n").slice(1, 4));
    process.exitCode = 1;
  })
  .finally(() => pool.end());

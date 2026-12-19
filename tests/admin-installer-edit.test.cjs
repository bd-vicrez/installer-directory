const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const ts = require("typescript");
const { NextRequest } = require("next/server");
const load = require("./load-module.cjs");

// Run the editor's actual payload builder without adding named exports to a Next page.
const source = readFileSync(join(__dirname, "../src/app/admin/installers/page.tsx"), "utf8");
const editor = {};
const compiled = ts.transpileModule(source + "\nexport { installerForm, editPayload };", {
  fileName: "page.tsx",
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    jsx: ts.JsxEmit.ReactJSX,
  },
});
new Function("require", "exports", compiled.outputText)(require, editor);

const opened = {
  id: "shop-1", slug: "example", status: "active", business_name: "Example shop",
  street_address: "100 Main St", city: "Houston", state: "TX", zip_code: "77001",
  lat: 29.7, lng: -95.3, phone: "555 123 4567", website: null,
  install_capabilities: ["Wraps", "Bodywork"], updated_at: "2026-11-02T12:00:00.123Z",
  routing_email: "private@example.test", internal_notes: "private",
};
const edit = (changes) =>
  editor.editPayload(opened, { ...editor.installerForm(opened), ...changes });

function fixture(latest = opened) {
  const calls = [], refreshed = [];
  const connection = {
    async query(sql, args) {
      calls.push({ sql, args });
      if (sql.startsWith("SELECT * FROM installers")) return { rows: [latest] };
      if (sql.startsWith("UPDATE installers")) return { rows: [latest] };
      return { rows: [] };
    },
    release() {},
  };
  const mocks = {
    "@/lib/db": { getPool: () => ({ connect: async () => connection }) },
    "@/lib/admin-auth": { requireAdmin: () => null, adminIdentity: () => ({ username: "reviewer" }) },
    "@/lib/contact-refresh": { refreshContactPages: (slug) => refreshed.push(slug) },
  };
  const single = load("app/api/admin/installers/[id]/route.ts", mocks);
  function request(body, method = "PUT", target = opened.id) {
    return new NextRequest("https://example.test/api/admin/installers/" + target, {
      method, headers: { Origin: "https://example.test" }, body: JSON.stringify(body),
    });
  }
  return {
    calls, refreshed,
    save: (body, method = "PUT") => single[method](request(body, method), { params: Promise.resolve({ id: opened.id }) }),
    bulk: (body) => load("app/api/admin/installers/bulk/route.ts", mocks).PUT(request(body, "PUT", "bulk")),
  };
}

test("phone-only edit preserves a concurrently approved move, pin and other fields", async () => {
  const s = fixture({ ...opened, city: "Spring", street_address: "20 South Rd", lat: 30, lng: -95 });
  const payload = edit({ phone: "555 555 0123" });
  assert.deepEqual(Object.keys(payload).sort(), ["original", "phone"]);
  assert.deepEqual(Object.keys(payload.original).sort(), ["business_name", "id", "phone", "status"]);
  const response = await s.save(payload);
  assert.equal(response.status, 200);
  const update = s.calls.find(({ sql }) => sql.startsWith("UPDATE installers"));
  assert.match(update.sql, /SET phone=\$1,updated_at=NOW\(\) WHERE/);
  assert.equal(update.args[0], payload.phone);
  assert.deepEqual(s.refreshed, [opened.slug]);
  assert.ok(s.calls.some(({ sql }) => sql === "COMMIT"));
  assert.throws(() => edit({}), /Change at least one field/);
});

test("any changed address part or pin blocks a stale address save, even without a timestamp change", async () => {
  for (const change of [{ zip_code: "77373" }, { lat: 30 }, { lng: null }]) {
    const s = fixture({ ...opened, ...change });
    const response = await s.save(edit({ street_address: "101 Main St" }));
    assert.equal(response.status, 409);
    assert.deepEqual((await response.json()).current, change);
    assert.match(response.headers.get("cache-control"), /no-store/);
    assert.deepEqual(s.calls.map(({ sql }) => sql.split(" ")[0]), ["BEGIN", "SELECT", "ROLLBACK"]);
    assert.match(s.calls[1].sql, /FOR UPDATE/);
    assert.deepEqual(s.refreshed, []);
  }
});

test("rounded timestamps do not block valid edits or hide a conflict", async () => {
  const precise = { ...opened, updated_at: "2026-11-02T12:00:00.123999Z" };
  const ok = fixture(precise);
  assert.equal((await ok.save(edit({ city: "Spring" }))).status, 200);
  assert.ok(ok.calls.some(({ sql }) => /lat=NULL,\s*lng=NULL,\s*location_evidence=NULL/.test(sql)));
  const conflict = fixture({ ...precise, phone: "555 555 9876" });
  const r = await conflict.save(edit({ phone: "555 555 0123", website: "example.test" }));
  assert.equal(r.status, 409);
  assert.deepEqual((await r.json()).current, { phone: "555 555 9876" });
  assert.equal(conflict.calls.at(-1).sql, "ROLLBACK");
});

test("compare raw arrays and null fields independently of their form presentation", async () => {
  const payload = edit({ install_capabilities: "Bodywork", website: "https://example.test" });
  assert.deepEqual(payload.original.install_capabilities, opened.install_capabilities);
  assert.equal(payload.original.website, null);
  assert.equal((await fixture().save(payload)).status, 200);
  for (const change of [{ install_capabilities: ["Painting"] }, { website: "other.test" }, { status: "removed" }]) {
    const s = fixture({ ...opened, ...change });
    assert.equal((await s.save(payload)).status, 409);
    assert.equal(s.calls.at(-1).sql, "ROLLBACK");
  }
});

test("older clients and mismatched or incomplete originals cannot write through the individual edit route", async () => {
  const valid = edit({ city: "Spring" });
  for (const original of [undefined, { ...valid.original, id: "other" }, { ...valid.original, zip_code: undefined }]) {
    const s = fixture();
    assert.equal((await s.save({ ...valid, original })).status, 409);
    assert.ok(!s.calls.some(({ sql }) => /^(UPDATE|INSERT|COMMIT)/.test(sql)));
  }
});

test("single-row bulk operations and explicit deletion retain their existing contracts", async () => {
  const bulk = fixture();
  assert.equal((await bulk.bulk({ ids: [opened.id], updates: { status: "removed" } })).status, 200);
  const remove = fixture();
  assert.equal((await remove.save(undefined, "DELETE")).status, 200);
  for (const s of [bulk, remove]) {
    assert.ok(s.calls.some(({ sql, args }) => sql.startsWith("UPDATE installers SET status=") && args[0] === "removed"));
    assert.equal(s.calls.at(-1).sql, "COMMIT");
  }
});

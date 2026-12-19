const test = require("node:test");
const assert = require("node:assert/strict");
const load = require("./load-module.cjs");
const move = {
  street_address: "22820 N Fwy Service Rd #5P",
  city: "Spring",
  state: "TX",
  zip_code: "77373",
};
const { readChanges, reviewedLocation, correctionStale, locationHash } = load(
  "lib/listing-corrections.ts",
);
test("corrections validate entire public field groups and reject phone or link abuse", () => {
  assert.equal(
    readChanges({ phone: "+1 346 641 1371" }).phone,
    "(346) 641-1371",
  );
  assert.equal(
    readChanges({ website: "www.astrowraps.com" }).website,
    "https://www.astrowraps.com/",
  );
  assert.equal(readChanges({ ...move, state: "tx" }).state, "TX");
  for (const value of [
    null,
    {},
    [],
    { city: "Spring" },
    { ...move, state: "ZZ" },
    { ...move, zip_code: "00000" },
    { ...move, city: "<script>" },
    { ...move, street_address: "P.O. Box 888" },
    { phone: "123" },
    { phone: "1234567890" },
    { website: "javascript:alert(1)" },
    { website: "https://foo@example.com" },
    { website: "https://127.0.0.1" },
    { website: "https://a.test" },
    { website: "https://example.com?q=123" },
    { website: "//bad.example.com" },
    ...[
      "email",
      "slug",
      "business_name",
      "lat",
      "lng",
      "installer_id",
      "public_email",
      "quote_routing_enabled",
      "owner_details",
      "routing_email",
      "google_phone",
    ].map((k) => ({ ...move, [k]: "forbidden" })),
  ])
    assert.throws(() => readChanges(value));
});
test("moves must match the exact street, city and unit. A fresh matching stamp is mandatory", async () => {
  const base = {
    lat: 30.0957,
    lng: -95.4329,
    eligible: true,
    precision: "ROOFTOP",
    formatted_address:
      "22820 North Freeway Service Road #5p, Spring, TX 77373, USA",
    checked_at: new Date().toISOString(),
  };
  const candidate = async (overrides) =>
    load("lib/listing-corrections.ts", {
      "@/lib/address-review": {
        addressCandidate: async () => ({ ...base, ...overrides }),
      },
    }).locateCorrection(move);
  const ok = await candidate({});
  assert.ok(ok.eligible);
  assert.equal(reviewedLocation(ok, ok.checked_at), ok);
  assert.throws(() => reviewedLocation(ok, "old"));
  assert.throws(() =>
    reviewedLocation(ok, ok.checked_at, Date.now() + 86400001),
  );
  for (const overrides of [
    { eligible: false },
    { precision: "RANGE_INTERPOLATED" },
    { lat: null },
    ...[" #5p", "Spring", "22820", "Service"].map((s) => ({
      formatted_address: base.formatted_address.replace(s, ""),
    })),
  ]) {
    const c = await candidate(overrides);
    assert.equal(c.eligible, false);
    assert.throws(() => reviewedLocation(c, c.checked_at));
  }
});
test("owner and listing versions must still match, including a pin changed since the move was submitted", () => {
  const row = { ...move, id: "s", status: "active", lat: 32, lng: -96 },
    grant = { id: "g", version: 2, active: true, installer_id: "s" };
  const c = {
    installer_id: "s",
    changes: move,
    grant_id: "g",
    grant_version: 2,
    snapshot_hash: load("lib/listing-freshness.ts").listingHash(row),
    location_hash: locationHash(row),
  };
  assert.equal(correctionStale(c, row, grant), false);
  for (const diff of [
    { active: false },
    { version: 3 },
    { installer_id: "x" },
    { id: "g2" },
  ])
    assert.ok(correctionStale(c, row, { ...grant, ...diff }));
  for (const diff of [
    { status: "removed" },
    { phone: "another" },
    { lat: 32.3 },
    { location_evidence: { lat: 20 } },
    { owner_inquiry_paused: true },
  ])
    assert.ok(correctionStale(c, { ...row, ...diff }, grant));
});
test("moved listings do not link to obsolete Places data or disclose private fields", () => {
  const pub = load("lib/public-installers.ts").toPublicInstaller({
    ...move,
    google_phone: "555",
    google_website: "https://example.com",
    lat: 30,
    lng: -95,
    owner_move: true,
    google_place_id: "old",
    routing_email: "private",
    location_evidence: { private: true },
  });
  assert.equal(pub.google_place_id, null);
  assert.equal(pub.phone, "555");
  assert.equal(pub.website, "https://example.com");
  assert.ok(!JSON.stringify(pub).includes("private"));
});

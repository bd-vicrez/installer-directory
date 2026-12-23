const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { NextRequest } = require("next/server");
const load = require("./load-module.cjs");

const photo = randomUUID();
const project = {
  photo_id: photo,
  completed_month: "2024-05",
  vehicle: "2022 Honda Civic",
  service: "vinyl-wrap",
  summary: "Completed a full exterior wrap and checked the door edges.",
  parts: "Satin film",
};
const privateFields = {
  applicant_update: {
    note: "PRIVATE-FIXTURE applicant evidence",
    evidence_url: "https://example.test/PRIVATE-FIXTURE",
  },
  internal_comment: "PRIVATE-FIXTURE staff only",
};

async function review({ owner = false, grant, details, body = {} }) {
  const claim = {
    id: randomUUID(),
    installer_id: "fixture-shop",
    email: "owner@example.test",
    status: "pending",
    consent_version: owner ? "owner-profile-v1" : "listing-claim-v1",
    owner_grant_id: grant ? randomUUID() : null,
    details: { ...privateFields, ...details },
  };
  const writes = {};
  const client = {
    async query(sql, args) {
      if (sql.startsWith("SELECT * FROM directory_claims")) return { rows: [claim] };
      if (sql.includes("calllog.id::text last_id")) return { rows: [{ confirmed: !owner }] };
      if (sql.includes("FROM directory_owner_grants")) {
        assert.match(sql, /AND active/);
        assert.match(sql, /FOR SHARE/);
        assert.match(sql, /updated_at <=\s*\(SELECT submitted_at/);
        assert.deepEqual(Array.from(args), [
          claim.owner_grant_id, claim.installer_id, claim.email, owner ? claim.id : null,
        ]);
        const eligible = grant === "active" || (grant === "renewed" && !args[3]);
        return { rows: eligible ? [{ id: claim.owner_grant_id }] : [] };
      }
      if (sql.startsWith("SELECT owner_details")) return {
        rows: [{
          owner_details_confirmed_at: "2025-01-01",
          owner_details: {
            equipment: "Wrap booth",
            photo_ids: [photo],
            projects: [{ ...project, ...privateFields }],
            ...privateFields,
          },
        }],
      };
      if (sql.includes("FROM directory_shop_photos")) {
        assert.equal(args[0], claim.installer_id);
        return { rows: args[1].includes(photo) ? [{ id: photo }] : [] };
      }
      if (sql.startsWith("UPDATE installers SET owner_details"))
        writes.details = JSON.parse(args[0]);
      if (sql.startsWith("UPDATE installers SET install_capabilities"))
        writes.services = Array.from(args[0]);
      if (sql.startsWith("UPDATE directory_claims")) {
        assert.doesNotMatch(sql, /details\s*=/);
        writes.claimStatus = args[0];
      }
      if (sql.startsWith("INSERT INTO directory_review_audit"))
        writes.audit = JSON.parse(args[5]);
      if (sql === "COMMIT" || sql === "ROLLBACK") writes.transaction = sql;
      return { rows: [] };
    },
    release() {},
  };
  const route = load("app/api/admin/claims/route.ts", {
    "@/lib/admin-auth": {
      requireAdmin: () => null,
      adminIdentity: () => ({ username: "reviewer" }),
    },
    "@/lib/db": { getPool: () => ({ connect: async () => client }) },
    "@/lib/contact-refresh": { refreshContactPages() {} },
  });
  const response = await route.PATCH(new NextRequest("https://example.test/api/admin/claims", {
    method: "PATCH",
    body: JSON.stringify({
      id: claim.id,
      status: "resolved",
      note: "Review complete.",
      verification_channel: "existing-business-phone",
      verification_evidence: "Verified by documented phone callback.",
      confirm_identity: true,
      publish_details: true,
      confirm_publish: true,
      ...body,
    }),
  }));
  return { status: response.status, ...writes };
}

test("ordinary claim publishes a reviewed service without copying evidence or erasing the gallery", async () => {
  const result = await review({
    details: { equipment: "", service_details: "Vinyl wrap", services: ["vinyl-wrap"] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.claimStatus, "resolved");
  assert.equal(result.transaction, "COMMIT");
  assert.deepEqual(result.services, ["vinyl-wrap"]);
  assert.equal(result.details.service_details, "Vinyl wrap");
  assert.equal(result.details.equipment, "Wrap booth");
  assert.deepEqual(result.details.photo_ids, [photo]);
  assert.deepEqual(result.details.projects, [project]);
  assert.deepEqual(result.audit.details, result.details);
  const row = { owner_details: result.details, owner_details_confirmed_at: "2025-01-01" };
  const snapshot = load("lib/listing-freshness.ts").listingSnapshot(row);
  const schema = load("lib/seo.ts").generateInstallerJsonLd(row);
  assert.doesNotMatch(JSON.stringify([snapshot, schema]), /PRIVATE-FIXTURE|applicant_update|internal_comment/);
});

test("revoked, missing or reissued portal grants cannot publish via independent staff verification", async () => {
  for (const grant of ["revoked", undefined, "renewed"]) {
    const result = await review({ owner: true, grant });
    assert.equal(result.status, 409);
    assert.equal(result.transaction, "ROLLBACK");
    assert.equal(result.details, undefined);
  }
  const declined = await review({
    owner: true, grant: "revoked", body: { status: "rejected", publish_details: false },
  });
  assert.equal(declined.transaction, "COMMIT");
  assert.equal(declined.details, undefined);
});

test("current owners may publish reviewed photos and projects without republishing private fields", async () => {
  const proposal = {
    owner: true,
    grant: "active",
    details: {
      photo_ids: [photo],
      projects: [{ ...project, ...privateFields }],
      projects_confirmed: true,
      services: ["ppf"],
    },
    body: { verification_channel: "owner-portal" },
  };
  const unreviewed = await review(proposal);
  assert.equal(unreviewed.status, 400);
  proposal.body.confirm_projects_reviewed = true;
  const result = await review(proposal);
  assert.equal(result.transaction, "COMMIT");
  assert.deepEqual(result.details.projects, [project]);
  assert.deepEqual(result.details.photo_ids, [photo]);
  assert.doesNotMatch(JSON.stringify(result.details), /PRIVATE-FIXTURE|projects_confirmed/);
  assert.equal(result.services, undefined);
});

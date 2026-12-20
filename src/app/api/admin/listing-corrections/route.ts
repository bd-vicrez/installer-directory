import { NextRequest, NextResponse } from "next/server";
import { getPool } from "@/lib/db";
import { requireAdmin, adminIdentity } from "@/lib/admin-auth";
import { UUID } from "@/lib/directory-rfq";
import { ownerOrigin, OWNER_HEADERS } from "@/lib/owner-access";
import { InputError, readSmallJson, textField } from "@/lib/onboarding";
import {
  beforeCorrection,
  readChanges,
  locateCorrection,
  reviewedLocation,
  correctionStale,
} from "@/lib/listing-corrections";
import { refreshContactPages } from "@/lib/contact-refresh";

const response = (value: object, status = 200) =>
  NextResponse.json(value, { status, headers: OWNER_HEADERS });
function failure(e: unknown) {
  return e instanceof InputError
    ? response({ error: e.message }, e.status)
    : response(
        { error: "Correction queue unavailable. Refresh before trying again." },
        503,
      );
}
export async function GET(request: NextRequest) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  try {
    if (request.nextUrl.searchParams.get("count") === "1") {
      const row = (
        await getPool().query(
          "SELECT COUNT(*)::int AS pending FROM directory_listing_corrections WHERE status='pending'",
        )
      ).rows[0];
      return response({ pending: row.pending });
    }
    const rows = (
      await getPool()
        .query(`SELECT c.*,to_jsonb(i) AS shop,to_jsonb(g) AS grant_row
 FROM directory_listing_corrections c JOIN installers i ON i.id=c.installer_id
 JOIN directory_owner_grants g ON g.id=c.grant_id WHERE c.status='pending' ORDER BY c.created_at`)
    ).rows;
    return response({
      records: rows.map((c) => ({
        id: c.id,
        reference: c.reference,
        business_name: c.shop.business_name,
        slug: c.shop.slug,
        changes: c.changes,
        before_data: c.before_data,
        note: c.note,
        status: c.status,
        created_at: c.created_at,
        candidate: c.candidate,
        stale: correctionStale(c, c.shop, c.grant_row),
      })),
    });
  } catch (e) {
    return failure(e);
  }
}

export async function PATCH(request: NextRequest) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  let db;
  try {
    ownerOrigin(request);
    const reviewer = textField(
      adminIdentity(request)?.username,
      "reviewer",
      1,
      100,
    );
    const b = await readSmallJson(request);
    if (
      typeof b.id !== "string" ||
      !UUID.test(b.id) ||
      !["locate", "approved", "needs_information", "rejected"].includes(
        b.action,
      )
    )
      throw new InputError("Choose a correction and review action.");
    const pool = getPool();
    // Never keep a database lock or connection while waiting on the geocoder.
    if (b.action === "locate") {
      const c = (
        await pool.query(
          "SELECT changes FROM directory_listing_corrections WHERE id=$1 AND status='pending'",
          [b.id],
        )
      ).rows[0];
      if (!c?.changes.street_address)
        throw new InputError("No pending address correction.", 409);
      const candidate = await locateCorrection(readChanges(c.changes));
      const updated = await pool.query(
        "UPDATE directory_listing_corrections SET candidate=$2 WHERE id=$1 AND status='pending' AND changes=$3::jsonb",
        [b.id, candidate, c.changes],
      );
      if (!updated.rowCount)
        throw new InputError("Refresh the review queue.", 409);
      return response({ success: true });
    }
    const approve = b.action === "approved";
    const evidence = textField(
      b.evidence,
      "independent verification evidence",
      10,
      1500,
    );
    const message = approve
      ? ""
      : textField(b.public_message, "owner update", 10, 500);
    if (approve && b.confirm !== true)
      throw new InputError(
        "Verify the business and confirm the exact proposed changes.",
      );
    db = await pool.connect();
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout='4s'");
    const c = (
      await db.query(
        "SELECT * FROM directory_listing_corrections WHERE id=$1 AND status='pending' FOR UPDATE",
        [b.id],
      )
    ).rows[0];
    if (!c)
      throw new InputError(
        "This request is no longer pending. Refresh the queue.",
        409,
      );
    let slug = "",
      before = c.before_data,
      after = null;
    if (approve) {
      const grant = (
        await db.query(
          "SELECT id,installer_id,version,active FROM directory_owner_grants WHERE id=$1 FOR SHARE",
          [c.grant_id],
        )
      ).rows[0];
      const changes = readChanges(c.changes);
      const moving = !!changes.street_address;
      const pin = moving
        ? reviewedLocation(c.candidate, b.candidate_checked_at)
        : null;
      if (moving)
        await db.query(
          "SELECT id FROM directory_data_review WHERE installer_id=$1 ORDER BY id FOR UPDATE",
          [c.installer_id],
        );
      const shop = (
        await db.query("SELECT * FROM installers WHERE id=$1 FOR UPDATE", [
          c.installer_id,
        ])
      ).rows[0];
      if (moving && shop?.shop_type === "Mobile service area")
        throw new InputError("Mobile listings cannot publish a street address. Verify the change to a storefront separately.", 409);
      if (correctionStale(c, shop, grant))
        throw new InputError(
          "The listing or owner access changed. Request a fresh submission.",
          409,
        );
      slug = shop.slug;
      before = {
        ...before,
        lat: shop.lat,
        lng: shop.lng,
        location_evidence: shop.location_evidence,
      };
      // Only allow-listed contact fields and a server-obtained location can change.
      const updated = (
        await db.query(
          `UPDATE installers SET
   phone=COALESCE($2,phone), website=COALESCE($3,website),
   street_address=COALESCE($4,street_address),city=COALESCE($5,city),state=COALESCE($6,state),zip_code=COALESCE($7,zip_code),
   lat=COALESCE($8,lat),lng=COALESCE($9,lng),location_evidence=COALESCE($10::jsonb,location_evidence),updated_at=NOW()
   WHERE id=$1 RETURNING *`,
          [
            shop.id,
            changes.phone,
            changes.website,
            changes.street_address,
            changes.city,
            changes.state,
            changes.zip_code,
            pin?.lat,
            pin?.lng,
            pin,
          ],
        )
      ).rows[0];
      if (moving)
        await db.query(
          `UPDATE directory_data_review SET candidate='{}'::jsonb,status='corrected',reviewer=$2,note=$3,reviewed_at=NOW() WHERE installer_id=$1 AND id=$4`,
          [
            shop.id,
            reviewer,
            "Location reviewed through " + c.reference,
            "location-" + shop.id,
          ],
        );
      after = {
        ...beforeCorrection(updated),
        lat: updated.lat,
        lng: updated.lng,
        location_evidence: updated.location_evidence,
      };
    }
    await db.query(
      "UPDATE directory_listing_corrections SET status=$2,reviewer=$3,public_message=$4,reviewed_at=NOW() WHERE id=$1",
      [c.id, b.action, reviewer, message],
    );
    await db.query(
      `INSERT INTO directory_review_audit(kind,record_id,actor,action,note,before_data,after_data)
 VALUES('listing-correction',$1,$2,$3,$4,$5,$6)`,
      [
        c.installer_id,
        reviewer,
        b.action,
        c.reference + " " + evidence,
        before,
        { correction_id: c.id, listing: after },
      ],
    );
    await db.query("COMMIT");
    if (slug) refreshContactPages(slug);
    return response({ success: true });
  } catch (e) {
    if (db) await db.query("ROLLBACK");
    return failure(e);
  } finally {
    db?.release();
  }
}

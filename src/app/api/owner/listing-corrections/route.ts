import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getPool } from "@/lib/db";
import { UUID } from "@/lib/directory-rfq";
import {
  ownerOrigin,
  ownerIdentity,
  lockOwner,
  ownerError,
  OWNER_HEADERS,
} from "@/lib/owner-access";
import {
  InputError,
  readSmallJson,
  textField,
  payloadHash,
} from "@/lib/onboarding";
import { listingHash } from "@/lib/listing-freshness";
import {
  beforeCorrection,
  readChanges,
  locationHash,
} from "@/lib/listing-corrections";

export async function POST(request: NextRequest) {
  let db;
  try {
    ownerOrigin(request);
    const owner = await ownerIdentity(request),
      b = await readSmallJson(request);
    if (
      b.confirm !== true ||
      typeof b.request_id !== "string" ||
      !UUID.test(b.request_id) ||
      typeof b.snapshot_hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(b.snapshot_hash) ||
      Object.keys(b).some(
        (k) =>
          ![
            "request_id",
            "snapshot_hash",
            "confirm",
            "changes",
            "note",
          ].includes(k),
      )
    )
      throw new InputError("Check the request and confirm these changes.");
    const changes = readChanges(b.changes),
      note = textField(b.note, "supporting information", 10, 1000);
    const hash = payloadHash({
      shop: owner.installer_id,
      owner: owner.id,
      version: owner.version,
      snapshot: b.snapshot_hash,
      changes,
      note,
    });
    db = await getPool().connect();
    await db.query("BEGIN");
    await lockOwner(db, owner);
    const shop = (
      await db.query(
        "SELECT * FROM installers WHERE id=$1 AND status='active' FOR UPDATE",
        [owner.installer_id],
      )
    ).rows[0];
    if (!shop) throw new InputError("Listing unavailable.", 404);
    const previous = (
      await db.query(
        "SELECT payload_hash,reference FROM directory_listing_corrections WHERE request_id=$1",
        [b.request_id],
      )
    ).rows[0];
    if (previous) {
      if (previous.payload_hash !== hash)
        throw new InputError("Request reference already used.", 409);
      await db.query("COMMIT");
      return NextResponse.json(
        { success: true, reference: previous.reference },
        { headers: OWNER_HEADERS },
      );
    }
    if (listingHash(shop) !== b.snapshot_hash)
      throw new InputError(
        "Refresh and review your current listing before submitting.",
        409,
      );
    const before = beforeCorrection(shop);
    if (Object.entries(changes).every(([k, v]) => v === before[k]))
      throw new InputError("Enter different details to correct.");
    const id = randomUUID(),
      reference =
        "FIX-" + id.slice(0, 8).toUpperCase() + id.slice(9, 13).toUpperCase();
    const inserted = await db.query(
      `INSERT INTO directory_listing_corrections
    (id,reference,request_id,installer_id,grant_id,grant_version,payload_hash,snapshot_hash,before_data,changes,note,location_hash)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING id`,
      [
        id,
        reference,
        b.request_id,
        shop.id,
        owner.id,
        owner.version,
        hash,
        b.snapshot_hash,
        before,
        changes,
        note,
        locationHash(shop),
      ],
    );
    if (!inserted.rowCount)
      throw new InputError(
        "A correction is already under review or this reference was used. Refresh to check the status.",
        409,
      );
    await db.query("COMMIT");
    return NextResponse.json(
      { success: true, reference },
      { headers: OWNER_HEADERS },
    );
  } catch (e) {
    if (db) await db.query("ROLLBACK");
    return ownerError(e);
  } finally {
    db?.release();
  }
}

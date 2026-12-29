import { NextResponse } from "next/server";
import { getPool } from "@/lib/db";
import { sameOrigin, withinRateLimit, UUID } from "@/lib/directory-rfq";
import {
  InputError,
  readSmallJson,
  readStatusToken,
  payloadHash,
} from "@/lib/onboarding";
import { applicantChanges, requestRevision } from "@/lib/onboarding-updates";
import { claimRecoveryStatus, RECOVERY_SELECT, requestClaimRecovery } from "@/lib/claim-recovery";
export async function POST(request: Request) {
  let client;
  try {
    if (!sameOrigin(request)) throw new InputError("Invalid origin.", 403);
    const body = await readSmallJson(request, 12000),
      token = readStatusToken(body.token);
    if (
      !UUID.test(body.request_id || "") ||
      body.agreement !== true ||
      body.honeypot
    )
      throw new InputError("Confirm your update and retry.");
    if (
      !(await withinRateLimit(
        token.kind + ":" + token.id,
        "onboarding-update",
        10,
        3600,
      ))
    )
      throw new InputError("Please wait before sending another update.", 429);
    const data = applicantChanges(body, token.kind),
      hash = payloadHash(data);
    const table =
      token.kind === "application" ? "applications" : "directory_claims";
    client = await getPool().connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(19313,hashtext($1))", [
        token.kind+":" + token.id,
      ]);
    const row = (
      await client.query(`SELECT * FROM ${table} WHERE id=$1 FOR UPDATE`, [
        token.id,
      ])
    ).rows[0];
    if (!row) throw new InputError("Request not found.", 404);
    const previous = (
      await client.query(
        "SELECT kind,record_id,payload_hash FROM directory_onboarding_updates WHERE id=$1",
        [body.request_id],
      )
    ).rows[0];
    if (previous) {
      if (
        previous.kind !== token.kind ||
        previous.record_id !== token.id ||
        previous.payload_hash !== hash
      )
        throw new InputError(
          "Retry the original update or start a new update.",
          409,
        );
      await client.query("COMMIT");
      return NextResponse.json(
        { success: true, message: "Your update is saved for review." },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    const reopen=token.kind==="application" && row.status==="expired" && body.reopen===true && !row.installer_id;
    if (!reopen && !["pending", "needs_information"].includes(row.status))
      throw new InputError(
        "This request has already been decided. Use the listing claim option or contact support.",
        409,
      );
    if (body.revision !== requestRevision(row))
      throw new InputError(
        "This request changed. Refresh its status before sending your update.",
        409,
      );
    if (token.kind === "claim") {
      // An old tab can still submit after verification starts. Preserve the
      // existing proof and its input fingerprint, including on stale clients.
      const claim = (await client.query(RECOVERY_SELECT + " WHERE c.id=$1", [token.id])).rows[0];
      const recovery = claimRecoveryStatus(claim);
      if (recovery.awaiting_confirmation) throw new InputError(recovery.next_step, 409);
    }
    const mobile = token.kind === "application" && (row.details?.mobile_service === true || data.mobile_service === true);
    if (mobile && ("street_address" in data.changes || "zip_code" in data.changes || !/^[A-Za-z .'-]{2,70}$/.test(data.changes.city ?? row.city)))
      throw new InputError("For mobile service, provide only your city and state.");
    if (mobile) Object.assign(data.changes, { street_address: "", zip_code: "" });
    const changed = Object.fromEntries(
      Object.entries(data.changes).filter(
        ([k, v]) => JSON.stringify(v) !== JSON.stringify(row[k]),
      ),
    );
    const at = new Date().toISOString(),
      update = {
        note: data.note,
        evidence_url: data.evidence_url,
        submitted_at: at,
      };
    const details = { ...row.details, applicant_update: update, ...(mobile ? { mobile_service: true } : {}) };
    if (changed.website) details.website = changed.website;
    const values: any[] = [token.id, JSON.stringify(details)];
    const sets = ["details=$2::jsonb"];
    for (const [key, value] of Object.entries(changed)) {
      values.push(value);
      sets.push(`${key}=$${values.length}`);
    }
    if (
      mobile || ["street_address", "city", "state", "zip_code"].some((k) => k in changed)
    )
      sets.push("location_evidence=NULL", "location_confirmed_at=NULL");
    if (reopen) {
      const key="application:"+token.id;
      const reset=await client.query(
        `UPDATE directory_automation_cases z SET state='recovery_requested',paused=false,
         next_check_at=NOW(),updated_at=NOW(),fingerprint='',evidence=evidence-'followup',
         next_step='Applicant reopened with new information. Verify the business and all requested services again.'
         WHERE task_key=$1 AND z.state='expired' AND z.paused AND z.owner_name=$2
         AND z.evidence ? 'followup' AND NOT EXISTS(SELECT 1 FROM directory_action_assignments x
         WHERE x.task_key=z.task_key AND (x.assigned_to IS NOT NULL OR x.actor<>$2 OR x.workflow NOT IN ('open','waiting'))) RETURNING record_id`,
        [key,"Vicrez Installer Agent (AI)"]);
      if (!reset.rowCount || row.reviewer!=="Vicrez Installer Agent (AI)") throw new InputError("B2B support must reopen this request.",409);
      sets.push("status='pending'", "reviewer=''", "reviewed_at=NOW()", "public_message='Your application is back in review.'");
      await client.query("UPDATE directory_action_assignments SET workflow='open',due_at=NOW(),version=version+1,updated_at=NOW(),note='Applicant reopened with new information.' WHERE task_key=$1",[key]);
      await client.query("INSERT INTO directory_review_audit(kind,record_id,actor,action,note) VALUES('application',$1,'Applicant via private status link','reopened','Expired application reopened with new information.')",[token.id]);
    }
    // The applicant cannot approve, change contact permission, ownership, or identity.
    await client.query(
      `UPDATE ${table} SET ${sets.join(",")} WHERE id=$1`,
      values,
    );
    if (token.kind==="application") {
      await client.query(`UPDATE directory_notifications SET state='expired',updated_at=NOW(),last_error='Applicant responded'
        WHERE kind='application' AND record_id=$1 AND outcome IN ('application_reminder','application_final') AND state IN ('pending','retry')`,[token.id]);
      if (reopen) {
        // A status change fires the regular trigger. The private page already confirms reopening.
        await client.query(`UPDATE directory_notifications SET state='expired',updated_at=NOW(),last_error='Reopening confirmed in private session'
          WHERE kind='application' AND record_id=$1 AND outcome='pending' AND state='pending' AND created_at=NOW()`,[token.id]);
      }
    }
    await client.query(
      "INSERT INTO directory_onboarding_updates(id,kind,record_id,payload_hash,note,evidence_url,changes) VALUES($1,$2,$3,$4,$5,$6,$7)",
      [
        body.request_id,
        token.kind,
        token.id,
        hash,
        data.note,
        data.evidence_url,
        JSON.stringify(changed),
      ],
    );
    await client.query(
      "INSERT INTO directory_review_audit(kind,record_id,actor,action,note,before_data,after_data) VALUES($1,$2,'Applicant via private status link','information_supplied',$3,$4,$5)",
      [
        token.kind,
        token.id,
        data.note,
        JSON.stringify(
          Object.fromEntries(Object.keys(changed).map((k) => [k, row[k]])),
        ),
        JSON.stringify({
          changes: changed,
          ...(mobile ? { mobile_service: true } : {}),
          evidence_url: data.evidence_url,
          update_id: body.request_id,
        }),
      ],
    );
    const requeued =
      token.kind === "claim" &&
      (await requestClaimRecovery(
        client,
        token.id,
        body.request_id,
        "information",
      ));
    await client.query("COMMIT");
    return NextResponse.json(
      {
        success: true,
        message: requeued
          ? "Your information is saved and a fresh verification review is queued. Owner access remains unapproved."
          : "Your update is saved for review. Your existing request reference stays the same.",
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    if (client) await client.query("ROLLBACK");
    return NextResponse.json(
      {
        error:
          e instanceof InputError
            ? e.message
            : "Unable to confirm your update. Retry the same information.",
      },
      { status: e instanceof InputError ? e.status : 503 },
    );
  } finally {
    client?.release();
  }
}

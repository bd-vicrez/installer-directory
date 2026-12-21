import { NextResponse } from "next/server";
import { getPool } from "@/lib/db";
import { InputError, readSmallJson, readStatusToken } from "@/lib/onboarding";
import { agentName, applicationGuide } from "@/lib/application-review-flow";
import { requestRevision } from "@/lib/onboarding-updates";
import { RECOVERY_SELECT, claimRecoveryStatus } from "@/lib/claim-recovery";
export async function POST(request: Request) {
  try {
    const token = readStatusToken((await readSmallJson(request, 1000)).token),
      table =
        token.kind === "application" ? "applications" : "directory_claims";
    const row = (
      await getPool().query(`SELECT * FROM ${table} WHERE id=$1`, [token.id])
    ).rows[0];
    if (!row) throw new InputError("Request not found.", 404);
    const review = token.kind==="application" && row.reviewer===agentName &&
      ["needs_information","expired"].includes(row.status) && !row.installer_id ?
      (await getPool().query(
        `SELECT v.evidence,v.state,v.paused,
          EXISTS(SELECT 1 FROM directory_notifications n WHERE lower(n.recipient)=lower($3)
            AND n.state IN ('failed','uncertain','not_delivered','held')) AS delivery_hold
         FROM directory_automation_cases v WHERE v.task_key=$1 AND v.owner_name=$2
         AND NOT EXISTS(SELECT 1 FROM directory_action_assignments x WHERE x.task_key=v.task_key
           AND (x.assigned_to IS NOT NULL OR x.actor<>$2 OR x.workflow NOT IN ('open','waiting')))`,
        ["application:"+token.id,agentName,row.email])).rows[0] : null;
    const evidence = !review?.paused ? review?.evidence : null;
    const steps = evidence ? applicationGuide(row,evidence) : [];
    const waiting=evidence?.followup && !review.delivery_hold && !evidence.reply && !row.details?.applicant_update;
    const canReopen=!!(row.status==="expired" && review?.paused && review.state==="expired" && review.evidence?.followup);
    return NextResponse.json(
      {
        steps,
        response_start: waiting ? evidence.followup.started : null,
        status: row.status,
        reference:
          token.kind === "claim"
            ? "CLM-" + token.id.slice(0, 8).toUpperCase()
            : row.application_id,
        // A later automated review can invalidate an earlier duplicate warning.
        public_message: steps.length && evidence?.decision?.reason === "evidence_incomplete"
          ? "Check the latest review below before sending more information."
          : row.public_message,
        submitted_at: row.submitted_at,
        reviewed_at: row.reviewed_at,
        kind: token.kind,
        revision: requestRevision(row),
        last_update: row.details?.applicant_update?.submitted_at || null,
        can_update: ["pending", "needs_information"].includes(row.status) ||
          canReopen,
        recovery:
          token.kind === "claim"
            ? claimRecoveryStatus(
                (
                  await getPool().query(RECOVERY_SELECT + " WHERE c.id=$1", [
                    token.id,
                  ])
                ).rows[0],
              )
            : null,
        business:
          token.kind === "application"
            ? {
                business_name: row.business_name,
                mobile_service: row.details?.mobile_service === true,
                street_address: row.street_address,
                city: row.city,
                state: row.state,
                zip_code: row.zip_code,
                phone: row.phone,
                website: row.website,
                install_capabilities: row.install_capabilities,
              }
            : null,
      },
      {
        headers: {
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      },
    );
  } catch (e) {
    return NextResponse.json(
      {
        error:
          e instanceof InputError
            ? e.message
            : "Status temporarily unavailable.",
      },
      { status: e instanceof InputError ? e.status : 503 },
    );
  }
}

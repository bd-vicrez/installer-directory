import type { PoolClient } from "pg";
import { InputError } from "./onboarding";
const ACTOR = "Vicrez Installer Agent (AI)";
const RETRY_REASONS = [
  "business_contact_not_corroborated",
  "business_evidence_incomplete",
  "proof_expired_or_request_changed",
];
const MISSING: Record<string, string> = {
  business_name_on_website: "The official website must identify this shop.",
  business_phone_on_website: "The shop phone must match its official website.",
  public_business_address:
    "The official site must show the matching public shop address.",
  google_business_match: "The business listing must match an operating shop.",
  google_phone_match: "The business listing and shop phone must match.",
  google_website_match:
    "The business listing must link to the official website.",
  google_address_match:
    "The business listing must match the public shop address.",
  geocoded_full_address: "We need a complete, verifiable public shop address.",
  ai_evidence_review: "The independent business sources need further review.",
  listing_consent:
    "The request needs valid authorization to list this business.",
};
export const RECOVERY_SELECT = `SELECT c.*,a.state AS automation_state,a.paused,a.evidence,a.next_check_at,
 x.actor AS assignment_actor,x.assigned_to,a.owner_name,
 EXISTS(SELECT 1 FROM directory_notifications n WHERE lower(n.recipient)=lower(c.email)
   AND n.state IN ('held','not_delivered','uncertain','failed')) AS failed_delivery,
 EXISTS(SELECT 1 FROM installers shop WHERE shop.id=c.installer_id AND shop.status='active') AS active_listing,
 v.id AS proof_id,v.expires_at AS proof_expires_at,v.consumed_at,v.cancelled_at,
 CASE WHEN v.id IS NOT NULL THEN public.directory_claim_proof_eligible(v.id) ELSE false END AS proof_eligible,
 (SELECT MAX(created_at) FROM directory_claim_recovery_requests WHERE claim_id=c.id) AS last_recovery_at,
 (SELECT count(*)::int FROM directory_claim_recovery_requests WHERE claim_id=c.id AND created_at>NOW()-INTERVAL '7 days') AS recovery_count,
 (EXISTS(SELECT 1 FROM directory_owner_grants g WHERE g.installer_id=c.installer_id AND (NOT g.active OR lower(g.email)<>lower(c.email)))
 OR EXISTS(SELECT 1 FROM directory_claims o WHERE o.installer_id=c.installer_id AND o.id<>c.id AND o.status IN ('pending','needs_information','verified') AND lower(o.email)<>lower(c.email))) AS ownership_conflict
 FROM directory_claims c LEFT JOIN directory_automation_cases a ON a.task_key='claim:'||c.id
 LEFT JOIN directory_action_assignments x ON x.task_key='claim:'||c.id
 LEFT JOIN LATERAL (SELECT * FROM directory_claim_verifications WHERE claim_id=c.id ORDER BY created_at DESC,id DESC LIMIT 1) v ON true`;
export function claimRecoveryStatus(row: any, now = Date.now()) {
  const decision = row.evidence?.decision || {},
    expired = !!row.proof_id && new Date(row.proof_expires_at).getTime() <= now;
  const human =
    !!(row.reviewer && row.reviewer !== ACTOR) ||
    !!(row.assignment_actor && row.assignment_actor !== ACTOR) ||
    row.owner_name !== ACTOR || !!row.assigned_to || !!row.owner_grant_id ||
    row.consent_version === "owner-profile-v1" || row.active_listing === false;
  const authorityRisk =
    /\b(?:former|ex.employee|researcher|security|test|marketing|marketer|agency|seo|third.party)\b/i.test(
      row.relationship || "",
    );
  const cooldown =
    !!row.last_recovery_at &&
    now - new Date(row.last_recovery_at).getTime() < 86400000;
  const callbackRequested=!!row.evidence?.callback_requested;
  const callbackAvailable=!!(row.failed_delivery || decision.reason==="delivery_hold" || decision.reason==="business_contact_not_corroborated" || expired)
    && row.status==="needs_information" && ((!!row.paused && row.automation_state==="staff_attention") ||
      (row.failed_delivery && row.automation_state==="awaiting_business_confirmation"))
    && !human && !authorityRisk && !row.ownership_conflict && !callbackRequested && !row.consumed_at
    && row.consent_version==="listing-claim-v1";
  const allowed = !callbackRequested && !row.failed_delivery &&
    ["pending", "needs_information"].includes(row.status) &&
    !human &&
    !authorityRisk &&
    !row.ownership_conflict &&
    !row.consumed_at &&
    row.recovery_count < 3 &&
    !cooldown &&
    ((row.automation_state === "staff_attention" &&
      RETRY_REASONS.includes(decision.reason)) ||
      (row.automation_state === "awaiting_business_confirmation" && expired));
  const waiting =
    row.automation_state === "awaiting_business_confirmation" &&
    ["pending", "needs_information"].includes(row.status) &&
    !!row.proof_id && row.proof_eligible === true &&
    new Date(row.proof_expires_at).getTime() > now &&
    !row.consumed_at && !row.cancelled_at && !row.paused &&
    !row.failed_delivery && !human && !authorityRisk &&
    !row.ownership_conflict && !callbackRequested;
  const recheck = row.evidence?.automatic_recheck;
  const missing = (recheck?.missing || decision.missing || [])
    .filter((k: string) => MISSING[k])
    .map((k: string) => MISSING[k]);
  if ((recheck?.reason || decision.reason) === "business_contact_not_corroborated")
    missing.unshift(
      "Use the shop’s established business email. Supply a link showing that email on the official business website; email changes require B2B support.",
    );
  let next =
    "Your request is queued for review. The daily research limit may delay the next review.";
  if (["verified", "resolved"].includes(row.status))
    next =
      "Your request has been reviewed. Any owner access and publication decisions are shown above.";
  else if (callbackRequested) next="Your callback request is with staff. We will verify the shop through an independently published business number. Access stays on hold.";
  else if (human || row.ownership_conflict || authorityRisk)
    next =
      "B2B support must independently verify authority. Add relevant evidence below; this request cannot bypass staff review.";
  else if (callbackAvailable && row.failed_delivery) next="Email delivery is on hold. Ask for an independent business callback below. A callback request does not grant access.";
  else if (waiting)
    next =
      "Look for “Confirm shop ownership” in your business inbox or spam folder. If you requested access, open the private link and confirm your authority before the deadline. Do not forward the link. You do not need to submit another claim.";
  else if (row.automation_state === "awaiting_business_confirmation" && !expired)
    next = "This verification needs review. Contact B2B support with your claim reference before using an earlier link.";
  else if (allowed && !expired && recheck?.matches)
    next = "The latest public records match. Send an update below to request a fresh authority check. Only the private verification step can confirm your business email.";
  else if (allowed)
    next = expired
      ? "Request a fresh verification review below. A new email is sent only after the business and your authority checks pass again."
      : "Add the missing information below. Eligible automated holds return to the review queue; access stays unapproved.";
  else if (row.automation_state === "recovery_requested")
    next =
      "Your fresh verification review is queued. No further action is needed while the agent checks the public evidence. The daily research limit may delay review; access remains unapproved.";
  else if (cooldown || row.recovery_count >= 3)
    next =
      "Your recent review request is recorded. Allow at least 24 hours between requests; after three requests in seven days, contact B2B support.";
  else if (row.automation_state === "staff_attention")
    next =
      "Add the requested evidence below. B2B support must review this hold.";
  return {
    stage:
      row.automation_state === "recovery_requested"
        ? "New review requested"
        : waiting
          ? "Awaiting your email confirmation"
          : expired
            ? "Verification link expired"
            : row.automation_state === "staff_attention"
              ? "Additional verification needed"
              : "Review status",
    next_step: next,
    missing: waiting || row.automation_state === "recovery_requested" ? [] : missing,
    awaiting_confirmation: waiting,
    expires_at: waiting ? row.proof_expires_at : null,
    can_callback: callbackAvailable,
    callback_requested: callbackRequested,
    can_renew: allowed && expired,
    can_requeue: allowed && !expired,
    last_recovery_at: row.last_recovery_at || null,
  };
}
// This request cannot supply a phone number, replace the mailbox or grant access.
export async function requestCallback(c:PoolClient,id:string,requestId:string) {
  const key="claim:"+id;
  await c.query("SELECT task_key FROM directory_action_assignments WHERE task_key=$1 FOR UPDATE",[key]);
  await c.query("SELECT task_key FROM directory_automation_cases WHERE task_key=$1 FOR UPDATE",[key]);
  const row=(await c.query(RECOVERY_SELECT+" WHERE c.id=$1",[id])).rows[0];
  if (row?.evidence?.callback_requested?.id===requestId) return;
  if (!row || !claimRecoveryStatus(row).can_callback) throw new InputError("Contact B2B support for an independent authority review.",409);
  const note="Callback requested. Independently source the shop phone and confirm the caller's authority with the business. Record the evidence before any access decision. Keep email holds in place.";
  await c.query("UPDATE directory_claim_verifications SET cancelled_at=NOW() WHERE claim_id=$1 AND consumed_at IS NULL AND cancelled_at IS NULL",[id]);
  await c.query(`UPDATE directory_notifications SET state='expired',updated_at=NOW(),last_error='Independent business callback requested'
    WHERE outcome='ownership_verification' AND state IN ('pending','retry') AND record_id IN
    (SELECT id::text FROM directory_claim_verifications WHERE claim_id=$1)`,[id]);
  const updated=await c.query(`UPDATE directory_automation_cases SET next_step=$2,paused=true,state='staff_attention',
    evidence=evidence||jsonb_build_object('callback_requested',jsonb_build_object('id',$3::text,'at',NOW())),
    updated_at=NOW() WHERE task_key=$1 AND (paused AND state='staff_attention' OR state='awaiting_business_confirmation') AND owner_name=$4`,[key,note,requestId,ACTOR]);
  if(!updated.rowCount) throw new InputError("Refresh the request and try again.",409);
  await c.query(`INSERT INTO directory_action_assignments(task_key,kind,record_id,workflow,note,actor,due_at)
    VALUES($1,'claim',$2,'open',$3,$4,NOW()+INTERVAL '1 day')
    ON CONFLICT(task_key) DO UPDATE SET workflow='open',note=EXCLUDED.note,version=directory_action_assignments.version+1,
      due_at=LEAST(directory_action_assignments.due_at,EXCLUDED.due_at),updated_at=NOW()
      WHERE directory_action_assignments.actor=$4 AND directory_action_assignments.assigned_to IS NULL`,[key,id,note,ACTOR]);
  await c.query("INSERT INTO directory_review_audit(kind,record_id,actor,action,note) VALUES('claim',$1,'Applicant via private link','callback_requested',$2)",[id,note]);
}
// Caller holds the claim advisory lock and row lock. Staff ownership always wins.
export async function requestClaimRecovery(
  c: PoolClient,
  claimId: string,
  id: string,
  kind: "information" | "renewal",
) {
  const row = (await c.query(RECOVERY_SELECT + " WHERE c.id=$1", [claimId]))
    .rows[0];
  if (!row) throw new InputError("Request not found.", 404);
  const previous = (
    await c.query(
      "SELECT claim_id,kind FROM directory_claim_recovery_requests WHERE id=$1",
      [id],
    )
  ).rows[0];
  if (previous) {
    if (previous.claim_id !== claimId || previous.kind !== kind)
      throw new InputError("Use the original request reference.", 409);
    return true;
  }
  const status = claimRecoveryStatus(row);
  if (!(kind === "renewal" ? status.can_renew : status.can_requeue)) {
    if (kind === "renewal") throw new InputError(status.next_step, 409);
    return false;
  }
  await c.query(
    "INSERT INTO directory_claim_recovery_requests(id,claim_id,kind) VALUES($1,$2,$3)",
    [id, claimId, kind],
  );
  await c.query(
    "UPDATE directory_claim_verifications SET cancelled_at=COALESCE(cancelled_at,NOW()) WHERE claim_id=$1 AND consumed_at IS NULL",
    [claimId],
  );
  await c.query(
    `UPDATE directory_notifications SET state='expired',last_error='Replaced by an explicit request for fresh verification',updated_at=NOW()
    WHERE outcome='ownership_verification' AND record_id IN (SELECT id::text FROM directory_claim_verifications WHERE claim_id=$1) AND state IN ('pending','retry')`,
    [claimId],
  );
  await c.query(
    `UPDATE directory_automation_cases SET state='recovery_requested',paused=false,next_check_at=NOW(),fingerprint='',
    next_step='Applicant requested a fresh evidence review. Recheck all authority gates before sending a new proof.',updated_at=NOW() WHERE task_key=$1`,
    ["claim:" + claimId],
  );
  await c.query(
    `UPDATE directory_action_assignments SET due_at=NOW(),workflow='open',note='Fresh verification requested; owner access remains unapproved.',updated_at=NOW(),version=version+1 WHERE task_key=$1 AND actor=$2`,
    ["claim:" + claimId, ACTOR],
  );
  await c.query(
    `INSERT INTO directory_review_audit(kind,record_id,actor,action,note,after_data) VALUES('claim',$1,'Applicant via private link','verification_recovery_requested',$2,$3)`,
    [
      claimId,
      "Fresh evidence review requested; previous unconsumed proofs cancelled.",
      JSON.stringify({ request_id: id, kind }),
    ],
  );
  return true;
}

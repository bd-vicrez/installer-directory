import type { PoolClient } from "pg";
import { InputError } from "@/lib/onboarding";

// The agent can identify an existing business number. Only authenticated
// staff can record a conversation and separately review the request.
export const callbackJoins = `
 LEFT JOIN LATERAL (
   SELECT id,actor,after_data data,created_at FROM directory_review_audit
   WHERE kind='claim' AND record_id=c.id AND action='business_sources'
   ORDER BY created_at DESC,id DESC LIMIT 1
 ) src ON true
 LEFT JOIN LATERAL (
   SELECT id,after_data data,created_at FROM directory_review_audit
   WHERE kind='claim' AND record_id=c.id AND action='business_callback'
   ORDER BY created_at DESC,id DESC LIMIT 1
 ) calllog ON true`;

const current = `(src.data->'binding'=jsonb_build_object(
  'snapshot',directory_shop_identity(i),'google_place_id',i.google_place_id,
  'payload_hash',c.payload_hash,'email',c.email,'relationship',c.relationship,
  'applicant_update',c.details->'applicant_update')
  AND src.actor='Vicrez Installer Agent (AI)'
  AND i.status='active' AND COALESCE(i.google_status,'') NOT IN ('CLOSED_PERMANENTLY','CLOSED_TEMPORARILY')
  AND c.owner_grant_id IS NULL AND c.consent_version<>'owner-profile-v1'
  AND src.created_at>now()-interval '7 days'
  AND (src.data->>'checked_at')::timestamptz BETWEEN now()-interval '7 days' AND now()+interval '5 minutes')`;
const ready = `(${current} AND src.data->>'ready'='true'
  AND src.data->>'directory_phone'='true' AND src.data->>'site_match'='true'
  AND src.data->>'place_match'='true' AND src.data->>'website_phone'='true'
  AND length(src.data->>'place_id')>0 AND length(src.data->>'source_hash')=64
  AND src.data->>'phone' ~ '^[0-9]{10}$'
  AND src.data->>'phone'=right(regexp_replace(i.phone,'[^0-9]','','g'),10))`;
const noConflict = `(c.relationship !~* '(former|agency|marketer|third.party|ex.employee)'
  AND NOT EXISTS (SELECT 1 FROM directory_owner_grants g WHERE g.installer_id=c.installer_id
    AND (NOT g.active OR lower(g.email)<>lower(c.email)))
  AND NOT EXISTS (SELECT 1 FROM directory_claims other WHERE other.installer_id=c.installer_id
    AND other.id<>c.id AND other.status IN ('pending','needs_information','verified')
    AND lower(other.email)<>lower(c.email)))`;
const confirmed = `(${ready} AND ${noConflict} AND calllog.data->>'outcome'='confirmed'
 AND calllog.data->'binding'=src.data->'binding' AND calllog.data->>'phone'=src.data->>'phone'
 AND calllog.data->>'place_id'=src.data->>'place_id' AND calllog.created_at>now()-interval '7 days')`;

export const callbackSummary = `CASE WHEN ${current} THEN jsonb_build_object(
 'version',src.id::text,'checked',src.data->>'checked_at','ready',${ready},
 'site',src.data->>'site','phone',CASE WHEN ${ready} THEN src.data->>'phone' END,
 'website_phone',src.data->'website_phone','directory_phone',src.data->'directory_phone',
 'site_match',src.data->'site_match','place_match',src.data->'place_match',
 'confirmed',${confirmed},'conflict',NOT ${noConflict},
 'last',calllog.data->>'outcome','last_id',calllog.id::text,
 'overdue',EXISTS(SELECT 1 FROM directory_action_assignments x
  WHERE x.task_key='claim:'||c.id AND x.due_at<now())) END`;

export const grantByPhone = `(c.verification_channel<>'existing-business-phone' OR EXISTS(
 SELECT 1 FROM (SELECT 1) anchor ${callbackJoins} WHERE ${confirmed}))`;

export async function checkCallback(
  client: PoolClient, id: string, reviewer: string, note: string,
  attempt?: Record<string, unknown>,
) {
  const proof = (await client.query(`
    SELECT c.status,src.id::text version,src.data,calllog.id::text last_id,
      ${ready} ready, ${noConflict} clear, ${confirmed} confirmed
    FROM directory_claims c JOIN installers i ON i.id=c.installer_id
    ${callbackJoins} WHERE c.id=$1 FOR UPDATE OF c,i`,[id])).rows[0];
  if (!attempt) {
    if (!proof?.confirmed)
      throw new InputError("Record a current, confirmed business callback and resolve any competing claims first.",409);
    return;
  }
  if (!proof?.ready || !["pending","needs_information"].includes(proof.status)
      || attempt.version !== proof.version || (attempt.last_id ?? null) !== proof.last_id)
    throw new InputError("The business number or review changed. Reload before logging a callback.",409);
  const outcome = attempt.outcome;
  if (typeof outcome!=="string" || !["no_answer","wrong_number","denied","confirmed"].includes(outcome)
      || note.length<20 || !reviewer)
    throw new InputError("Choose an outcome and enter at least 20 characters of staff notes.");
  if (outcome==="confirmed" && (!proof.clear || attempt.authority !== true))
    throw new InputError("Verify authority and resolve conflicting ownership evidence first.",409);
  const data = {outcome, source_id:proof.version, binding:proof.data.binding,
                phone:proof.data.phone, place_id:proof.data.place_id};
  await client.query(`INSERT INTO directory_review_audit(kind,record_id,actor,action,note,after_data)
    VALUES('claim',$1,$2,'business_callback',$3,$4)`,[id,reviewer,outcome.replaceAll("_"," ")+" · "+note,JSON.stringify(data)]);
}

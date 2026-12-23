import { NextRequest, NextResponse } from "next/server";
import { callbackJoins, callbackSummary, checkCallback } from "@/lib/business-callback";
import { getPool } from "@/lib/db";
import { requireAdmin, adminIdentity } from "@/lib/admin-auth";
import { sameOrigin } from "@/lib/directory-rfq";
import {
  InputError,
  readSmallJson,
  textField,
  ownerDetails,
  projectExamples,
  serviceFields,
} from "@/lib/onboarding";
import { photoIds, validatePhotos } from "@/lib/shop-photos";
import { refreshContactPages } from "@/lib/contact-refresh";
export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (auth) return auth;
  const id = request.nextUrl.searchParams.get("id");
  if (id !== null && !/^[0-9a-f-]{36}$/i.test(id))
    return NextResponse.json(
      { error: "Choose a valid request" },
      { status: 400 },
    );
  try {
    const rows = (
      await getPool().query(
        `SELECT c.*, ${callbackSummary} AS business_check,
          EXISTS(SELECT 1 FROM directory_notifications n WHERE lower(n.recipient)=lower(c.email) AND n.state IN ('not_delivered','failed','uncertain','held')) AS delivery_hold,
          EXISTS(SELECT 1 FROM directory_action_assignments x WHERE x.task_key='claim:'||c.id AND (x.assigned_to IS NOT NULL OR x.actor<>'Vicrez Installer Agent (AI)')) AS staff_owned,
          (SELECT json_build_object('state',v.state,'callback',v.evidence->'callback_requested','next_step',v.next_step,'next_check_at',v.next_check_at,'updated_at',v.updated_at,'paused',v.paused,'ticket',v.zendesk_ticket_id,'reason',v.evidence->'decision'->>'reason','missing',v.evidence->'decision'->'missing','recheck',v.evidence->'automatic_recheck') FROM directory_automation_cases v WHERE v.task_key='claim:'||c.id) AS automation,(SELECT COALESCE(jsonb_agg(jsonb_build_object('id',p.id,'caption',p.caption)),'[]'::jsonb) FROM directory_shop_photos p WHERE p.installer_id=c.installer_id AND (c.details->'photo_ids') ? p.id::text) AS proposed_photos,i.business_name,i.slug,EXTRACT(EPOCH FROM NOW()-c.submitted_at)/86400 AS age_days FROM directory_claims c JOIN installers i ON i.id=c.installer_id ${callbackJoins} WHERE ($1::text IS NULL OR c.id::text=$1) ORDER BY (c.status IN ('pending','needs_information','verified')) DESC,c.submitted_at LIMIT 200`,
        [id],
      )
    ).rows;
    return NextResponse.json(
      { claims: rows },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json({ error: "Queue unavailable." }, { status: 503 });
  }
}
export async function PATCH(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (auth) return auth;
  let client;
  try {
    if (!sameOrigin(request)) throw new InputError("Invalid origin.", 403);
    const b = await readSmallJson(request),
      id = textField(b.id, "claim", 1, 80),
      reviewer = textField(
        adminIdentity?.(request)?.username || b.reviewer,
        "reviewer",
        2,
        100,
      ),
      note = textField(b.note, "review note", 10, 1500),
      status = textField(b.status, "status", 1, 30),
      message = textField(b.public_message, "status message", 0, 500);
    if (
      ![
        "pending",
        "needs_information",
        "verified",
        "resolved",
        "rejected",
      ].includes(status)
    )
      throw new InputError("Choose a review status.");
    const channel = textField(
        b.verification_channel,
        "verification channel",
        0,
        100,
      ),
      evidence = textField(
        b.verification_evidence,
        "verification evidence",
        0,
        1500,
      );
    client = await getPool().connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(19313,hashtext($1))",["claim:"+id]);
    const claim = (
      await client.query(
        "SELECT * FROM directory_claims WHERE id=$1 FOR UPDATE",
        [id],
      )
    ).rows[0];
    if (!claim) throw new InputError("Claim not found.", 404);
    if (b.action === "callback") {
      await checkCallback(client,id,adminIdentity(request)?.username || "",note,b);
      await client.query("COMMIT");
      return NextResponse.json({ success:true });
    }
    if (channel === "existing-business-phone" && ["verified","resolved"].includes(status))
      await checkCallback(client,id,reviewer,note);
    const ownerProposal = claim.consent_version === "owner-profile-v1";
    // Regranting access reuses the grant ID. Compare timestamps in Postgres
    // so a proposal from before revocation cannot use the replacement grant.
    const ownerVerified = claim.owner_grant_id
      ? !!(
          await client.query(
            `SELECT id FROM directory_owner_grants
             WHERE id=$1 AND installer_id=$2 AND email=$3 AND active
               AND ($4::text IS NULL OR updated_at <=
                 (SELECT submitted_at FROM directory_claims WHERE id=$4))
             FOR SHARE`,
            [claim.owner_grant_id, claim.installer_id, claim.email, ownerProposal ? id : null],
          )
        ).rows[0]
      : false;
    if (
      ["verified", "resolved"].includes(status) &&
      (!(
        [
          "business-domain-email",
          "existing-business-phone",
          "business-document-review",
        ].includes(channel) ||
        ((channel === "owner-portal" || channel === "verified-business-email") && ownerVerified)
      ) ||
        evidence.length < 20 ||
        b.confirm_identity !== true)
    )
      throw new InputError(
        "Record independent business-controlled verification before resolving a claim. Public contact details alone are not proof.",
      );
    const priorListing =
      b.publish_details === true
        ? (
            await client.query(
              "SELECT owner_details,owner_details_confirmed_at,install_capabilities,service_source FROM installers WHERE id=$1 FOR UPDATE",
              [claim.installer_id],
            )
          ).rows[0]
        : null;
    let publishedDetails: Record<string, unknown> | null = null;
    if (b.publish_details === true) {
      if (status !== "resolved" || b.confirm_publish !== true)
        throw new InputError(
          "Resolve ownership and confirm the exact submitted details for publication.",
        );
      if (ownerProposal && !ownerVerified)
        throw new InputError(
          "Owner access changed. Ask the current owner to submit a fresh proposal.",
          409,
        );
      if (!priorListing) throw new InputError("Listing not found.", 404);
      // The claim also contains private correspondence and supporting evidence.
      // Rebuild both sides from public fields, including nested project fields.
      const prior = priorListing.owner_details_confirmed_at
        ? priorListing.owner_details || {}
        : {};
      const proposed = claim.details;
      const fields = Object.entries(ownerDetails(proposed)).filter(
        ([key, value]) => value || (ownerProposal && Object.hasOwn(proposed, key)),
      );
      publishedDetails = {
        ...ownerDetails(prior),
        ...Object.fromEntries(fields),
      };
      if (prior.vehicle_brands)
        publishedDetails.vehicle_brands = textField(
          prior.vehicle_brands, "vehicle brands", 0, 500,
        );
      const ids = photoIds(
        ownerProposal && proposed.photo_ids !== undefined
          ? proposed.photo_ids
          : prior.photo_ids ?? [],
      );
      const replacingProjects = ownerProposal && proposed.projects !== undefined;
      const projects = projectExamples(
        replacingProjects ? proposed.projects : prior.projects,
      ) || [];
      if (ownerProposal) await validatePhotos(client, claim.installer_id, ids);
      if (
        projects.some((p) => !ids.includes(p.photo_id)) ||
        (replacingProjects && projects.length &&
          (b.confirm_projects_reviewed !== true || proposed.projects_confirmed !== true))
      )
        throw new InputError(
          "Review the real completed project details and associated photos before publication.",
        );
      if (ids.length) publishedDetails.photo_ids = ids;
      if (projects.length) publishedDetails.projects = projects;
      await client.query(
        "UPDATE installers SET owner_details=$1,owner_details_confirmed_at=NOW(),updated_at=NOW() WHERE id=$2",
        [JSON.stringify(publishedDetails), claim.installer_id],
      );
      // Portal proposals inherit legacy owner_details, including stale services.
      // Only the ordinary claim form collects new category selections.
      if (!ownerProposal && proposed.services?.length)
        await client.query(
          "UPDATE installers SET install_capabilities=$1,service_source='Shop-declared; ownership reviewed' WHERE id=$2",
          [serviceFields(proposed.services), claim.installer_id],
        );
    }
    await client.query(
      "UPDATE directory_claims SET status=$1,reviewer=$2,review_note=$3,verification_channel=$4,verification_evidence=$5,public_message=$6,reviewed_at=NOW() WHERE id=$7",
      [status, reviewer, note, channel, evidence, message, id],
    );
    await client.query(
      "INSERT INTO directory_review_audit(kind,record_id,actor,action,note,before_data,after_data) VALUES('claim',$1,$2,$3,$4,$5,$6)",
      [
        id,
        reviewer,
        status,
        note,
        JSON.stringify({ status: claim.status, listing: priorListing }),
        JSON.stringify({
          status,
          channel,
          evidence,
          publish_details: b.publish_details === true,
          details: publishedDetails,
        }),
      ],
    );
    await client.query("COMMIT");
    refreshContactPages("");
    return NextResponse.json({ success: true });
  } catch (e) {
    if (client) await client.query("ROLLBACK");
    return NextResponse.json(
      {
        error:
          e instanceof InputError ? e.message : "Review could not be saved.",
      },
      { status: e instanceof InputError ? e.status : 503 },
    );
  } finally {
    client?.release();
  }
}

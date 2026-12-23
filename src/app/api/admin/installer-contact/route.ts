import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, adminIdentity } from "@/lib/admin-auth";
import { getPool } from "@/lib/db";
import { validBusinessEmail } from "@/lib/installer-contact";
import { sameOrigin } from "@/lib/directory-rfq";
import { refreshContactPages } from "@/lib/contact-refresh";
import { InputError } from "@/lib/onboarding";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };
const fields =
  "id,slug,business_name,status,routing_email,quote_routing_enabled,owner_inquiry_paused,quote_routing_basis,public_email,public_email_approved,public_email_approved_at,public_email_approval_note";
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;
  if (request.nextUrl.searchParams.get("recovery")==="1") {
    try {
      const result = await getPool().query(`
        SELECT i.slug,i.business_name,entry->>'state' health,entry->>'reason' cause,
          CASE WHEN (p->'binding'->'snapshot')=directory_shop_identity(i)
            AND p->'binding'->'google_place_id' IS NOT DISTINCT FROM COALESCE(to_jsonb(i.google_place_id),'null'::jsonb)
            AND p->'binding'->>'recipient_hash'=encode(sha256(convert_to(lower(trim(COALESCE(i.routing_email,''))),'UTF8')),'hex')
            AND (p->>'checked_at')::timestamptz BETWEEN now()-interval '7 days' AND now()+interval '5 minutes'
            AND op.checked_at>now()-interval '36 hours'
            THEN json_build_object('checked',p->>'checked_at','ready',p->'ready','site',p->>'site',
             'mail',p->>'mail_check','phone',p->>'phone',
             'candidate',CASE WHEN op.ok AND p->>'ready'='true' AND p->>'mail_check'='clear'
              AND NOT EXISTS(SELECT 1 FROM directory_notifications n WHERE lower(n.recipient)=lower(p->>'candidate')
                AND n.state IN ('held','failed','uncertain','not_delivered')) THEN p->>'candidate' END)
            END proof
        FROM directory_operation_runs h CROSS JOIN LATERAL jsonb_array_elements(h.details->'issues') entry
        JOIN installers i ON i.id=entry->>'installer_id'
        LEFT JOIN directory_operation_runs op ON op.name='installer-contact-recovery'
        LEFT JOIN LATERAL jsonb_array_elements(op.details->'shops') p ON p->>'id'=i.id
        WHERE h.name='contact-health' AND entry->>'paused_by_checker'='true'
          AND i.status='active' AND NOT i.quote_routing_enabled AND NOT i.owner_inquiry_paused
        ORDER BY i.business_name,i.id LIMIT 200`);
      return NextResponse.json({shops:result.rows},{headers});
    } catch {
      return NextResponse.json({error:"Contact research unavailable."},{status:503,headers});
    }
  }
  const query = request.nextUrl.searchParams.get("shop")?.trim();
  if (!query || query.length > 180)
    return NextResponse.json(
      { error: "Enter a shop ID or profile slug." },
      { status: 400, headers },
    );
  try {
    const { rows } = await getPool().query(
      `SELECT ${fields} FROM installers WHERE id::text=$1 OR slug=$1 LIMIT 1`,
      [query],
    );
    const setup = rows[0]
      ? (
          await getPool().query(
            `SELECT s.recipient,s.confirmed_at,n.state AS delivery_state,directory_quote_setup_eligible(s.id,true) AS ready
      FROM directory_owner_quote_setup s LEFT JOIN directory_notifications n ON n.event_key='owner-setup:'||s.id::text WHERE s.installer_id=$1 ORDER BY s.created_at DESC LIMIT 1`,
            [rows[0].id],
          )
        ).rows[0] || null
      : null;
    return rows[0]
      ? NextResponse.json({ ...rows[0], quote_setup: setup }, { headers })
      : NextResponse.json(
          { error: "Shop not found." },
          { status: 404, headers },
        );
  } catch {
    return NextResponse.json(
      { error: "Contact settings unavailable." },
      { status: 503, headers },
    );
  }
}
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;
  if (!sameOrigin(request))
    return NextResponse.json(
      { error: "Open this form in the admin site." },
      { status: 403, headers },
    );
  let body;
  try {
    const raw = await request.text();
    if (raw.length > 4096) throw new Error();
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json(
      { error: "Invalid contact settings." },
      { status: 400, headers },
    );
  }
  if (
    !body ||
    typeof body.id !== "string" ||
    body.id.length > 80 ||
    typeof body.routing_email !== "string" ||
    typeof body.public_email !== "string" ||
    typeof body.quote_routing_enabled !== "boolean" ||
    typeof body.public_email_approved !== "boolean" ||
    typeof body.note !== "string" ||
    body.note.trim().length < 10 ||
    body.note.length > 500 ||
    (body.routing_email && !validBusinessEmail(body.routing_email)) ||
    (body.public_email && !validBusinessEmail(body.public_email)) ||
    (body.quote_routing_enabled && !body.routing_email) ||
    (body.public_email_approved && !body.public_email)
  )
    return NextResponse.json(
      {
        error:
          "Check the email fields and include a record of the shop’s permission or requested change (10–500 characters).",
      },
      { status: 400, headers },
    );
  const client = await getPool().connect();
  let slug = "";
  try {
    await client.query("BEGIN");
    // Match owner-portal lock order. Existing routing stays unchanged unless staff saves it.
    await client.query(
      "SELECT id FROM directory_owner_grants WHERE installer_id=$1 FOR UPDATE",
      [body.id],
    );
    const before = (
      await client.query(
        "SELECT routing_email,quote_routing_enabled FROM installers WHERE id=$1 FOR UPDATE",
        [body.id],
      )
    ).rows[0];
    if (
      body.quote_routing_enabled &&
      (!before?.quote_routing_enabled ||
        (before.routing_email || "").toLowerCase() !==
          body.routing_email.trim().toLowerCase())
    ) {
      const ready = (
        await client.query(
          `SELECT id FROM directory_owner_quote_setup WHERE installer_id=$1 AND recipient=$2 AND directory_quote_setup_eligible(id,true) ORDER BY created_at DESC LIMIT 1`,
          [body.id, body.routing_email.trim().toLowerCase()],
        )
      ).rows[0];
      if (!ready)
        throw new InputError(
          "Before enabling a new recipient, the approved owner must confirm current services, availability, participation and the labeled inbox test in Manage Your Shop. Keep all suppressions in place.",
          409,
        );
    }
    const { rows } = await client.query(
      `UPDATE installers SET routing_email=$2,quote_routing_enabled=$3,
      quote_routing_basis='admin-reviewed',public_email=$4,public_email_approved=$5,
      public_email_approved_at=CASE WHEN $5 THEN NOW() ELSE NULL END,public_email_approval_note=$6,updated_at=NOW()
      WHERE id::text=$1 RETURNING ${fields}`,
      [
        body.id,
        body.routing_email.trim() || null,
        body.quote_routing_enabled,
        body.public_email.trim() || null,
        body.public_email_approved,
        body.note.trim(),
      ],
    );
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return NextResponse.json(
        { error: "Shop not found." },
        { status: 404, headers },
      );
    }
    await client.query(
      "INSERT INTO installer_contact_audit(installer_id,actor,action,note) VALUES($1,$2,$3,$4)",
      [
        body.id,
        adminIdentity?.(request)?.username ||
          process.env.ADMIN_USERNAME ||
          "admin",
        "contact-permissions-updated",
        body.note.trim(),
      ],
    );
    await client.query("COMMIT");
    slug = rows[0].slug;
    refreshContactPages(slug);
    return NextResponse.json({ saved: true, ...rows[0] }, { headers });
  } catch (e) {
    await client.query("ROLLBACK");
    return NextResponse.json(
      {
        error:
          e instanceof InputError
            ? e.message
            : "Contact settings could not be confirmed. Reload the shop before retrying.",
      },
      { status: e instanceof InputError ? e.status : 503, headers },
    );
  } finally {
    client.release();
  }
}

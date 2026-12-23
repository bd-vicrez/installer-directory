import { rfqFetch } from "./directory-rfq";
import { ownerLoginToken } from "./owner-access";
import { claimVerificationToken } from "./claim-verification";
import { quoteSetupToken } from "./owner-quote-setup";
import { statusToken } from "./onboarding";
import { timingSafeEqual, createHash } from "node:crypto";
import type { Pool } from "pg";
import {
  validCustomerEmail,
  customerReplyHref,
  QUOTE_SUPPORT_EMAIL,
} from "./quote-contact";

export function operationsAuthorized(request: Request) {
  const expected = process.env.DIRECTORY_OPERATIONS_SECRET || "";
  const supplied = (request.headers.get("authorization") || "").replace(
    /^Bearer /,
    "",
  );
  const expectedBytes = Buffer.from(expected),
    suppliedBytes = Buffer.from(supplied);
  return (
    expected.length >= 32 &&
    suppliedBytes.length === expectedBytes.length &&
    timingSafeEqual(suppliedBytes, expectedBytes)
  );
}
export const PILOT_SUBJECT =
  "Invitation: confirm your shop for the Vicrez installer pilot";
export function notificationMessage(row: Record<string, any>) {
  const reminder = row.kind === "inquiry-reminder";
  const quoteAlert =
    row.kind === "staff" && row.event_key?.startsWith("quote-delivery:");
  const ownershipProof =
    row.kind === "claim" && row.outcome === "ownership_verification";
  const businessSupport =
    quoteAlert ||
    ["application", "claim", "owner", "owner-setup", "staff"].includes(
      row.kind,
    );
  if (reminder && !validCustomerEmail(row.customer_email))
    throw new Error("Reminder customer address is unavailable");
  const labels: Record<string, string> = {
    quote_setup_test: "[TEST] Confirm your quote inbox",
    owner_login: "Owner sign-in",
    ownership_verification: "Confirm shop ownership",
    received: "Request received",
    pending: "Review pending",
    needs_information: "Additional information needed",
    application_reminder: "Complete your shop application",
    application_final: "Final reminder for your shop application",
    expired: "Application expired",
    approved: "Listing approved",
    verified: "Ownership review verified",
    resolved: "Listing review completed",
    rejected: "Request not approved",
    test: "Delivery test",
    installer_summary: "Daily shop review",
    staff_alert: "Review queue needs attention",
    staff_recovered: "Quote delivery monitoring recovered",
  };
  const label = labels[row.outcome] || "Request update";
  const type =
    row.kind === "application" ? "shop application" : "listing review request";
  const explanation: Record<string, string> = {
    ownership_verification:
      "A request was made to manage this shop using this business email. We independently checked the business contact. Open the private link below only if you are the owner or an authorized employee who requested access. You must explicitly confirm before access is approved. This link works once and expires after 48 hours. If you did not request access, do not confirm or forward it; contact B2B support.",
    owner_login:
      "Use the private link below to manage your shop. It expires 30 minutes after being requested and works once. If you did not request this, ignore this message. Do not forward the link.",
    received: `We saved your ${type}. The Vicrez installer team will review it. Submission does not grant ownership access or guarantee a listing.`,
    application_reminder: "We still need information to review your listing. Use the private status link or reply with your reference. After 14 days without a response your application can expire. You can reopen it with updated details.",
    application_final: "Please send the missing information within seven days. Without a response your application may expire. You can reopen it through the same private status page.",
    expired: "You can reopen your application with new information through your private status link.",
    needs_information:
      "The reviewer needs additional information before continuing. Open your private status link for the current request. Reply to this email with the reference below if you need help.",
    approved:
      "Your directory listing has been approved. This is a directory listing; wholesale dealer membership is a separate program.",
    verified:
      "Your relationship to the listing has been reviewed. Requested listing changes may still require a publication decision.",
    resolved:
      "The review is complete. Open your private status link for the reviewer’s public update.",
    rejected:
      "Your request was not approved in its current form. Open the status link for the reviewer’s public update. You can reply with this reference if you need clarification.",
    pending: "Your request is pending review.",
    test: "This is the designated Vicrez installer notification delivery test. No customer application, shop claim or installation inquiry was created.",
    installer_summary: "Review the installer decisions and open exceptions below. Sign in to https://installers.vicrez.com/admin/operations for details.",
    staff_recovered: "Monitoring has resumed. Individual quote exceptions still need their own review.",
    staff_alert:
      "The installer operations queue needs attention. Review the counts below and open https://installers.vicrez.com/admin/actions for prioritized tasks and https://installers.vicrez.com/admin/operations for delivery evidence. Sign in to view private requests.",
  };
  const link =
    row.kind === "owner-setup"
      ? "https://installers.vicrez.com/owner/quote-setup#" +
        quoteSetupToken(row.record_id)
      : ownershipProof
        ? "https://installers.vicrez.com/claim/verify#" +
          claimVerificationToken(row.record_id)
        : row.kind === "owner"
          ? "https://installers.vicrez.com/owner#" +
            ownerLoginToken(row.record_id)
          : ["test", "staff", "pilot", "inquiry-reminder"].includes(row.kind)
            ? ""
            : "https://installers.vicrez.com/request-status#" +
              statusToken(row.kind, row.record_id, row.created_at);
  const text = `${label}\n\n${explanation[row.outcome] || explanation.pending}\n\nReference: ${row.reference}${row.public_message ? "\n\nReviewer update: " + row.public_message : ""}${link ? "\n\nPrivate status link: " + link + "\nKeep this link private." : ""}\n\nVicrez Installer Network\nhttps://installers.vicrez.com/\nReply to support@vicrez.com for assistance.`;
  return {
    personalizations: [
      {
        to: [{ email: row.recipient }],
        custom_args: { directory_notice_id: String(row.id) },
      },
    ],
    from: {
      email:
        reminder || businessSupport
          ? "b2bsupport@vicrez.com"
          : "support@vicrez.com",
      name: "Vicrez Installer Network",
    },
    reply_to: {
      email: reminder
        ? row.customer_email
        : businessSupport
          ? QUOTE_SUPPORT_EMAIL
          : "support@vicrez.com",
    },
    subject:
      row.kind === "inquiry-reminder"
        ? "Reminder: installation inquiry " + row.reference
        : row.kind === "pilot"
          ? PILOT_SUBJECT
          : `${row.kind === "test" ? "[TEST] " : ""}Vicrez installer ${label.toLowerCase()} · ${row.reference}`,
    content: [
      {
        type: "text/plain",
        value:
          row.kind === "inquiry-reminder"
            ? `Reminder for ${row.reference}. If you have not contacted the customer yet, reply directly to this email to discuss the project, pricing and scheduling. Your reply goes to ${row.customer_email}.

Email customer: ${row.customer_reply_url}

If you have already contacted the customer, you can update the inquiry status using the private link below. Saving a status does not send an email. This is the only reminder for this shop and inquiry.

${row.reminder_url}

Keep this shop link private. No appointment is confirmed.
Vicrez Installer Network
For help with the inquiry, contact ${QUOTE_SUPPORT_EMAIL}. Quotes and scheduling go directly to the customer.`
            : row.kind === "owner-setup"
              ? `This is the single delivery test you requested for your shop. It is not a customer quote.\n\n${row.public_message}\n\nOpen this private link and explicitly confirm receipt within 48 hours:\n${link}\n\nEmail scanners do not confirm the test. This test does not change quote routing. New recipients require participation review. Keep this link private.\n\nFor help: ${QUOTE_SUPPORT_EMAIL}`
              : row.kind === "pilot"
                ? row.public_message
                : businessSupport
                  ? text.replace(
                      "Reply to support@vicrez.com for assistance.",
                      `For help, contact ${QUOTE_SUPPORT_EMAIL}.`,
                    )
                  : text,
      },
    ],
    tracking_settings: {
      click_tracking: { enable: false, enable_text: false },
      open_tracking: { enable: false },
    },
  };
}
export async function processNotifications(
  pool: Pool,
  transport: typeof fetch = fetch,
  eventPrefix: string | null = null,
) {
  if (process.env.DIRECTORY_NOTIFICATIONS_ENABLED !== "1")
    return { enabled: false, processed: 0 };
  if (!process.env.SENDGRID_API_KEY)
    throw new Error("Notification provider is not configured");
  // A crashed send may already have reached the provider. Hold it for reconciliation, never blindly resend it.
  await pool.query(
    "UPDATE directory_notifications SET state='uncertain',last_error='Worker stopped before acceptance was recorded',updated_at=NOW() WHERE state='sending' AND lease_until<NOW()",
  );
  const rows = (
    await pool.query(
      `WITH candidates AS (
    SELECT id FROM directory_notifications WHERE state IN ('pending','retry') AND next_attempt_at<=NOW()
    AND ($1::text IS NULL OR starts_with(event_key,$1))
    ORDER BY CASE WHEN kind='staff' AND event_key LIKE 'quote-delivery:%' THEN 0 ELSE 1 END,created_at FOR UPDATE SKIP LOCKED LIMIT 2
  ) UPDATE directory_notifications n SET state='sending',attempts=attempts+1,lease_until=NOW()+INTERVAL '3 minutes',updated_at=NOW()
    FROM candidates c WHERE n.id=c.id RETURNING n.*`,
      [eventPrefix],
    )
  ).rows;
  for (const row of rows) {
    if(row.kind==="application" && ["application_reminder","application_final"].includes(row.outcome)) {
      const eligible=(await pool.query(
        `SELECT 1 FROM applications a JOIN directory_automation_cases v ON v.task_key='application:'||a.id
        JOIN directory_action_assignments x ON x.task_key=v.task_key
        JOIN directory_notifications initial ON initial.id::text=v.evidence->'followup'->>'notice'
        JOIN directory_notifications msg ON msg.id=$1
        WHERE a.id=msg.record_id AND a.application_id=msg.reference AND lower(a.email)=lower(msg.recipient)
          AND msg.state='sending' AND msg.created_at>NOW()-INTERVAL '2 hours'
          AND msg.event_key=v.task_key||':followup:'||initial.id::text||':'||msg.outcome
          AND initial.record_id=a.id AND initial.kind='application' AND initial.state='delivered'
          AND initial.delivered_at IS NOT NULL AND initial.outcome='needs_information'
          AND initial.public_message=a.public_message AND lower(initial.recipient)=lower(a.email)
          AND a.status='needs_information' AND a.installer_id IS NULL AND a.reviewer='Vicrez Installer Agent (AI)'
          AND v.owner_name=a.reviewer AND NOT v.paused AND v.state IN ('needs_information','staff_attention')
          AND v.fingerprint=v.evidence->'followup'->>'fingerprint' AND NOT (v.evidence ? 'reply')
          AND NOT (a.details ? 'applicant_update') AND v.zendesk_ticket_id IS NULL
          AND x.assigned_to IS NULL AND x.actor=a.reviewer AND x.workflow IN ('open','waiting')
          AND EXISTS(SELECT 1 FROM directory_operation_runs WHERE name='installer-support-sync' AND ok AND checked_at>NOW()-INTERVAL '75 minutes')
          AND NOT EXISTS(SELECT 1 FROM directory_review_audit h WHERE h.kind='application' AND h.record_id=a.id
            AND h.action IN ('information_supplied','support_reply_linked','reopened'))
          AND NOT EXISTS(SELECT 1 FROM directory_notifications n WHERE lower(n.recipient)=lower(a.email)
            AND n.state IN ('not_delivered','held','failed','uncertain'))`,[row.id])).rowCount;
      if(!eligible) {
        await pool.query("UPDATE directory_notifications SET state='expired',lease_until=NULL,last_error='Application follow-up no longer eligible',updated_at=NOW() WHERE id=$1 AND state='sending'",[row.id]);
        continue;
      }
    }
    if (row.kind === "owner-setup") {
      const s = (
        await pool.query(
          "SELECT recipient,directory_quote_setup_eligible(id,false) eligible FROM directory_owner_quote_setup WHERE id=$1",
          [row.record_id],
        )
      ).rows[0];
      if (!s?.eligible || s.recipient !== row.recipient) {
        await pool.query(
          "UPDATE directory_notifications SET state='expired',lease_until=NULL,last_error='Quote setup expired, changed or access withdrawn',updated_at=NOW() WHERE id=$1 AND state='sending'",
          [row.id],
        );
        continue;
      }
    }
    if (row.kind === "claim" && row.outcome === "ownership_verification") {
      const proof = (
        await pool.query(
          "SELECT recipient,directory_claim_proof_eligible(id) AS eligible FROM directory_claim_verifications WHERE id=$1",
          [row.record_id],
        )
      ).rows[0];
      if (!proof?.eligible || proof.recipient !== row.recipient) {
        await pool.query(
          "UPDATE directory_notifications SET state='expired',lease_until=NULL,last_error='Ownership proof expired, changed or needs staff review',updated_at=NOW() WHERE id=$1 AND state='sending'",
          [row.id],
        );
        continue;
      }
    }
    if (row.kind === "inquiry-reminder") {
      let detail: any = null;
      try {
        const r = await rfqFetch("/internal/directory-rfq/reminder-check", {
          job_id: row.record_id,
        });
        if (!r.ok) {
          if ([400, 403, 404, 409, 410].includes(r.status))
            detail = { ineligible: true };
          else throw Error();
        } else {
          detail = await r.json();
          if (row.public_message === "provider-confirmed-handoff") {
            // Do not transfer a monitoring decision into a permanent right to email.
            const response = await rfqFetch("/internal/directory-rfq/requests?id=" + Number(detail.submission_id));
            if (!response.ok) throw Error();
            const inventory = await rfqFetch("/internal/directory-rfq/requests");
            if (!inventory.ok) throw Error();
            const recent = await inventory.json();
            const items = (await response.json()).requests;
            const current = items?.length === 1 ? items[0] : null;
            const mailbox = String(detail.customer_email || "").trim().toLowerCase();
            const overlap = !Array.isArray(recent.requests) || recent.requests.some((other: any) =>
              other.submission_id !== detail.submission_id &&
              String(other.email || "").trim().toLowerCase() === mailbox &&
              Math.abs(Date.parse(other.created_at) - Date.parse(current?.created_at)) <= 30*86400000);
            const job = current?.deliveries?.length === 1 ? current.deliveries[0] : null;
            const age = Date.now() - Date.parse(current?.created_at);
            if (overlap || recent.worker_recent !== true || !mailbox || current?.email?.trim().toLowerCase() !== mailbox
              || current?.submission_id !== detail.submission_id || !(age >= 0 && age < 72 * 3600000)
              || current?.customer_action?.state !== "open" || current.routing_state !== "matched"
              || !["verified", "released"].includes(current.intake_review?.state) || !job
              || job.job_id !== row.record_id || job.response_state || job.provider_delivery?.state !== "delivered"
              || !(await pool.query(
                `SELECT 1 FROM directory_inquiry_followup f
                 JOIN directory_action_assignments x ON x.task_key='inquiry:'||f.submission_id
                 JOIN directory_automation_cases v ON v.task_key=x.task_key
                 JOIN directory_notifications n ON n.id=$2
                 WHERE f.submission_id=$1 AND f.state='new' AND f.actor='Vicrez Installer Agent (AI)'
                  AND x.assigned_to IS NULL AND x.actor=f.actor AND x.workflow='waiting'
                  AND x.version::text=v.evidence->>'version' AND f.note=v.next_step AND x.note=v.next_step
                  AND f.public_message=v.evidence->>'public'
                  AND v.owner_name=f.actor AND NOT v.paused AND v.zendesk_ticket_id IS NULL
                  AND v.evidence->>'monitor_handoff'='true' AND v.evidence->>'reason'='reminded'
                  AND n.state='sending' AND n.created_at>NOW()-INTERVAL '2 hours'
                  AND NOT EXISTS(SELECT 1 FROM directory_notifications h WHERE lower(h.recipient)=lower(n.recipient)
                    AND h.state IN ('held','failed','uncertain','not_delivered'))`, [detail.submission_id,row.id])).rowCount) {
              detail = { ineligible: true };
            }
          }
        }
      } catch {
        await pool.query(
          "UPDATE directory_notifications SET state=$2,lease_until=NULL,next_attempt_at=NOW()+INTERVAL '5 minutes',last_error='Reminder eligibility temporarily unavailable',updated_at=NOW() WHERE id=$1 AND state='sending'",
          [row.id, row.attempts < 5 ? "retry" : "failed"],
        );
        continue;
      }
      const outcome = detail.submission_id
        ? (
            await pool.query(
              "SELECT state FROM directory_inquiry_followup WHERE submission_id=$1",
              [detail.submission_id],
            )
          ).rows[0]
        : null;
      if (
        detail.ineligible ||
        !validCustomerEmail(detail.customer_email) ||
        detail.reference !== row.reference ||
        detail.recipient !== row.recipient ||
        !detail.url?.startsWith(
          "https://installers.vicrez.com/shop-response#",
        ) ||
        (outcome && ["booked", "declined"].includes(outcome.state))
      ) {
        await pool.query(
          "UPDATE directory_notifications SET state='expired',lease_until=NULL,last_error='Reminder cancelled: response, eligibility or request outcome changed',updated_at=NOW() WHERE id=$1 AND state='sending'",
          [row.id],
        );
        continue;
      }
      row.reminder_url = detail.url;
      row.customer_email = detail.customer_email;
      row.customer_reply_url = customerReplyHref(
        detail.customer_email,
        row.reference,
      );
    }
    if (row.kind === "pilot") {
      const current = (
        await pool.query(
          `SELECT o.message_hash,o.subject,o.recipient,i.status,i.routing_email,i.email,p.decision FROM directory_pilot_outreach o JOIN installers i ON i.id=o.installer_id JOIN directory_shop_pilot p ON p.installer_id=i.id WHERE o.notification_id=$1`,
          [row.id],
        )
      ).rows[0];
      const recipient =
        current &&
        (current.routing_email || current.email || "").trim().toLowerCase();
      if (
        !current ||
        current.status !== "active" ||
        ["paused", "declined", "active"].includes(current.decision) ||
        recipient !== row.recipient ||
        current.recipient !== row.recipient ||
        current.subject !== PILOT_SUBJECT ||
        current.message_hash !==
          createHash("sha256")
            .update(row.public_message || "")
            .digest("hex")
      ) {
        await pool.query(
          "UPDATE directory_notifications SET state='held',lease_until=NULL,last_error='Pilot invitation no longer matches its reviewed recipient, content or candidate status',updated_at=NOW() WHERE id=$1 AND state='sending'",
          [row.id],
        );
        continue;
      }
    }
    if (row.kind === "owner") {
      const active = (
        await pool.query(
          `SELECT l.id FROM directory_owner_logins l JOIN directory_owner_grants g ON g.id=l.grant_id WHERE l.id=$1 AND l.expires_at>NOW() AND l.consumed_at IS NULL AND g.active AND g.version=l.version`,
          [row.record_id],
        )
      ).rows[0];
      if (!active) {
        await pool.query(
          "UPDATE directory_notifications SET state='expired',lease_until=NULL,last_error='Owner sign-in link expired or access withdrawn',updated_at=NOW() WHERE id=$1 AND state='sending'",
          [row.id],
        );
        continue;
      }
    }
    let state = "uncertain",
      error = "Provider acceptance could not be confirmed",
      providerId = null;
    try {
      const r = await transport("https://api.sendgrid.com/v3/mail/send", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + process.env.SENDGRID_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(notificationMessage(row)),
        signal: AbortSignal.timeout(10000),
      });
      if (r.status === 202) {
        state = "accepted";
        error = "";
        providerId = r.headers.get("x-message-id");
      } else if (r.status === 429) {
        state = row.attempts < 5 ? "retry" : "failed";
        error = "Provider rate limit";
      } else if (r.status >= 500) {
        error = "Provider returned an uncertain server error";
      } else {
        state = "failed";
        error = "Provider rejected request (HTTP " + r.status + ")";
      }
    } catch {
      /* Preserve uncertainty; network failure may follow acceptance. */
    }
    await pool.query(
      `UPDATE directory_notifications SET state=$2,last_error=$3,provider_id=$4,
      accepted_at=CASE WHEN $2='accepted' THEN NOW() ELSE accepted_at END,
      next_attempt_at=NOW()+INTERVAL '5 minutes',lease_until=NULL,updated_at=NOW() WHERE id=$1 AND state='sending'`,
      [row.id, state, error, providerId],
    );
  }
  if (!eventPrefix)
    await pool.query(
      "INSERT INTO directory_operation_runs(name,ok,details) VALUES('notifications',true,$1) ON CONFLICT(name) DO UPDATE SET checked_at=NOW(),ok=true,details=EXCLUDED.details",
      [JSON.stringify({ processed: rows.length })],
    );
  return { enabled: true, processed: rows.length };
}

// SendGrid Email Activity can take over 40 seconds even for a single result.
// Run reconciliation in a separate invocation so it never consumes a send batch's budget.
export async function reconcileNotificationDelivery(
  pool: Pool,
  transport: typeof fetch = fetch,
) {
  if (process.env.DIRECTORY_NOTIFICATIONS_ENABLED !== "1")
    return { enabled: false, checked: 0 };
  if (!process.env.SENDGRID_API_KEY)
    throw new Error("Notification provider is not configured");
  const accepted = (
    await pool.query(
      "SELECT id,provider_id,recipient FROM directory_notifications WHERE state='accepted' AND provider_id IS NOT NULL AND accepted_at>NOW()-INTERVAL '7 days' AND (checked_at IS NULL OR checked_at<NOW()-INTERVAL '15 minutes') ORDER BY checked_at NULLS FIRST LIMIT 1",
    )
  ).rows;
  for (const row of accepted) {
    try {
      if (!/^[A-Za-z0-9_.-]{1,150}$/.test(row.provider_id)) continue;
      const params = new URLSearchParams({
        limit: "10",
        query: `msg_id LIKE '${row.provider_id}%'`,
      });
      const response = await transport(
        "https://api.sendgrid.com/v3/messages?" + params,
        {
          headers: { Authorization: "Bearer " + process.env.SENDGRID_API_KEY },
          signal: AbortSignal.timeout(45000),
        },
      );
      if (!response.ok) throw Error();
      const matches =
        (await response.json()).messages?.filter(
          (m: any) =>
            m.msg_id?.startsWith(row.provider_id) &&
            m.to_email?.toLowerCase() === row.recipient.toLowerCase(),
        ) || [];
      const status =
        matches.find((m: any) => m.status === "delivered")?.status ||
        matches.find((m: any) => m.status === "not_delivered")?.status;
      await pool.query(
        `UPDATE directory_notifications SET state=CASE WHEN $2='delivered' THEN 'delivered' WHEN $2='not_delivered' THEN 'not_delivered' ELSE state END,
        delivered_at=CASE WHEN $2='delivered' THEN NOW() ELSE delivered_at END,last_error=CASE WHEN $2 IN ('delivered','not_delivered') THEN '' ELSE last_error END,checked_at=NOW(),updated_at=NOW() WHERE id=$1`,
        [row.id, status || "unknown"],
      );
    } catch {
      await pool.query(
        "UPDATE directory_notifications SET checked_at=NOW(),last_error='Delivery evidence temporarily unavailable; acceptance preserved' WHERE id=$1",
        [row.id],
      );
    }
  }
  await pool.query(
    "INSERT INTO directory_operation_runs(name,ok,details) VALUES('notification-delivery',true,$1) ON CONFLICT(name) DO UPDATE SET checked_at=NOW(),ok=true,details=EXCLUDED.details",
    [JSON.stringify({ checked: accepted.length })],
  );
  return { enabled: true, checked: accepted.length };
}

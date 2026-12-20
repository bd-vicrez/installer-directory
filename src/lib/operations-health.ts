import type { Pool } from "pg";
import { loadActionQueue } from "./action-queue";
import { rfqFetch } from "./directory-rfq";
export async function operationHealth(db: Pool) {
  const counts = (
    await db.query(`SELECT
 (SELECT COUNT(*)::int FROM applications r
    LEFT JOIN directory_action_assignments x ON x.task_key='application:'||r.id
    LEFT JOIN directory_automation_cases a ON a.task_key=x.task_key
    WHERE r.status IN ('pending','needs_information')
    AND COALESCE(x.due_at,r.submitted_at+INTERVAL '1 day')<NOW()
    AND NOT COALESCE(x.actor='Vicrez Installer Agent (AI)' AND x.assigned_to IS NULL AND NOT a.paused AND a.state<>'staff_attention',false)) AS applications_overdue,
 (SELECT COUNT(*)::int FROM directory_claims r
    LEFT JOIN directory_action_assignments x ON x.task_key='claim:'||r.id
    LEFT JOIN directory_automation_cases a ON a.task_key=x.task_key
    WHERE r.status IN ('pending','needs_information','verified')
    AND COALESCE(x.due_at,r.submitted_at+INTERVAL '1 day')<NOW()
    AND NOT COALESCE(x.actor='Vicrez Installer Agent (AI)' AND x.assigned_to IS NULL AND NOT a.paused,false)) AS claims_overdue,
 (SELECT COUNT(*)::int FROM directory_listing_corrections WHERE status='pending') AS corrections_pending,
 (SELECT COUNT(*)::int FROM directory_automation_cases a JOIN directory_action_assignments x ON x.task_key=a.task_key
    WHERE a.kind IN ('application','claim') AND NOT a.paused AND x.actor='Vicrez Installer Agent (AI)' AND x.assigned_to IS NULL
    AND a.state IN ('needs_information','recovery_requested','retry','awaiting_business_confirmation')
    AND a.next_check_at < NOW()-INTERVAL '2 hours'
    AND ((a.kind='application' AND EXISTS (SELECT 1 FROM applications t WHERE t.id::text=a.record_id AND t.status IN ('pending','needs_information')))
      OR (a.kind='claim' AND EXISTS (SELECT 1 FROM directory_claims t WHERE t.id::text=a.record_id AND t.status IN ('pending','needs_information'))))) AS delayed_checks,
 (SELECT COUNT(*)::int FROM directory_notifications WHERE state IN ('uncertain','failed','held','not_delivered') OR (state IN ('pending','retry') AND created_at<NOW()-INTERVAL '15 minutes') OR (state='accepted' AND accepted_at<NOW()-INTERVAL '1 day')) AS notification_attention,
 (SELECT COUNT(*)::int FROM directory_inquiry_followup WHERE next_followup_at<NOW() AND state NOT IN ('booked','declined')) AS followups_due,
 (SELECT checked_at FROM directory_operation_runs WHERE name='backup' AND ok=true) AS last_backup,
 (SELECT checked_at FROM directory_operation_runs WHERE name='notifications' AND ok=true) AS last_notification_worker,
 (SELECT checked_at FROM directory_operation_runs WHERE name='notification-delivery' AND ok=true) AS last_delivery_worker,
 (SELECT checked_at FROM directory_operation_runs WHERE name='quote-delivery') AS last_quote_delivery,
 (SELECT ok FROM directory_operation_runs WHERE name='quote-delivery') AS quote_delivery_ok,
 (SELECT checked_at FROM directory_operation_runs WHERE name='installer-agent' AND ok=true) AS last_installer_agent,
 (SELECT checked_at FROM directory_operation_runs WHERE name='installer-verification') AS last_installer_verification,
 (SELECT ok FROM directory_operation_runs WHERE name='installer-verification') AS installer_verification_ok,
 (SELECT checked_at FROM directory_operation_runs WHERE name='contact-health') AS last_contact_health,
 (SELECT ok FROM directory_operation_runs WHERE name='contact-health') AS contact_health_ok`)
  ).rows[0];
  let inquiry: any = { available: false };
  try {
    const r = await rfqFetch("/internal/directory-rfq/requests");
    if (r.ok) {
      const d = await r.json();
      inquiry = {
        available: true,
        worker_recent: d.worker_recent,
        routing_attention:
          (d.routing_counts?.needs_review || 0) +
          (d.routing_counts?.failed || 0),
        unanswered_over_48h: d.unanswered_over_48h || 0,
        delivery_attention:
          (d.delivery_counts?.failed || 0) +
          (d.delivery_counts?.cancelled || 0),
      };
    }
  } catch {
    /* Report unavailable. */
  }
  const issues: string[] = [];
  if (process.env.DIRECTORY_VERIFICATION_WATCHDOG_ENABLED === "1") {
    const watcher = (
      await db.query(
        "SELECT checked_at,ok FROM directory_operation_runs WHERE name='verification-watchdog'",
      )
    ).rows[0];
    if (
      !watcher?.ok ||
      Date.now() - new Date(watcher.checked_at).getTime() >= 20 * 60000
    )
      issues.push(
        "Independent verification alert monitor has not checked in successfully within twenty minutes",
      );
  }
  if (
    !counts.last_installer_verification ||
    Date.now() - new Date(counts.last_installer_verification).getTime() >
      2 * 3600000
  )
    issues.push(
      "Hourly shop and ownership verification has not checked in within two hours",
    );
  else if (!counts.installer_verification_ok)
    issues.push(
      "Shop or ownership verification encountered an error; review the VPS report",
    );
  if (
    !counts.last_quote_delivery ||
    Date.now() - new Date(counts.last_quote_delivery).getTime() > 10 * 60000
  )
    issues.push(
      "Quote delivery monitoring has not checked in within ten minutes",
    );
  else if (!counts.quote_delivery_ok)
    issues.push("Quote delivery monitoring needs review");
  if (
    !counts.last_contact_health ||
    Date.now() - new Date(counts.last_contact_health).getTime() >= 30 * 3600000
  )
    issues.push(
      "Daily shop contact health check is missing or older than 30 hours",
    );
  else if (!counts.contact_health_ok)
    issues.push(
      "Shop contact health needs review; see the affected shops in Operations",
    );
  if (
    !counts.last_installer_agent ||
    Date.now() - new Date(counts.last_installer_agent).getTime() >= 30 * 3600000
  )
    issues.push(
      "Installer application and inquiry agent check-in is missing or older than 30 hours",
    );
  for (const [key, label] of [
    ["applications_overdue", "applications past their staff deadline"],
    ["delayed_checks", "automated checks more than two hours late"],
    [
      "corrections_pending",
      "owner corrections to review at https://installers.vicrez.com/admin/claims#correction-review",
    ],
    ["claims_overdue", "ownership requests past their staff deadline"],
    ["notification_attention", "notifications needing review"],
    ["followups_due", "inquiry follow-ups due"],
  ])
    if (counts[key]) issues.push(counts[key] + " " + label);
  if (!inquiry.available) issues.push("Inquiry status could not be checked");
  else {
    if (!inquiry.worker_recent)
      issues.push("Inquiry delivery worker has not checked in recently");
    if (inquiry.routing_attention)
      issues.push(inquiry.routing_attention + " inquiries need routing review");
    if (inquiry.unanswered_over_48h)
      issues.push(
        inquiry.unanswered_over_48h +
          " inquiry notifications have no recorded shop response after 48 elapsed hours; check direct conversations",
      );
    if (inquiry.delivery_attention)
      issues.push(
        inquiry.delivery_attention + " inquiry notifications need review",
      );
  }
  if (
    !counts.last_backup ||
    Date.now() - new Date(counts.last_backup).getTime() > 30 * 3600000
  )
    issues.push("Backup verification is missing or older than 30 hours");
  if (
    !counts.last_notification_worker ||
    Date.now() - new Date(counts.last_notification_worker).getTime() >
      15 * 60000
  )
    issues.push(
      "Notification worker check-in is missing or older than 15 minutes",
    );
  if (
    !counts.last_delivery_worker ||
    Date.now() - new Date(counts.last_delivery_worker).getTime() > 15 * 60000
  )
    issues.push(
      "Notification delivery check-in is missing or older than 15 minutes",
    );
  return { counts, inquiry, issues };
}
// An existing notification is the idempotency record. Running this on the
// staff worker leaves the owner's submission independent of email availability.
export async function queueCorrectionNotices(db: Pool) {
  const recipients = [
    ...new Set(
      (process.env.DIRECTORY_STAFF_ALERT_EMAILS || "")
        .split(",")
        .map((x) => x.trim().toLowerCase())
        .filter((x) => /^[a-z0-9._%+-]+@vicrez\.com$/.test(x)),
    ),
  ];
  if (!recipients.length) return 0;
  const notices = await db.query(
    `INSERT INTO directory_notifications
    (event_key,kind,record_id,recipient,reference,outcome,public_message)
    SELECT 'correction-review:'||c.id::text||':'||r.email,'staff',c.id::text,r.email,c.reference,'staff_alert',
      'A shop owner submitted a listing correction. Compare the current listing and proposed changes at https://installers.vicrez.com/admin/claims#correction-review'
    FROM directory_listing_corrections c CROSS JOIN unnest($1::text[]) r(email)
    WHERE c.status='pending' AND NOT EXISTS (SELECT 1 FROM directory_notifications n WHERE n.event_key='correction-review:'||c.id::text||':'||r.email)
    ORDER BY c.created_at LIMIT 20 ON CONFLICT(event_key) DO NOTHING RETURNING id`,
    [recipients],
  );
  return notices.rows.length;
}
export async function queueStaffDigest(db: Pool) {
  const health = await operationHealth(db),
    day = new Date().toISOString().slice(0, 10);
  const queue = await loadActionQueue(db);
  const overdue = queue.items.filter(
      (i) => i.overdue && !i.automatic_due,
    ).length,
    unassigned = queue.items.filter(
      (i) => (!i.assigned_to && !i.automation_owner) || !i.assignee_active,
    ).length;
  if (overdue)
    health.issues.push(
      overdue +
        " overdue staff tasks at https://installers.vicrez.com/admin/actions",
    );
  if (unassigned)
    health.issues.push(
      unassigned + " action-queue tasks need an active staff assignment",
    );
  health.issues.push(...queue.warnings);
  const recipients = (process.env.DIRECTORY_STAFF_ALERT_EMAILS || "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter((x) => /^[a-z0-9._%+-]+@vicrez\.com$/.test(x));
  if (health.issues.length)
    for (const email of new Set(recipients))
      await db.query(
        `INSERT INTO directory_notifications(event_key,kind,record_id,recipient,reference,outcome,public_message)
 VALUES($1,'staff',$2,$3,$4,'staff_alert',$5) ON CONFLICT(event_key) DO NOTHING`,
        [
          "daily:" + day + ":" + email,
          day,
          email,
          "OPS-" + day,
          health.issues.join("\n"),
        ],
      );
  return {
    actionable: health.issues.length,
    staff_notifications_configured: recipients.length > 0,
  };
}

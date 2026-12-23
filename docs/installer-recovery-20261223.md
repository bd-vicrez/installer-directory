# Delivery handoff and business checks

Deploy the web release before enabling the matching worker. No schema migration is required. Keep the existing VPS services and service account.

- The hourly verification run handles unassigned, unchanged delivery-monitor records with matching system notes and alert history. A recently accepted notification can wait one hour for a receipt. From 48 to 72 hours, one eligible single-shop inquiry may receive a reminder after the provider confirms delivery. Recheck the customer, recipient, conflicts, delivery and staff ownership at dispatch. Never replay the initial request. Partial or old deliveries and possible direct conversations go to staff.
- For a staff-held ownership claim, check the public shop website and an operational business profile against the listing. The listed number must match both. Record authority and outcomes in the claim history. Unanswered, stale or disputed callbacks cannot support a phone-based verification. Confirm access separately. The hourly job records overdue escalations without taking over assignments.
- Daily checks research paused destinations after contact health runs. A candidate must pass delivery checks to appear in the private review list. Confirm participation and receipt of the owner's inbox test before enabling a new route. Never remove a suppression. Review a maximum of four new or stale source records per hourly run and twelve in the daily run. Reuse public checks for six days, or one day after a source error.
- Map repair is a separate one-off operation. Compare the active, unchanged listing with a unique current storefront. Check contact, public street and unit, city, state, ZIP, business type and coordinates. Exclude mobile or private locations, duplicate locations and unresolved changes. Write only missing pairs with evidence, a before-image and an audit row in one transaction. Never publish an address from an applicant submission.

## Verification and recovery

Keep the pre-release hashes, config backup, location manifest and results private. Check the admin inquiry, claims and contacts screens. Confirm the two timers remain active and compare the destination, suppression and grant snapshots. The notifier must retain direct customer replies and B2B assistance.

Disable `monitor_handoff_enabled` and `business_sources_enabled` first if necessary. Hold any pending handoff reminders before rolling back the website. Restore the backed-up worker only if deployed files still match the release hashes. Revert the web commit through the normal checks. Restore individual map fields only when they still match the repair and no newer edit exists. Retain review history and never reverse later staff decisions.

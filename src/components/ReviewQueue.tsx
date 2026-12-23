"use client";
import { lanes, inLane, reviewLane, socialOnly } from "@/lib/application-review-flow";
import BusinessCallback from "./BusinessCallback";
import ReviewHistory from "./ReviewHistory";
import VerificationStatus from "./VerificationStatus";
import { serviceLabels } from "@/lib/service-taxonomy";
import { useEffect, useState } from "react";
export default function ReviewQueue({
  kind,
}: {
  kind: "applications" | "claims";
}) {
  const [rows, setRows] = useState<any[]>([]),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(""),
    [filter, setFilter] = useState("open"),
    [search, setSearch] = useState("");
  const [drafts, setDrafts] = useState<Record<string, any>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [savedMessage, setSavedMessage] = useState("");
  const [savedSlug, setSavedSlug] = useState("");
  const endpoint =
    kind === "applications" ? "/api/applications" : "/api/admin/claims";
  async function load() {
    setLoading(true);
    try {
      const selected = window.location.hash.startsWith("#request-")
        ? decodeURIComponent(window.location.hash.slice(9))
        : "";
      const r = await fetch(
        endpoint + (selected ? "?id=" + encodeURIComponent(selected) : ""),
        { cache: "no-store" },
      );
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "Unable to load review queue.");
      if (selected) setFilter("all");
      setRows(d[kind]);
      setError("");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load().catch((e) =>
      setError(e instanceof Error ? e.message : "Queue unavailable."),
    );
  }, [kind]);
  useEffect(() => {
    if (window.location.hash)
      document
        .getElementById(decodeURIComponent(window.location.hash.slice(1)))
        ?.scrollIntoView({ block: "start" });
  }, [rows]);
  const change = (id: string, key: string, value: any) => {
    setDrafts((d) => ({
      ...d,
      [id]: {
        ...d[id],
        [key]: value,
        ...(["street_address", "city", "state", "zip_code"].includes(key)
          ? { confirm_location: false }
          : {}),
      },
    }));
    setRowErrors((errors) => ({ ...errors, [id]: "" }));
    setSavedMessage("");
  };
  async function save(row: any, action?: string, decision?: string) {
    setError("");
    setRowErrors((errors) => ({ ...errors, [row.id]: "" }));
    setSavedMessage("");
    setSavedSlug("");
    setBusy(row.id);
    try {
      const draft = {
        ...(drafts[row.id] || {}),
        ...(decision ? { status: decision } : {}),
      };
      if (decision) setDrafts((all) => ({ ...all, [row.id]: draft }));
      const addressChanged = [
        "street_address",
        "city",
        "state",
        "zip_code",
      ].some((key) => draft[key] !== undefined && draft[key] !== row[key]);
      if (kind === "applications" && action !== "address" && addressChanged)
        throw new Error(
          "Save the corrected address first, then look it up and confirm the new location.",
        );
      const r = await fetch(
        kind === "applications" ? endpoint + "/" + row.id : endpoint,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            reviewer: row.reviewer,
            note: row.review_note,
            public_message: row.public_message,
            verification_channel: row.verification_channel,
            verification_evidence: row.verification_evidence,
            street_address: row.street_address,
            city: row.city,
            state: row.state,
            zip_code: row.zip_code,
            ...draft,
            id: row.id,
            action,
            status: draft.status || row.status,
          }),
        },
      );
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "Unable to save.");
      if (action === "locate") {
        setRows((rows) =>
          rows.map((r) =>
            r.id === row.id ? { ...r, location_evidence: d.location } : r,
          ),
        );
        setDrafts((drafts) => ({
          ...drafts,
          [row.id]: { ...drafts[row.id], confirm_location: false },
        }));
        setSavedMessage(
          `${row.business_name}: address lookup saved. Check the displayed match and complete the approval confirmations.`,
        );
      } else {
        setDrafts((drafts) => {
          const next = { ...drafts };
          delete next[row.id];
          return next;
        });
        if (action === "address") {
          setRows((rows) =>
            rows.map((r) =>
              r.id === row.id
                ? {
                    ...r,
                    ...Object.fromEntries(
                      ["street_address", "city", "state", "zip_code"].map(
                        (key) => [key, draft[key] ?? row[key]],
                      ),
                    ),
                    location_evidence: null,
                  }
                : r,
            ),
          );
          setSavedMessage(
            `${row.business_name}: corrected address saved. Look up and confirm the new address before approval.`,
          );
        } else {
          const status = draft.status || row.status;
          if (status === "approved")
            setSavedSlug(d.slug || row.listing_slug || "");
          setRows((rows) =>
            rows.map((r) => (r.id === row.id ? { ...r, status } : r)),
          );
          setSavedMessage(
            `${row.business_name}: ${status.replaceAll("_", " ")} saved successfully.${status === "approved" ? " The listing is published; select All requests to see this approved application." : ""}`,
          );
        }
      }
      try {
        await load();
      } catch {
        setError(
          "Your change was saved, but the queue could not refresh. Reload to retrieve the latest list.",
        );
      }
    } catch (e) {
      setRowErrors((errors) => ({
        ...errors,
        [row.id]: e instanceof Error ? e.message : "Unable to save.",
      }));
    } finally {
      setBusy("");
    }
  }
  const publicationCount = kind === "claims" ? rows.filter(r => r.status === "verified").length : 0;
  const visibleRows = rows.filter(r => inLane(r,filter) &&
    [r.business_name,r.city,r.state,r.application_id||"CLM-"+r.id.slice(0,8)].join(" ").toLowerCase().includes(search.trim().toLowerCase()));
  return (
    <div className="max-w-5xl space-y-6 text-gray-100">
      <h1 className="text-2xl font-bold capitalize">{kind} review queue</h1>
      <VerificationStatus kind={kind}/>
      <p>
        Vicrez installer operations · Review held requests and verification evidence. Submission
        does not establish business ownership or certification. Status messages
        are visible through the requester’s private link; email notifications
        are queued when a request is submitted or its public review status
        changes. The audit identifies the administrator or automated reviewer.
      </p>
      {publicationCount > 0 && (
        <p className="text-sm text-slate-200">
          Staff review includes {publicationCount} verified {publicationCount === 1 ? "shop" : "shops"} awaiting a separate decision on listing changes.
        </p>
      )}
      <nav aria-label="Filter reviews" className="flex flex-wrap gap-2">
        {Object.entries(lanes).filter(([k])=>k!=="all" && (kind==="applications"||k!=="expired")).map(([k,title])=>
          <button key={k} type="button" aria-pressed={filter===k} onClick={()=>setFilter(k)}
            className={"px-3 py-2 rounded-lg text-sm font-medium "+(filter===k?"bg-white text-slate-950":"bg-slate-800 text-white border border-slate-500 hover:bg-slate-700")}>
            {title} <span className="ml-1 tabular-nums">{rows.filter(r=>inLane(r,k)).length}</span>
          </button>)}
      </nav>
      <div className="flex flex-wrap items-center gap-3">
      <label>
        Queue{" "}
        <select
          className="input-field ml-2 text-gray-900"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          {Object.entries(lanes).filter(([k])=>kind==="applications"||k!=="expired").map(([k,title])=><option key={k} value={k}>{title}</option>)}
        </select>
      </label>
      <input className="input-field text-gray-900 min-w-0 flex-1" type="search" aria-label="Search requests" placeholder="Shop, city or reference" value={search} onChange={e=>setSearch(e.target.value)}/>
      <span role="status" className="text-sm">{visibleRows.length} shown{rows.length===200?" · first 200 loaded":""}</span>
      </div>
      {savedMessage && (
        <p
          role="status"
          className="sticky top-4 z-10 text-green-900 bg-green-50 border border-green-300 rounded-lg p-3 shadow-sm"
        >
          {savedMessage}
          {savedSlug && (
            <>
              {" "}
              ·{" "}
              <a
                className="font-semibold underline"
                href={"/installer/" + savedSlug}
                target="_blank"
                rel="noopener noreferrer"
              >
                View published listing
              </a>
            </>
          )}
        </p>
      )}
      {error && (
        <p role="alert" className="text-red-700 bg-red-50 p-3">
          {error}
        </p>
      )}
      {loading && <p role="status">Loading review requests…</p>}
      {visibleRows.map((row) => {
        const d = drafts[row.id] || {};
        const field = (key: string, label: string, value = "") => (
          <label className="block text-sm">
            {label}
            <input
              className="input-field w-full mt-1"
              maxLength={
                key === "note" || key === "verification_evidence" ? 1500 : 500
              }
              value={d[key] ?? value}
              onChange={(e) => change(row.id, key, e.target.value)}
            />
          </label>
        );
        const check = (key: string, label: string) => (
          <label className="flex items-start gap-2 text-sm">
            <input
              className="mt-1"
              type="checkbox"
              checked={d[key] === true}
              onChange={(e) => change(row.id, key, e.target.checked)}
            />
            {label}
          </label>
        );
        return (
          <article
            id={"request-" + row.id}
            key={row.id}
            className="bg-white text-gray-900 border rounded-xl p-5 space-y-4 [overflow-wrap:anywhere]"
          >
            <div>
              <span className="inline-block rounded bg-slate-100 px-2 py-1 text-xs font-semibold text-slate-800">{lanes[reviewLane(row)]}</span>
              <h2 className="text-xl font-semibold mt-2">{row.business_name}</h2>
              {kind === "claims" && row.status === "verified" && (
                <p className="text-sm font-semibold">Ownership verified. Review the requested listing changes before publication.</p>
              )}
              {row.delivery_hold && <p className="text-red-800 font-medium">Email delivery hold. Verify an alternate business contact independently. Keep suppressions in place.</p>}
              {row.automation?.callback && <p className="text-blue-900 font-semibold">Callback requested. Use the published business phone from an independent source. Record the source, date and authority verified. Never rely on a number in the request.</p>}
              {kind==="applications" && socialOnly(row.website) && inLane(row,"open") && <div className="mt-3 rounded-lg bg-blue-50 p-3 space-y-2">
                <p className="font-semibold">Independent business review</p>
                <p>Compare the shop’s public business profile, address and recent installations. Call a business number you found independently. Add the contact source, verification date and work reviewed to the internal note.</p>
                <p className="break-all">Submitted profile · {row.website}</p>
                <p className="break-all">Business listing · {row.details?.google_business_url || "Not provided"}</p>
                <p className="break-all">Installation examples · {row.details?.applicant_update?.evidence_url || row.details?.installation_evidence || "Request a link from the shop"}</p>
                {check("confirm_alternate","I independently confirmed this business and its installation work. This review grants no owner or quote access.")}
              </div>}
              {reviewLane(row)==="waiting" && row.automation?.followup?.started && <p className="text-sm">Response window started {new Date(row.automation.followup.started).toLocaleDateString()}. Reminders depend on delivery and reply checks. Staff review stays open until the case is resolved or expires.</p>}
              <p>
                {row.application_id ||
                  "CLM-" + row.id.slice(0, 8).toUpperCase()}{" "}
                · {row.status} · {Math.max(0, Math.floor(Number(row.age_days)))}{" "}
                days old
              </p>
              <p>
                {row.street_address} {row.city} {row.state} {row.zip_code}
              </p>
              <p>
                {row.email} · {row.phone || row.relationship}
              </p>
            </div>
            {kind==="claims" && <BusinessCallback key={row.business_check?.last_id || row.id} row={row} refresh={load}/>}
            {row.automation && <section className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm" aria-label="Automated review"><p className="font-semibold">Agent: {row.automation.state.replaceAll('_',' ')}</p><p>{row.automation.next_step}</p>
              {row.automation.ticket && /^\d+$/.test(String(row.automation.ticket)) && <a className="font-semibold underline" href={"https://vicrezcom.zendesk.com/agent/tickets/"+row.automation.ticket} target="_blank" rel="noopener noreferrer">B2B reply #{row.automation.ticket}</a>}
              {!!row.automation.related?.length && <p>Related applications · {row.automation.related.join(", ")}</p>}
              {!!row.automation.approved_services?.length && <p>Approved services · {serviceLabels(row.automation.approved_services).join(", ")}</p>}
              {!!row.automation.held_services?.length && <p>Awaiting service evidence · {serviceLabels(row.automation.held_services).join(", ")}</p>}
              {row.automation.state==="staff_attention" && !row.automation.paused && <p className="font-semibold">Review the evidence or take ownership to pause automatic checks.</p>}
              {row.automation.paused && row.automation.reason==="ownership_conflict" &&
                <p className="font-semibold">Keep access on hold. Check existing grants and competing claims, then verify authority through an independent business contact.</p>}
              {row.automation.paused && !row.automation.recheck && row.automation.reason==="business_contact_not_corroborated" &&
                <p>Check the shop’s established contact information. The claimant can submit supporting evidence through their private status link.</p>}
              {row.automation.paused && !row.automation.recheck && row.automation.missing?.length>0 &&
                <p>Missing evidence · {row.automation.missing.map((m:string)=>m.replaceAll("_"," ")).join(", ")}</p>}
              {row.automation.recheck && <p>Public evidence rechecked {new Date(row.automation.recheck.checked_at).toLocaleDateString()}. No verification email or access grant was issued by this check.</p>}<p className="mt-1 text-slate-600">Last review: {new Date(row.automation.updated_at).toLocaleString()}{["approved","rejected","verified","resolved","expired"].includes(row.status) ? "" : row.automation.paused?' · Waiting for staff review':kind==='applications' && row.automation.state==='staff_attention' && !row.automation.ticket && (socialOnly(row.website) || row.automation.followup)?' · New evidence triggers another review':' · Next check: '+new Date(row.automation.next_check_at).toLocaleString()}</p></section>}
            {kind === "applications" && (
              <>
                {row.details?.applicant_update && (
                  <section
                    className="border border-blue-200 bg-blue-50 rounded p-3"
                    aria-label="Applicant update"
                  >
                    <h3 className="font-semibold">
                      New information from applicant
                    </h3>
                    <p className="whitespace-pre-wrap">
                      {row.details.applicant_update.note}
                    </p>
                    <p className="text-sm break-all">
                      Supporting page:{" "}
                      {row.details.applicant_update.evidence_url ||
                        "None supplied"}
                    </p>
                    <p className="text-sm">
                      Received{" "}
                      {new Date(
                        row.details.applicant_update.submitted_at,
                      ).toLocaleString()}
                      . Verify these submitted details before deciding.
                    </p>
                  </section>
                )}
              </>
            )}
            {kind === "applications" && (
              <section
                className="rounded-lg border bg-slate-50 p-4 space-y-2"
                aria-label="Application summary"
              >
                <p>
                  <strong>Services:</strong>{" "}
                  {serviceLabels(row.install_capabilities).join(", ") ||
                    "Not supplied"}
                </p>
                <p>
                  <strong>Inquiry permission:</strong>{" "}
                  {row.details?.inquiry_consent === true
                    ? "Applicant opted in; verify contact before enabling"
                    : "Listing only — inquiry delivery stays off"}
                </p>
                {row.details?.mobile_service ? <p>Mobile service · city only. Verify travel area and services. No storefront or map pin will be published.</p> : <p>
                  <strong>Address match:</strong>{" "}
                  {row.location_evidence?.formatted_address ||
                    "Lookup required"}
                  {row.location_evidence && (
                    <>
                      {" "}
                      · {row.location_evidence.precision} ·{" "}
                      <a
                        className="underline"
                        target="_blank"
                        rel="noopener noreferrer"
                        href={
                          "https://www.google.com/maps/search/?api=1&query=" +
                          encodeURIComponent(
                            row.location_evidence.lat +
                              "," +
                              row.location_evidence.lng,
                          )
                        }
                      >
                        Review map
                      </a>
                    </>
                  )}
                </p>}
                <p>
                  <strong>Possible duplicates:</strong>{" "}
                  {row.duplicate_candidates?.length || 0} phone/address matches.
                  Review matches below and use listing search for name
                  variations.
                </p>
                {row.status !== "approved" && (
                  <p>
                    <strong>Still needed:</strong>{" "}
                    {[
                      String(d.note ?? row.review_note ?? "").trim().length <
                        10 && "review note",
                      row.details?.mobile_service && "automated service area verification",
                      !row.details?.mobile_service && !row.location_evidence?.eligible &&
                        "eligible address match",
                      !row.details?.mobile_service && d.confirm_location !== true && "address confirmation",
                      d.confirm_identity !== true &&
                        "business authority confirmation",
                      d.confirm_duplicates !== true && "duplicate review",
                    ]
                      .filter(Boolean)
                      .join(" · ") ||
                      "Required checks are complete. Review the decision and publish when ready."}
                  </p>
                )}
                {row.listing_slug && (
                  <a
                    className="underline font-semibold"
                    href={"/installer/" + row.listing_slug}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    View published listing
                  </a>
                )}
              </section>
            )}
            {row.correction && (
              <p className="whitespace-pre-wrap">
                Requested correction: {row.correction}
              </p>
            )}
            {!!row.details?.projects?.length &&
              check(
                "confirm_projects_reviewed",
                "I reviewed the completed project descriptions, vehicle details, dates and matching photo permissions for publication.",
              )}
            <details>
              <summary className="cursor-pointer font-medium">
                Submitted fields and services
              </summary>
              <dl className="space-y-2 mt-3">
                {Object.entries({
                  ...row.details,
                  services: row.install_capabilities || row.details?.services,
                }).map(([key, value]) => (
                  <div key={key}>
                    <dt className="font-medium">{key.replaceAll("_", " ")}</dt>
                    <dd className="whitespace-pre-wrap break-words">
                      {Array.isArray(value)
                        ? value.some((v) => typeof v === "object")
                          ? JSON.stringify(value, null, 2)
                          : value.join(", ")
                        : value == null
                          ? "Not provided"
                          : String(value)}
                    </dd>
                  </div>
                ))}
              </dl>
              <p>
                Consent: {row.consent_version || "Legacy record; not captured"}{" "}
                {row.consent_at || ""}
              </p>
            </details>
            {row.duplicate_candidates?.length > 0 && (
              <div className="bg-amber-50 p-3">
                <p>Potential existing listings — review before approval:</p>
                {row.duplicate_candidates.map((c: any) => (
                  <a
                    key={c.id}
                    className="block underline"
                    href={"/installer/" + c.slug}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {c.name}
                  </a>
                ))}
                <p>
                  A shared phone or address does not by itself prove
                  duplication.
                </p>
              </div>
            )}
            <p className="text-sm">
              Reviewer: recorded automatically from your signed-in account.
            </p>
            <label className="block text-sm">
              Review note starter (fills an empty note only)
              <select
                className="input-field block w-full mt-1"
                value=""
                disabled={!!String(d.note ?? row.review_note ?? "").trim()}
                onChange={(e) => {
                  if (e.target.value) change(row.id, "note", e.target.value);
                }}
              >
                <option value="">Choose an optional outline</option>
                <option
                  value={
                    "Business authority — source/date: \nAddress and duplicate review: \nDecision and reason: "
                  }
                >
                  Approval review outline
                </option>
                <option
                  value={
                    "Missing information: \nEvidence reviewed: \nNext step: "
                  }
                >
                  Request information outline
                </option>
                <option value={"Evidence reviewed: \nReason for decision: "}>
                  Other decision outline
                </option>
              </select>
            </label>
            <label className="block text-sm">
              Internal review note (at least 10 characters)
              <textarea
                className="input-field w-full mt-1"
                rows={3}
                maxLength={1500}
                value={d.note ?? row.review_note ?? ""}
                onChange={(e) => change(row.id, "note", e.target.value)}
              />
            </label>
            {field(
              "public_message",
              "Message visible to the requester",
              row.public_message,
            )}
            {kind === "applications" ? (
              <>
                {row.details?.mobile_service ? <p>Service area verification runs automatically. Ask for a public service page if more evidence is needed.</p> : <>
                <details>
                  <summary>Correct pending application address</summary>
                  <div className="space-y-3 my-3">
                    {field(
                      "street_address",
                      "Street address",
                      row.street_address,
                    )}
                    {field("city", "City", row.city)}
                    {field("state", "State", row.state)}
                    {field("zip_code", "ZIP", row.zip_code)}
                    <button
                      className="btn-secondary"
                      disabled={!!busy}
                      onClick={() => save(row, "address")}
                    >
                      Save corrected address
                    </button>
                  </div>
                </details>
                <p>
                  Location:{" "}
                  {row.location_evidence
                    ? row.location_evidence.formatted_address +
                      " · " +
                      row.location_evidence.precision +
                      (row.location_evidence.eligible
                        ? " · eligible for review"
                        : " · needs clarification")
                    : "Not confirmed — approval blocked"}
                </p>
                {rowErrors[row.id] && (
                  <p className="text-red-800 bg-red-50 border border-red-200 rounded p-3">
                    {rowErrors[row.id]}
                  </p>
                )}
                <button
                  className="btn-secondary"
                  disabled={!!busy}
                  onClick={() => save(row, "locate")}
                >
                  Look up full business address
                </button>
                {check(
                  "confirm_location",
                  "I checked the matching full street address and map location.",
                )}</>}
                {check(
                  "confirm_identity",
                  "I verified this business and the applicant’s authority through an independent business-controlled channel.",
                )}
                {check(
                  "confirm_duplicates",
                  "I reviewed potential duplicates; this is a distinct listing.",
                )}
                {!socialOnly(row.website) && check(
                  "confirm_inquiry_contact",
                  "I verified the inquiry email. Enable only if the application explicitly opted in.",
                )}
                {check(
                  "confirm_publish",
                  "I reviewed the submitted shop details and permission to publish them with this new listing.",
                )}
              </>
            ) : (
              <>
                <p>
                  <a className="underline" href={"/installer/" + row.slug}>
                    View affected listing
                  </a>{" "}
                  ·{" "}
                  <a className="underline" href="/admin/installers">
                    Review contact/address correction
                  </a>
                </p>
                <label className="block">
                  Verification channel
                  <select
                    className="input-field w-full"
                    value={d.verification_channel ?? row.verification_channel}
                    onChange={(e) =>
                      change(row.id, "verification_channel", e.target.value)
                    }
                  >
                    <option value="">Choose evidence source</option>
                    {row.owner_grant_id && (
                      <option value="owner-portal">
                        Authenticated owner portal (active reviewed access)
                      </option>
                    )}
                    <option value="business-domain-email">
                      Business domain email challenge, manually verified
                    </option>
                      {row.verification_channel === 'verified-business-email' && <option value="verified-business-email">Completed business email verification (active owner access)</option>}
                    <option value="existing-business-phone" disabled={!row.business_check?.confirmed}>
                      Independently sourced business phone callback
                    </option>
                    <option value="business-document-review">
                      Business document review
                    </option>
                  </select>
                </label>
                {field(
                  "verification_evidence",
                  "Verification evidence, source and date",
                  row.verification_evidence,
                )}
                {check(
                  "confirm_identity",
                  "I verified control through this channel; knowing the public contact information alone was not accepted.",
                )}
                {check(
                  "publish_details",
                  "Publish the submitted service details and replace declared service categories when present.",
                )}
                {check(
                  "confirm_publish",
                  "I reviewed the exact details and the shop’s permission to publish them.",
                )}
              </>
            )}
            <label className="block">
              Review decision
              <select
                className="input-field w-full mt-1"
                value={d.status || row.status}
                onChange={(e) => change(row.id, "status", e.target.value)}
              >
                {(kind === "applications"
                  ? row.status==="expired" ? ["expired","pending"] : ["pending", "needs_information", "approved", "rejected"]
                  : [
                      "pending",
                      "needs_information",
                      "verified",
                      "resolved",
                      "rejected",
                    ]
                ).map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
            <p className="text-sm">
              Saved status: <strong>{row.status.replaceAll("_", " ")}</strong>.
              {d.status && d.status !== row.status
                ? ` Unsaved decision: ${d.status.replaceAll("_", " ")}. Click Save review to apply it.`
                : " Changes are saved only when you click Save review."}
            </p>
            {kind === "applications" &&
              (d.status || row.status) === "approved" &&
              row.status !== "approved" && (
                <div className="text-sm bg-blue-50 border border-blue-200 rounded p-3">
                  <p className="font-semibold">Before approval:</p>
                  <ul className="list-disc pl-5">
                    {String(d.note ?? row.review_note ?? "").trim().length <
                      10 && (
                      <li>
                        Add an internal review note of at least 10 characters.
                      </li>
                    )}
                    {!row.location_evidence?.eligible && (
                      <li>
                        Look up the full business address and obtain a matching
                        location.
                      </li>
                    )}
                    {d.confirm_location !== true && (
                      <li>
                        Check the address confirmation box after reviewing the
                        match.
                      </li>
                    )}
                    {d.confirm_identity !== true && (
                      <li>Confirm the business and applicant’s authority.</li>
                    )}
                    {d.confirm_duplicates !== true && (
                      <li>Confirm the duplicate review.</li>
                    )}
                  </ul>
                  {row.details?.inquiry_consent !== true && (
                    <p>
                      This applicant did not opt in to installation inquiries.
                      You can approve the listing; inquiry delivery will stay
                      off.
                    </p>
                  )}
                </div>
              )}
            {rowErrors[row.id] && (
              <p
                role="alert"
                className="text-red-800 bg-red-50 border border-red-200 rounded p-3"
              >
                Not saved: {rowErrors[row.id]}
              </p>
            )}
            <div className="flex flex-wrap gap-3">
              {kind === "applications" &&
                ["pending", "needs_information"].includes(row.status) && (
                  <button
                    className="btn-primary"
                    disabled={!!busy}
                    onClick={() => save(row, undefined, "approved")}
                  >
                    {busy === row.id ? "Saving…" : "Approve and publish"}
                  </button>
                )}
              <button
                className="btn-secondary"
                disabled={!!busy}
                onClick={() => save(row)}
              >
                {busy === row.id ? "Saving…" : "Save review decision"}
              </button>
            </div>
            {row.details?.photo_ids?.length > 0 && (
              <section className="border rounded p-3">
                <h3 className="font-semibold">
                  Proposed project photos — private until publication
                </h3>
                <div className="grid sm:grid-cols-2 gap-3">
                  {(row.proposed_photos || []).map((photo: any) => (
                    <figure key={photo.id}>
                      <img
                        src={"/api/shop-photos/" + photo.id}
                        alt={photo.caption}
                        className="w-full h-56 object-contain"
                        loading="lazy"
                      />
                      <figcaption className="text-sm">
                        {photo.caption}
                      </figcaption>
                    </figure>
                  ))}
                </div>
              </section>
            )}
            <ReviewHistory
              kind={kind === "applications" ? "application" : "claim"}
              id={row.id}
            />
          </article>
        );
      })}
      {!loading && !error && !visibleRows.length && (
        <p>
          {search || filter!=="open" ? "No requests match these filters." : "No open requests in the queue."}
        </p>
      )}
    </div>
  );
}

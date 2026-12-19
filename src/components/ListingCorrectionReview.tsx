"use client";

import { useEffect, useState } from "react";

const endpoint = "/api/admin/listing-corrections";
const fields = [
  ["street_address", "Street and unit"],
  ["city", "City"],
  ["state", "State"],
  ["zip_code", "ZIP code"],
  ["phone", "Public phone"],
  ["website", "Website"],
] as const;
type Candidate = {
  formatted_address: string;
  precision: string;
  lat: number;
  lng: number;
  eligible: boolean;
  checked_at: string;
};
type Correction = {
  id: string;
  reference: string;
  business_name: string;
  slug: string;
  created_at: string;
  before_data: Record<string, string>;
  changes: Record<string, string>;
  note: string;
  stale: boolean;
  candidate: Candidate | null;
};
type Decision = "approved" | "needs_information" | "rejected";
const labels = {
  approved: "Approve and publish",
  needs_information: "Request more information",
  rejected: "Decline correction",
};

function freshPin(stamp: string) {
  const age = Date.now() - Date.parse(stamp);
  return age >= -60_000 && age <= 86_400_000;
}

function RequestReview({
  row,
  save,
}: {
  row: Correction;
  save: (body: Record<string, unknown>) => Promise<void>;
}) {
  const [decision, setDecision] = useState<Decision | "">("");
  const [evidence, setEvidence] = useState("");
  const [message, setMessage] = useState("");
  const [openedPin, setOpenedPin] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const moving = !!row.changes.street_address;
  const pin = row.candidate;
  const validPin =
    pin?.eligible === true &&
    freshPin(pin.checked_at) &&
    Number.isFinite(pin.lat) &&
    Math.abs(pin.lat) <= 90 &&
    Number.isFinite(pin.lng) &&
    Math.abs(pin.lng) <= 180;
  const canApprove = row.stale === false && (!moving || validPin);
  const checked = moving ? pin?.checked_at : row.id;
  const inspected = !moving || (validPin && openedPin === checked);
  const confirmed = canApprove && inspected && confirmation === checked;
  const action = decision === "approved" && !canApprove ? "" : decision;
  async function submit(locate = false) {
    setError("");
    if (!locate) {
      if (!action || (action === "approved" && !confirmed)) return;
      if (
        action === "approved" &&
        moving &&
        (!pin || !freshPin(pin.checked_at))
      )
        return setError("Look up the address again. This pin has expired.");
      if (evidence.trim().length < 10)
        return setError("Enter at least 10 characters of private evidence.");
      if (action !== "approved" && message.trim().length < 10)
        return setError("Enter at least 10 characters for the owner.");
    }
    setConfirmation("");
    if (locate) setOpenedPin("");
    try {
      await save(
        locate
          ? { id: row.id, action: "locate" }
          : {
              id: row.id,
              action,
              evidence: evidence.trim(),
              ...(action === "approved"
                ? {
                    confirm: true,
                    candidate_checked_at: moving ? checked : undefined,
                  }
                : { public_message: message.trim() }),
            },
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the review.");
    }
  }
  return (
    <details className="border rounded-lg p-4 break-words">
      <summary className="cursor-pointer font-semibold">
        {row.business_name} · {row.reference} ·{" "}
        {new Date(row.created_at).toLocaleDateString()}
        {row.stale && " · New review needed"}
      </summary>
      <div className="mt-4 space-y-4 text-sm">
        <a
          href={"/installer/" + encodeURIComponent(row.slug)}
          target="_blank"
          rel="noopener noreferrer"
          className="underline"
        >
          View current public listing in a new tab
        </a>
        <table className="w-full table-fixed text-left">
          <thead>
            <tr>
              <th scope="col" className="w-1/4">
                Field
              </th>
              <th scope="col">At submission</th>
              <th scope="col">Requested</th>
            </tr>
          </thead>
          <tbody>
            {fields.map(([key, label]) =>
              row.changes[key] !== undefined ? (
                <tr className="border-t align-top" key={key}>
                  <th scope="row" className="py-2 pr-2 font-medium">
                    {label}
                  </th>
                  <td className="py-2 pr-2">
                    {row.before_data[key] || "Missing"}
                  </td>
                  <td className="py-2 font-semibold">{row.changes[key]}</td>
                </tr>
              ) : null,
            )}
          </tbody>
        </table>
        <div>
          <h3 className="font-semibold">Owner’s note</h3>
          <p className="whitespace-pre-wrap">{row.note}</p>
        </div>
        {row.stale ? (
          <p className="bg-amber-50 text-amber-900 p-3 rounded">
            The listing or owner access changed after submission. Ask the owner
            to confirm access and resubmit, or decline the request.
          </p>
        ) : (
          moving && (
            <div className="rounded-lg bg-slate-50 p-3 space-y-2">
              <h3 className="font-semibold">New location</h3>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void submit(true)}
              >
                {pin ? "Look up address again" : "Look up new address"}
              </button>
              {pin && (
                <>
                  <p>{pin.formatted_address}</p>
                  <p>
                    {pin.precision} · {pin.lat}, {pin.lng} ·{" "}
                    {new Date(pin.checked_at).toLocaleString()}
                  </p>
                  {validPin ? (
                    <a
                      className="inline-block underline"
                      href={`https://www.google.com/maps/search/?api=1&query=${pin.lat},${pin.lng}`}
                      onClick={() => setOpenedPin(pin.checked_at)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Inspect this pin in Google Maps before approving
                    </a>
                  ) : !freshPin(pin.checked_at) ? (
                    <p className="text-amber-900">
                      Look up the address again. Pin checks expire after 24
                      hours.
                    </p>
                  ) : (
                    <p className="text-amber-900">
                      This match cannot be approved. Check the address or ask
                      for more information.
                    </p>
                  )}
                </>
              )}
            </div>
          )
        )}
        <label className="block">
          Private evidence for staff (10–1,500 characters)
          <textarea
            className="input-field block w-full mt-1"
            placeholder="Record independent sources and the details you verified."
            maxLength={1500}
            value={evidence}
            onChange={(e) => setEvidence(e.target.value)}
          />
        </label>
        <label className="block">
          Decision
          <select
            className="input-field block w-full mt-1"
            value={action}
            onChange={(e) => {
              setDecision(e.target.value as Decision | "");
              setConfirmation("");
              setError("");
            }}
          >
            <option value="">Select a decision</option>
            <option value="approved" disabled={!canApprove}>
              {labels.approved}
            </option>
            <option value="needs_information">
              {labels.needs_information}
            </option>
            <option value="rejected">{labels.rejected}</option>
          </select>
        </label>
        {action === "approved" ? (
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-1"
              disabled={!inspected}
              checked={confirmed}
              onChange={(e) =>
                setConfirmation(e.target.checked ? checked || "" : "")
              }
            />
            I independently verified the requested changes against public
            business sources, including the unit, phone and website where
            applicable.
            {moving &&
              " I opened the map and confirmed the pin matches this shop."}
          </label>
        ) : (
          action && (
            <label className="block">
              Message visible to the owner in their portal (10–500 characters)
              <textarea
                className="input-field block w-full mt-1"
                maxLength={500}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
              />
            </label>
          )
        )}
        {error && (
          <p role="alert" className="text-red-800">
            {error}
          </p>
        )}
        {action && (
          <button
            type="button"
            className="btn-primary disabled:opacity-50"
            disabled={action === "approved" && !confirmed}
            onClick={() => void submit()}
          >
            {labels[action]}
          </button>
        )}
      </div>
    </details>
  );
}

export default function ListingCorrectionReview() {
  const [records, setRecords] = useState<Correction[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function load(signal?: AbortSignal) {
    setBusy(true);
    try {
      const response = await fetch(endpoint, { cache: "no-store", signal });
      const result = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(result?.records))
        throw new Error(result?.error || "Could not load listing corrections.");
      if (!signal?.aborted) {
        setRecords(result.records);
        setError("");
      }
    } catch (e) {
      if (!signal?.aborted)
        setError(
          e instanceof Error
            ? e.message
            : "Could not load listing corrections.",
        );
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, []);
  async function save(body: Record<string, unknown>) {
    setBusy(true);
    setNotice("");
    try {
      const response = await fetch(endpoint, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || result?.success !== true)
        throw new Error(result?.error || "Unable to confirm the update.");
      setNotice(
        body.action === "locate" ? "Address lookup saved." : "Review saved.",
      );
    } catch (e) {
      setNotice("Update unconfirmed. Check the latest queue before retrying.");
      throw e;
    } finally {
      await load();
    }
  }
  return (
    <section
      aria-labelledby="correction-review"
      className="max-w-5xl mb-6 bg-white text-gray-900 border rounded-xl p-5 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="correction-review" className="text-xl font-semibold">
          Owner listing corrections
        </h2>
        <button
          type="button"
          className="btn-secondary"
          disabled={busy}
          onClick={() => {
            setNotice("");
            void load();
          }}
        >
          Refresh corrections
        </button>
      </div>
      <p role="status" className="text-sm">
        {notice}{" "}
        {busy
          ? "Updating corrections…"
          : !error &&
            (records.length
              ? `${records.length} pending review`
              : "No pending corrections.")}
      </p>
      {error && (
        <p role="alert" className="text-red-800">
          {error} Refresh before reviewing.
        </p>
      )}
      <fieldset
        disabled={busy || !!error}
        className="min-w-0 space-y-3 disabled:opacity-70"
      >
        <legend className="sr-only">Pending corrections</legend>
        {records.map((row) => (
          <RequestReview row={row} key={row.id} save={save} />
        ))}
      </fieldset>
    </section>
  );
}

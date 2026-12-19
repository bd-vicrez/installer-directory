"use client";

import { useRef, useState } from "react";
import { QUOTE_SUPPORT_EMAIL } from "@/lib/quote-contact";

const fields = [
  ["street_address", "Street address, including suite or unit", 200],
  ["city", "City", 100],
  ["state", "State (two letters)", 2],
  ["zip_code", "ZIP code", 10],
  ["phone", "Public phone", 30],
  ["website", "Business website", 500],
] as const;
type Field = (typeof fields)[number][0];
type Changes = Partial<Record<Field, string>>;
const address = ["street_address", "city", "state", "zip_code"] as const;
const statuses = {
  pending: "Awaiting review",
  needs_information: "More information needed",
  approved: "Approved",
  rejected: "Declined",
};
type Correction = {
  id: string;
  reference: string;
  status: keyof typeof statuses;
  changes: Changes;
  created_at: string;
  public_message?: string | null;
};

function RequestDetails({ request }: { request: Correction }) {
  return (
    <article className="border rounded-lg p-3 space-y-2 break-words">
      <h3 className="font-semibold">
        {request.reference} · {statuses[request.status]} ·{" "}
        <time dateTime={request.created_at}>
          {new Date(request.created_at).toLocaleDateString()}
        </time>
      </h3>
      <dl className="text-sm">
        {fields.map(([key, label]) =>
          request.changes[key] ? (
            <div key={key}>
              <dt className="inline font-medium">{label}: </dt>
              <dd className="inline">{request.changes[key]}</dd>
            </div>
          ) : null,
        )}
      </dl>
      {request.public_message && (
        <p>Reviewer update: {request.public_message}</p>
      )}
    </article>
  );
}

export default function OwnerListingCorrection({
  snapshot,
  hash,
  corrections = [],
  onSaved,
}: {
  snapshot: Partial<Record<Field, string | null>>;
  hash: string;
  corrections?: Correction[];
  onSaved: () => Promise<void>;
}) {
  const pending = corrections.find((r) => r.status === "pending");
  const latest = pending || corrections[0];
  const revision = latest?.status === "needs_information" ? latest : undefined;
  const [edits, setEdits] = useState<Changes>({});
  const [note, setNote] = useState("");
  const [confirmedHash, setConfirmedHash] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const attempt = useRef({ payload: "", id: "" });
  const current = (key: Field) => (snapshot[key] ?? "").trim();
  const value = (key: Field) =>
    edits[key] ?? revision?.changes[key] ?? current(key);
  const changes: Changes = {};
  const moved = address.some((key) => value(key).trim() !== current(key));
  if (moved) {
    for (const key of address) changes[key] = value(key).trim();
    changes.state = value("state").trim().toUpperCase();
  }
  for (const key of ["phone", "website"] as const) {
    if (value(key).trim() !== current(key)) changes[key] = value(key).trim();
  }

  async function submit() {
    if (pending || busy) return;
    setError("");
    if (!Object.keys(changes).length)
      return setError("Change at least one public listing detail.");
    if (moved && address.some((key) => !changes[key]))
      return setError(
        "Enter the complete address, including city, state and ZIP code.",
      );
    if (changes.phone === "" || changes.website === "")
      return setError(
        "Contact B2B support to remove a phone number or website.",
      );
    if (!hash || confirmedHash !== hash || note.trim().length < 10)
      return setError(
        "Write at least 10 characters and confirm the updated details.",
      );
    setBusy(true);
    try {
      const body = {
        snapshot_hash: hash,
        changes,
        note: note.trim(),
        confirm: true,
      };
      const payload = JSON.stringify(body);
      if (attempt.current.payload !== payload)
        attempt.current = { payload, id: crypto.randomUUID() };
      const response = await fetch("/api/owner/listing-corrections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request_id: attempt.current.id, ...body }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.reference) {
        setError(
          result?.error ||
            "Could not confirm the request. Check your history before retrying.",
        );
        return;
      }
      attempt.current = { payload: "", id: "" };
      setSaved(result.reference);
      setEdits({});
      setConfirmedHash("");
      setNote("");
      try {
        await onSaved();
      } catch {
        setError(
          "Your request was saved. Refresh this page to see the latest status.",
        );
      }
    } catch {
      setError(
        "Could not confirm the request. Check your connection and retry.",
      );
    } finally {
      setBusy(false);
    }
  }

  const awaitingRefresh =
    saved && !corrections.some((r) => r.reference === saved);
  return (
    <section
      id="listing-corrections"
      tabIndex={-1}
      className="border rounded-xl p-5 space-y-4 scroll-mt-24"
    >
      <h2 className="text-xl font-semibold">Correct your public listing</h2>
      <p>
        Update your shop address, phone or website. Vicrez reviews changes
        before publishing them. Check this page for decisions or requests for
        more information. Your sign-in and quote inbox stay the same.
      </p>
      {saved && (awaitingRefresh || pending?.reference === saved) && (
        <p
          role="status"
          className="bg-green-50 text-green-900 border rounded p-3"
        >
          {saved} saved for review. Your public listing is unchanged.
        </p>
      )}
      {latest && <RequestDetails request={latest} />}
      {corrections.length > 1 && (
        <details className="space-y-2">
          <summary className="cursor-pointer underline">
            Earlier corrections
          </summary>
          {corrections
            .filter((r) => r.id !== latest?.id)
            .map((r) => (
              <RequestDetails key={r.id} request={r} />
            ))}
        </details>
      )}
      {pending ? (
        <p>
          Wait for the review before submitting another correction. For help,
          include the reference above.
        </p>
      ) : (
        !awaitingRefresh && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <fieldset disabled={busy} className="min-w-0 space-y-4">
              {revision && (
                <p className="bg-blue-50 border rounded p-3">
                  We filled in your previous changes. Check them and respond to
                  the reviewer in the note below to replace your request.
                </p>
              )}
              <div className="grid sm:grid-cols-2 gap-3">
                {fields.map(([key, label, max]) => (
                  <label key={key} className="block text-sm min-w-0">
                    {label}
                    <input
                      name={key}
                      type={key === "phone" ? "tel" : "text"}
                      inputMode={key === "website" ? "url" : undefined}
                      autoComplete="off"
                      className="input-field w-full mt-1"
                      value={value(key)}
                      maxLength={max}
                      required={moved && key !== "phone" && key !== "website"}
                      onChange={(e) => {
                        const text = e.target.value;
                        setEdits((old) => ({
                          ...old,
                          [key]: key === "state" ? text.toUpperCase() : text,
                        }));
                        setConfirmedHash("");
                      }}
                    />
                  </label>
                ))}
              </div>
              <label className="block text-sm">
                Note for the reviewer (10–1,000 characters)
                <textarea
                  className="input-field w-full mt-1"
                  placeholder="Describe what changed and where we can verify it. Leave out sensitive information."
                  required
                  minLength={10}
                  maxLength={1000}
                  rows={3}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
              <label className="flex gap-2 items-start">
                <input
                  type="checkbox"
                  className="mt-1"
                  required
                  checked={confirmedHash === hash}
                  onChange={(e) =>
                    setConfirmedHash(e.target.checked ? hash : "")
                  }
                />
                I am authorized to manage this shop. These details are accurate
                and may be published after review.
              </label>
              <button type="submit" className="btn-primary" disabled={busy}>
                {busy
                  ? "Saving…"
                  : revision
                    ? "Submit revised correction"
                    : "Submit correction for review"}
              </button>
            </fieldset>
          </form>
        )
      )}
      {error && (
        <p role="alert" className="text-red-800">
          {error}
        </p>
      )}
      <p className="text-sm">
        For help, removals, ownership or email changes, contact B2B support at{" "}
        <a
          className="underline break-all"
          href={"mailto:" + QUOTE_SUPPORT_EMAIL}
        >
          {QUOTE_SUPPORT_EMAIL}
        </a>
        .
      </p>
    </section>
  );
}

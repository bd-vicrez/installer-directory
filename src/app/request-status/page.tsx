"use client";
import { useEffect, useState } from "react";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import OnboardingUpdateForm from "@/components/OnboardingUpdateForm";
import ClaimRecovery from "@/components/ClaimRecovery";
import { QUOTE_SUPPORT_EMAIL } from "@/lib/quote-contact";
export default function StatusPage() {
  const [result, setResult] = useState<any>(null),
    [error, setError] = useState("");
  async function refresh() {
    setError("");
    try {
      const token = window.location.hash.slice(1);
      const r = await fetch("/api/onboarding-status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error);
      setResult(d);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Please retry.");
    }
  }
  useEffect(() => {
    refresh();
  }, []);
  return (
    <>
      <Header />
      <main className="max-w-2xl mx-auto px-4 py-12 w-full space-y-5">
        <h1 className="text-3xl font-bold">Your request status</h1>
        {result ? (
          <div role="status" className="space-y-3">
            <p className="font-semibold">{result.reference}</p>
            {!result.recovery?.awaiting_confirmation && (
              <p className="text-xl capitalize">
                {result.status.replaceAll("_", " ")}
              </p>
            )}
            <p>
              {result.public_message ||
                "Your request is with the Vicrez installer review team. No completion date has been confirmed."}
            </p>
            {!!result.steps?.length && <section className="p-4 rounded-lg bg-blue-50 text-slate-900">
              <h2 className="font-semibold">Next steps</h2>
              <ul className="list-disc pl-5 mt-2 space-y-1">{result.steps.map((s:string)=><li key={s}>{s}</li>)}</ul>
            </section>}
            {result.response_start && <p>Respond within 14 days of {new Date(result.response_start).toLocaleDateString()} to keep your request active. You can reopen an expired application here with new information.</p>}
            <p className="text-sm">
              Submitted {new Date(result.submitted_at).toLocaleDateString()}
            </p>
          </div>
        ) : (
          !error && <p>Checking status…</p>
        )}
        {error && <p role="alert">{error}</p>}
        <button className="btn-secondary" onClick={refresh}>
          Refresh status
        </button>
        {result?.recovery && (
          <ClaimRecovery recovery={result.recovery} reference={result.reference} onSaved={refresh} />
        )}
        {result?.last_update && (
          <p className="text-sm">
            Information last supplied{" "}
            {new Date(result.last_update).toLocaleString()}.
          </p>
        )}
        {result?.can_update && (
          <OnboardingUpdateForm
            key={result.revision}
            request={result}
            onSaved={refresh}
          />
        )}
        <p>
          <a className="underline" href={"mailto:" + QUOTE_SUPPORT_EMAIL + (result?.reference ? "?subject=" + encodeURIComponent("Installer request " + result.reference) : "")}>
            Contact Vicrez B2B support
          </a>{" "}
          for help with identity changes or a completed request. Keep this
          status link private.
        </p>
      </main>
      <Footer />
    </>
  );
}

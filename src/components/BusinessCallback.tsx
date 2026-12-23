"use client";
import { useState } from "react";

export default function BusinessCallback({ row, refresh }: { row: any; refresh: () => Promise<void> }) {
  const [busy,setBusy]=useState(false), [error,setError]=useState(""), [outcome,setOutcome]=useState("");
  const proof=row.business_check;
  if (!proof || !["pending","needs_information"].includes(row.status)) return null;
  async function record(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fields=new FormData(e.currentTarget);
    setBusy(true);
    setError("");
    try {
      const r=await fetch("/api/admin/claims",{method:"PATCH",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({id:row.id, action:"callback",status:row.status,version:proof.version,
          last_id:proof.last_id, outcome,note:fields.get("note"),authority:fields.has("authority")})});
      const body=await r.json();
      if(!r.ok) throw Error(body.error || "Callback could not be saved.");
      await refresh();
    } catch(err) {setError(err instanceof Error ? err.message : "Reload to check the latest callback.");}
    finally {setBusy(false);}
  }
  return <section className="rounded-lg border border-slate-300 bg-white p-4 text-sm space-y-2 break-words" aria-label="Business callback">
    <h3 className="font-semibold">Business callback {proof.overdue && <span className="text-amber-800"> · Escalated for review</span>}</h3>
    <p>Checked {new Date(proof.checked).toLocaleDateString()} · Business listing {proof.place_match?"matched":"unconfirmed"} · Website {proof.site_match?proof.site:"unconfirmed"}</p>
    {proof.last && <p className="font-medium">Last call · {proof.last.replaceAll("_"," ")}{proof.confirmed?" · Review authority separately":""}</p>}
    {proof.conflict && <p className="text-red-800">Keep access on hold. Resolve competing claims or eligibility concerns first.</p>}
    {proof.ready ? <>
      <p>Call <strong>{proof.phone.replace(/^(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3")}</strong>. Both sources show this business number. Ask the business to confirm the requester’s name, email and authority to manage this location.</p>
      <details><summary className="font-semibold cursor-pointer underline">Record a call</summary>
        <form onSubmit={record} className="mt-3 grid gap-3">
          <label>Outcome<select className="input-field w-full" required value={outcome} onChange={e=>setOutcome(e.target.value)}>
            <option value="">Choose an outcome</option>
            <option value="no_answer">No answer</option><option value="wrong_number">Wrong number</option>
            <option value="denied">Authority denied</option><option disabled={proof.conflict} value="confirmed">Authority confirmed</option>
          </select></label>
          <label>Private call notes<textarea className="input-field w-full" required minLength={20} maxLength={1500} name="note" placeholder="Who answered, their role and what they confirmed. Omit passwords and verification codes."/></label>
          {outcome==="confirmed" && <label><input type="checkbox" name="authority" required/> I reached the business at the number above and confirmed the requester’s authority.</label>}
          <button disabled={busy} className="btn-primary" type="submit">{busy?"Saving…":"Save call only"}</button>
          <p>Saving a call leaves access and the ownership decision unchanged.</p>
          {error && <p role="alert" className="text-red-700">{error}</p>}
        </form>
      </details>
    </>:<p>The listed phone could not be corroborated. Keep access on hold and verify through another independent source.</p>}
  </section>;
}

"use client";
import { useState,useEffect } from "react";

type Shop = {slug:string; business_name:string; health:string; cause:string;
  proof?:{ checked:string; ready:boolean; site:string; candidate?:string; phone?:string; mail?:string }};
export default function PausedContacts() {
  const [shops,setShops]=useState<Shop[]>([]), [error,setError]=useState(false), [loaded,setLoaded]=useState(false);
  useEffect(()=>{
    void fetch("/api/admin/installer-contact?recovery=1",{cache:"no-store"})
      .then(async r=>{if(!r.ok)throw Error();setShops((await r.json()).shops);setLoaded(true);})
      .catch(()=>setError(true));
  },[]);
  if(error)return <p role="alert">Paused contact research is unavailable. Reload to retry.</p>;
  if(!loaded)return <p>Checking paused contacts…</p>;
  return <details className="rounded-lg border bg-white p-4">
    <summary className="font-semibold cursor-pointer">Paused shop contacts · {shops.length}</summary>
    <p className="my-3 text-sm text-slate-700">An address found on a shop website is a lead for review. Keep routing paused until a verified owner confirms participation, services and receipt of the inbox test. Existing email suppressions stay in effect.</p>
    <ul className="divide-y max-h-[32rem] overflow-y-auto">
      {shops.map(s=><li key={s.slug} className="py-3 space-y-1 break-words text-sm">
        <a className="font-semibold underline" href={"/admin/contacts?shop="+encodeURIComponent(s.slug)+"#contact-lookup"}>{s.business_name}</a>
        <p>{s.health==="clear"?"Domain checks now pass · Still paused":s.cause.replaceAll("_"," ")}</p>
        {s.proof?<><p>{s.proof.ready?"Business phone matched · "+s.proof.phone+" · "+s.proof.site:"Business contact unconfirmed"} · {new Date(s.proof.checked).toLocaleDateString()}</p>
        {s.proof.candidate?<p className="font-medium">For owner confirmation · {s.proof.candidate}</p>:
         <p>{s.proof.mail?"Candidate withheld after delivery checks":"No replacement inbox verified"}</p>}</>:<p>Awaiting fresh research</p>}
      </li>)}
    </ul>
  </details>;
}

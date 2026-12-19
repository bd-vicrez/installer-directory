"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PublicInstaller } from "@/lib/public-installers";
import { Availability, parseAvailability } from "@/lib/quote-options";

// A page of results is checked together. Never share decisions across tabs or
// use these display hints as authorization to submit or send an inquiry.
export function useQuoteOptions(
  rows: PublicInstaller[],
  compare: PublicInstaller[],
) {
  const [states, setStates] = useState<Record<string, Availability>>({});
  const checked = useRef(new Map<string, number>());
  const [retry, setRetry] = useState(0);
  const ids = JSON.stringify(
    Array.from(
      new Set(
        [...rows, ...compare]
          .filter((s) => s.quote_available)
          .map((s) => String(s.id)),
      ),
    ),
  );
  const update = useCallback((id: string, state: Availability) => {
    checked.current.set(id, Date.now());
    setStates((old) => ({ ...old, [id]: state }));
  }, []);
  const refresh = useCallback(() => {
    for (const id of Object.keys(states))
      if (states[id] === "unknown") checked.current.delete(id);
    setRetry((v) => v + 1);
  }, [states]);
  useEffect(() => {
    const resume = () => {
      if (
        document.visibilityState === "visible" &&
        !document.querySelector(
          '[role="dialog"],dialog[open],.quote-launcher[open]',
        )
      )
        setRetry((v) => v + 1);
    };
    document.addEventListener("visibilitychange", resume);
    return () => document.removeEventListener("visibilitychange", resume);
  }, []);
  useEffect(() => {
    const active: string[] = JSON.parse(ids);
    const all = active.filter(
      (id) => Date.now() - (checked.current.get(id) || 0) > 55000,
    );
    const current = new Set(active);
    for (const key of checked.current.keys())
      if (!current.has(key)) checked.current.delete(key);
    const stale = new Set(all);
    setStates((old) =>
      Object.fromEntries(
        Object.entries(old).filter(([id]) => current.has(id) && !stale.has(id)),
      ),
    );
    const abort = new AbortController();
    const versions = new Map(checked.current);
    for (let i = 0; i < all.length; i += 24) {
      const batch = all.slice(i, i + 24);
      const params = new URLSearchParams();
      batch.forEach((id) => params.append("id", id));
      const apply = (data: Record<string, Availability>) => {
        if (abort.signal.aborted) return;
        const next: Record<string, Availability> = {};
        for (const id of batch) {
          if (checked.current.get(id) !== versions.get(id)) continue;
          checked.current.set(id, Date.now());
          next[id] = data[id] || "unknown";
        }
        setStates((old) => ({ ...old, ...next }));
      };
      fetch("/api/quote-availability/batch?" + params, {
        signal:
          typeof AbortSignal.any === "function"
            ? AbortSignal.any([abort.signal, AbortSignal.timeout(23000)])
            : abort.signal,
        cache: "no-store",
      })
        .then(async (r) => {
          if (!r.ok) throw Error();
          return parseAvailability(batch, (await r.json()).available);
        })
        .then(apply)
        .catch(() => apply({}));
    }
    return () => abort.abort();
  }, [ids, retry]);
  function state(shop: PublicInstaller): Availability {
    const id = String(shop.id);
    return shop.quote_available
      ? Object.prototype.hasOwnProperty.call(states, id)
        ? states[id]
        : "checking"
      : "direct";
  }
  return { state, refresh, update };
}

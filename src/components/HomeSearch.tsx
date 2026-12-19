"use client";
import { discoveryEvent } from "@/lib/discovery-client";
import { normalizeService } from "@/lib/service-taxonomy";
import { resultBucket } from "@/lib/measurement-client";
import { INITIAL_SEARCH_LIMIT } from "@/lib/search-limits";
import dynamic from "next/dynamic";

import { useState, useEffect, useRef, useCallback } from "react";
import Hero from "./Hero";
import { useQuoteOptions } from "./useQuoteOptions";
import { wider } from "@/lib/quote-options";
import Filters from "./Filters";
import InstallerCard from "./InstallerCard";
const ClaimModal = dynamic(() => import("./ClaimModal"));
const RemovalModal = dynamic(() => import("./RemovalModal"));
const ShopComparison = dynamic(() => import("./ShopComparison"));
import type { PublicInstaller } from "@/lib/public-installers";

export type SearchState = {
  sort: string;
  inquiry: string;
  q: string;
  lat?: number;
  lng?: number;
  service: string;
  tier: string;
  radius: number;
};
export type Results = {
  installers: PublicInstaller[];
  total: number;
  verified: number;
  listed: number;
  location: { label: string } | null;
  location_unconfirmed: number;
};
const initial: SearchState = {
  sort: "recommended",
  inquiry: "",
  q: "",
  service: "",
  tier: "",
  radius: 50,
};
export type InitialSearch = {
  state: SearchState;
  results: Results | null;
  error: string;
};
export default function HomeSearch({
  initialSearch,
}: {
  initialSearch?: InitialSearch;
}) {
  const [search, setSearch] = useState<SearchState>(
    initialSearch?.state || initial,
  );
  const [results, setResults] = useState<Results | null>(
    initialSearch?.results || null,
  );
  const [loading, setLoading] = useState(false),
    [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(initialSearch?.error || "");
  const restoredInitial = useRef(false);
  const [claim, setClaim] = useState<PublicInstaller | null>(null);
  const [compare, setCompare] = useState<PublicInstaller[]>([]);
  const [removal, setRemoval] = useState<PublicInstaller | null>(null);
  const options = useQuoteOptions(results?.installers || [], compare);
  const [changedShop, setChangedShop] = useState("");
  const onAvailability = useCallback(
    (id: string, state: Parameters<typeof options.update>[1]) => {
      if (state === "direct") setChangedShop(id);
      options.update(id, state);
    },
    [options.update],
  );
  const onlineOnly = search.inquiry === "1";
  const shown = (results?.installers || []).filter(
    (s) => !onlineOnly || options.state(s) === "available",
  );
  const checking = results?.installers.some(
    (s) => options.state(s) === "checking",
  );
  const unknown = results?.installers.some(
    (s) => options.state(s) === "unknown",
  );
  const pending = useRef<AbortController | null>(null);
  const renderedSearch = useRef<{
    id: string;
    started: number;
    service: string;
    total: number;
  } | null>(null);
  const runSearch = useCallback(
    async (next: SearchState, offset = 0, updateUrl = true) => {
      pending.current?.abort();
      const controller = new AbortController();
      const journey_id = crypto.randomUUID(),
        started = performance.now();
      if (!offset)
        discoveryEvent("search_start", {
          journey_id,
          service: next.service || undefined,
        });
      pending.current = controller;
      setSearch(next);
      setError("");
      setChangedShop("");
      if (offset) setLoadingMore(true);
      else {
        setLoading(true);
        setLoadingMore(false);
        setResults(null);
      }
      const params = new URLSearchParams();
      if (next.q) params.set("q", next.q);
      if (next.lat !== undefined && next.lng !== undefined) {
        params.set("lat", String(next.lat));
        params.set("lng", String(next.lng));
      }
      if (next.service) params.set("service", next.service);
      if (next.tier) params.set("tier", next.tier);
      params.set("radius", String(next.radius));
      if (next.sort !== "recommended") params.set("sort", next.sort);
      if (next.inquiry) params.set("inquiry", next.inquiry);
      // Precise device location stays out of browser history and shareable URLs.
      if (updateUrl && next.lat === undefined)
        window.history.pushState(null, "", "?" + params.toString());
      params.set("offset", String(offset));
      params.set("limit", String(offset ? 24 : INITIAL_SEARCH_LIMIT));
      try {
        const response = await fetch("/api/installers?" + params, {
          signal: controller.signal,
        });
        const data = await response.json();
        if (!response.ok)
          throw new Error(data.error || "Search is temporarily unavailable.");
        if (pending.current !== controller) return;
        if (!offset) {
          const result_bucket = resultBucket(data.total);
          renderedSearch.current = {
            id: journey_id,
            started,
            service: next.service,
            total: data.total,
          };
          discoveryEvent("search", {
            service: next.service || undefined,
            result_bucket,
            journey_id,
            duration_ms: Math.round(performance.now() - started),
          });
          if (!data.total)
            discoveryEvent("search_empty", {
              service: next.service || undefined,
              result_bucket,
            });
        }
        setResults((previous) => ({
          ...data,
          installers:
            offset && previous
              ? [...previous.installers, ...data.installers]
              : data.installers,
        }));
      } catch (e: any) {
        if (!offset)
          discoveryEvent(
            e.name === "AbortError" ? "search_cancel" : "search_error",
            {
              journey_id,
              duration_ms: Math.round(performance.now() - started),
            },
          );
        if (e.name !== "AbortError" && pending.current === controller)
          setError(
            e.message || "Search is temporarily unavailable. Please try again.",
          );
      } finally {
        if (pending.current === controller) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [],
  );
  useEffect(() => {
    if (!results || loading || !renderedSearch.current) return;
    const completed = renderedSearch.current;
    renderedSearch.current = null;
    discoveryEvent("search_results", {
      journey_id: completed.id,
      service: completed.service || undefined,
      result_bucket: resultBucket(completed.total),
      duration_ms: Math.round(performance.now() - completed.started),
    });
  }, [results, loading]);
  useEffect(() => {
    const restore = () => {
      const p = new URLSearchParams(window.location.search);
      if (
        ["q", "service", "tier", "radius", "sort", "inquiry"].some((key) =>
          p.has(key),
        )
      )
        runSearch(
          {
            sort: p.get("sort") || "recommended",
            inquiry: p.get("inquiry") || "",
            q: p.get("q") || "",
            service: normalizeService(p.get("service") || ""),
            tier: p.get("tier") || "",
            radius: Number(p.get("radius") || 50),
          },
          0,
          false,
        );
      else {
        pending.current?.abort();
        setSearch(initial);
        setResults(null);
        setLoading(false);
        setLoadingMore(false);
        setError("");
      }
    };
    if (initialSearch) {
      if (!restoredInitial.current) {
        restoredInitial.current = true;
        const journey_id = crypto.randomUUID();
        const meta = {
          journey_id,
          service: initialSearch.state.service || undefined,
        };
        discoveryEvent("search_start", meta);
        if (initialSearch.results) {
          const result_bucket = resultBucket(initialSearch.results.total);
          discoveryEvent("search", { ...meta, result_bucket });
          discoveryEvent("search_results", { ...meta, result_bucket });
          if (!initialSearch.results.total)
            discoveryEvent("search_empty", { ...meta, result_bucket });
        } else discoveryEvent("search_error", meta);
      }
    } else restore();
    window.addEventListener("popstate", restore);
    return () => {
      pending.current?.abort();
      window.removeEventListener("popstate", restore);
    };
  }, [runSearch]);
  const change = (patch: Partial<SearchState>) => {
    discoveryEvent("filter", {
      service:
        (patch.service !== undefined ? patch.service : search.service) ||
        undefined,
    });
    const next = { ...search, ...patch };
    setSearch(next);
    if (results || loading || error) runSearch(next);
  };
  return (
    <div className="installer-ui">
      <Hero
        onSearch={(q, coords) =>
          runSearch({ ...search, q, lat: coords?.lat, lng: coords?.lng })
        }
        isLoading={loading}
        resultCount={
          results && onlineOnly ? shown.length : (results?.total ?? null)
        }
        checkingOnline={onlineOnly && !!checking}
        onlineOnly={onlineOnly}
        locationLabel={results?.location?.label ?? null}
        initialInput={search.q}
        service={search.service}
        onServiceChange={(service) => change({ service })}
      />
      <section
        id="results"
        className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4 sm:py-8"
        aria-label="Installer search results"
        aria-busy={loading || loadingMore}
      >
        {(results || loading || error) && (
          <Filters
            capabilityFilter={search.service}
            tierFilter={search.tier}
            radiusFilter={search.radius}
            sort={search.sort}
            inquiry={search.inquiry}
            onSortChange={(sort) => change({ sort })}
            onInquiryChange={(inquiry) => change({ inquiry })}
            onCapabilityChange={(service) => change({ service })}
            onTierChange={(tier) => change({ tier })}
            onRadiusChange={(radius) => change({ radius })}
          />
        )}
        {!results && !loading && !error && (
          <div
            className="installer-how"
            aria-label="How installation requests work"
          >
            <div>
              <strong>01 · Find your fit</strong>
              <p>Choose a service and location for your project.</p>
            </div>
            <div>
              <strong>02 · Share the details</strong>
              <p>Review which shop receives your request before sharing.</p>
            </div>
            <div>
              <strong>03 · Talk directly</strong>
              <p>Confirm the work, pricing and appointment with the shop.</p>
            </div>
          </div>
        )}
        {loading && (
          <p role="status" className="text-center py-10 text-gray-700">
            Finding nearby installers…
          </p>
        )}
        {error && (
          <p role="alert" className="p-4 rounded-lg bg-red-50 text-red-800">
            {error}
          </p>
        )}
        {results && !loading && (
          <>
            <h2 className="text-xl font-bold mb-2">
              {results.location?.label
                ? "Shops near " + results.location.label
                : "Matching shops"}
            </h2>
            <p className="mb-6 text-sm text-gray-700" role="status">
              {onlineOnly ? (
                <>
                  {shown.length} available for online requests among{" "}
                  {results.installers.length} loaded listings.
                  {checking && " Checking availability…"}
                </>
              ) : (
                <>
                  {results.total} results · {results.verified} Vicrez records ·{" "}
                  {results.listed} listed
                </>
              )}
            </p>
            {changedShop && onlineOnly && (
              <p role="status" className="mb-3">
                This shop is no longer available online. Include direct contact
                shops for its phone or website.
              </p>
            )}
            {unknown && (
              <p className="mb-3" role="status">
                Some checks could not finish.{" "}
                <button className="underline" onClick={options.refresh}>
                  Retry availability checks
                </button>
              </p>
            )}
            {onlineOnly && (
              <button
                className="underline mb-4"
                onClick={() => change({ inquiry: "" })}
              >
                Include shops you can call or visit
              </button>
            )}
            {onlineOnly && !checking && results.total > 0 && !shown.length && (
              <p role="status">
                {results.installers.length < results.total
                  ? "No confirmed online options in this group. Load more to check additional shops."
                  : "No online options confirmed here. Include direct contact shops or change the search area."}
              </p>
            )}
            {!onlineOnly && !!results.location_unconfirmed && (
              <p className="text-sm text-gray-600 mb-4">
                Includes {results.location_unconfirmed} listings with an
                unconfirmed exact location. Their distance and inclusion within
                your radius cannot be confirmed.
              </p>
            )}
            {results.total === 0 ? (
              <div className="text-center py-12">
                <h2 className="text-xl font-semibold mb-2">
                  No installers found
                </h2>
                <p className="text-gray-700">
                  Try a wider radius, another service or a nearby ZIP code.
                </p>
                {search.radius < 250 && (
                  <button
                    className="btn-secondary mt-4"
                    onClick={() => change({ radius: wider(search.radius) })}
                  >
                    Search a wider radius
                  </button>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {shown.map((installer) => (
                  <div key={installer.id} className="search-result">
                    <InstallerCard
                      installer={installer}
                      availability={options.state(installer)}
                      onAvailability={onAvailability}
                      retryAvailability={options.refresh}
                      initialService={search.service}
                      onClaimClick={() => setClaim(installer)}
                      onRemovalClick={setRemoval}
                    />
                    <label className="flex gap-2 p-3 border rounded-b-lg text-sm">
                      <input
                        type="checkbox"
                        aria-label={"Compare " + installer.business_name}
                        checked={compare.some((i) => i.id === installer.id)}
                        disabled={
                          compare.length >= 3 &&
                          !compare.some((i) => i.id === installer.id)
                        }
                        onChange={(e) => {
                          // Read the control before React can restore its controlled value.
                          const checked = e.currentTarget.checked;
                          setCompare((items) =>
                            checked
                              ? [...items, installer]
                              : items.filter((i) => i.id !== installer.id),
                          );
                        }}
                      />
                      Compare this shop
                    </label>
                  </div>
                ))}
              </div>
            )}
            {results.installers.length < results.total && (
              <div className="text-center mt-8">
                <button
                  className="btn-secondary px-8"
                  disabled={loadingMore || !!checking}
                  onClick={() =>
                    runSearch(search, results.installers.length, false)
                  }
                >
                  {loadingMore
                    ? "Loading more…"
                    : onlineOnly
                      ? "Check more shops"
                      : "Load More"}
                </button>
              </div>
            )}
          </>
        )}
      </section>
      {compare.length > 0 && (
        <ShopComparison
          shops={compare}
          availability={options.state}
          onRemove={(id) =>
            setCompare((items) => items.filter((i) => i.id !== id))
          }
        />
      )}
      {claim && (
        <ClaimModal
          isOpen={!!claim}
          shop={claim}
          onClose={() => setClaim(null)}
        />
      )}
      {removal && (
        <RemovalModal
          isOpen={!!removal}
          installer={removal}
          onClose={() => setRemoval(null)}
        />
      )}
    </div>
  );
}

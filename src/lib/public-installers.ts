import {
  DIRECTORY_SERVICES,
  normalizeService,
  serviceLabels,
} from "./service-taxonomy";
import type { Installer } from "./types";
import { getTier, parseCapabilities } from "./utils";
import { canReceiveQuote } from "./installer-contact";
import {
  publicZip,
  usableShopLocation,
  PARTS_POLICY_LABELS,
} from "./location-quality";

export const PUBLIC_INSTALLER_FIELDS = [
  "id",
  "slug",
  "business_name",
  "street_address",
  "city",
  "state",
  "zip_code",
  "phone",
  "website",
  "install_capabilities",
  "shop_type",
  "specialize_in",
  "lat",
  "lng",
  "google_place_id",
  "google_rating",
  "google_review_count",
  "google_hours",
  "google_phone",
  "google_website",
  "google_status",
] as const;
export type PublicInstaller = Pick<
  Installer,
  (typeof PUBLIC_INSTALLER_FIELDS)[number]
> & {
  tier: "verified" | "listed";
  distance: number | null;
  rating: number | null;
  capabilities: string[];
  quote_available: boolean;
  location_note: string;
  parts_policy: string;
  owner_confirmed_at: string | null;
};
// Never spread a database row into a response or client-component prop.
export function toPublicInstaller(row: Record<string, any>): PublicInstaller {
  const result: Record<string, any> = {};
  for (const key of PUBLIC_INSTALLER_FIELDS) result[key] = row[key] ?? null;
  // A verified street pin does not verify that the previous Places link has moved.
  if (row.owner_move || !usableShopLocation(row)) result.google_place_id = null;
  result.phone = row.phone || row.google_phone || null;
  result.website = row.website || row.google_website || null;
  return {
    ...result,
    tier:
      row.tier === "verified"
        ? "verified"
        : row.tier === "listed"
          ? "listed"
          : getTier(row.source || ""),
    zip_code: publicZip(row.zip_code),
    lat: usableShopLocation(row) ? row.lat : null,
    lng: usableShopLocation(row) ? row.lng : null,
    distance:
      row.distance == null || !usableShopLocation(row)
        ? null
        : Math.round(Number(row.distance) * 10) / 10,
    location_note: row.shop_type === "Mobile service area" ? "Mobile installation · confirm travel area with the shop" : usableShopLocation(row)
      ? ""
      : "City listing · exact location needs confirmation",
    parts_policy:
      row.owner_details_confirmed_at &&
      PARTS_POLICY_LABELS[row.owner_details?.parts_policy]
        ? PARTS_POLICY_LABELS[row.owner_details.parts_policy]
        : "Parts policy not confirmed",
    owner_confirmed_at: row.owner_reconfirmed_at
      ? new Date(row.owner_reconfirmed_at).toISOString()
      : null,
    rating: row.google_rating == null ? null : Number(row.google_rating),
    capabilities: serviceLabels(row.install_capabilities || ""),
    quote_available:
      row.owner_inquiry_paused !== true &&
      (row.quote_available === true || canReceiveQuote(row)),
  } as PublicInstaller;
}
export const SERVICE_KEYWORDS = Object.fromEntries(
  DIRECTORY_SERVICES.map((s) => [s.id, s.aliases]),
);
export function readSearchOptions(params: URLSearchParams) {
  const number = (key: string, fallback: number, min: number, max: number) => {
    const raw = params.get(key),
      value = raw == null ? fallback : Number(raw);
    if (raw === "" || !Number.isFinite(value) || value < min || value > max)
      throw new Error("Invalid " + key);
    return value;
  };
  const hasLat = params.has("lat"),
    hasLng = params.has("lng");
  if (hasLat !== hasLng)
    throw new Error("Location requires latitude and longitude");
  const service = normalizeService(params.get("service") || "");
  if (service && !SERVICE_KEYWORDS[service]) throw new Error("Invalid service");
  const tier = params.get("tier") || "";
  if (tier && tier !== "verified") throw new Error("Invalid tier");
  const q = (params.get("q") || "").trim();
  if (q.length > 120) throw new Error("Location is too long");
  const limit = number("limit", 24, 1, 48),
    offset = number("offset", 0, 0, 100000);
  if (!Number.isInteger(limit) || !Number.isInteger(offset))
    throw new Error("Invalid page");
  const sort = params.get("sort") || "recommended";
  if (!["recommended", "nearest"].includes(sort))
    throw new Error("Invalid sort");
  const inquiry = params.get("inquiry") || "";
  if (inquiry && inquiry !== "1") throw new Error("Invalid availability");
  return {
    q,
    service,
    tier,
    limit,
    offset,
    sort,
    inquiry,
    radius: number("radius", 50, 1, 250),
    lat: hasLat ? number("lat", 0, -90, 90) : null,
    lng: hasLng ? number("lng", 0, -180, 180) : null,
  };
}

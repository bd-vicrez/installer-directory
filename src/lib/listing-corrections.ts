import { InputError, textField, webLink, payloadHash } from "./onboarding";
import { listingHash, listingSnapshot } from "./listing-freshness";
import { STATE_NAMES } from "./locations";
import { publicZip, usableShopLocation } from "./location-quality";
import { addressCandidate } from "./address-review";

const address = ["street_address", "city", "state", "zip_code"];
const fields = [...address, "phone", "website"];
export function beforeCorrection(shop: Record<string, any>) {
  const snapshot: Record<string, any> = listingSnapshot(shop);
  return Object.fromEntries(fields.map((k) => [k, snapshot[k] || ""]));
}
function line(value: unknown, name: string, min: number, max: number) {
  const s = textField(value, name, min, max);
  if (/[\r\n\t<>\\\u202a-\u202e\u2066-\u2069]/u.test(s))
    throw new InputError("Check " + name + ".");
  return s;
}
export function readChanges(input: unknown) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    !Object.keys(input).length ||
    Object.keys(input).some((k) => !fields.includes(k))
  )
    throw new InputError(
      "Choose an address, phone number or website to correct.",
    );
  const row = input as Record<string, unknown>,
    changes: Record<string, string> = {};
  if (address.some((k) => Object.hasOwn(row, k))) {
    const street_address = line(row.street_address, "street address", 4, 200);
    const city = line(row.city, "city", 1, 100);
    const state = line(row.state, "state", 2, 2).toUpperCase();
    const zip_code = publicZip(row.zip_code);
    if (
      !STATE_NAMES[state] ||
      !usableShopLocation({ street_address, zip_code, lat: 0, lng: 0 }) ||
      !/^\d/.test(street_address) ||
      !/\p{L}/u.test(city)
    )
      throw new InputError(
        "Enter a complete US street address, city, state and ZIP.",
      );
    Object.assign(changes, { street_address, city, state, zip_code });
  }
  if (Object.hasOwn(row, "phone")) {
    const phone = line(row.phone, "phone", 10, 30);
    const digits = phone.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
    if (
      !/^\+?[\d ().-]+$/.test(phone) ||
      !/^[2-9]\d{2}[2-9]\d{6}$/.test(digits)
    )
      throw new InputError(
        "Enter a US business phone number including area code.",
      );
    changes.phone =
      "(" +
      digits.slice(0, 3) +
      ") " +
      digits.slice(3, 6) +
      "-" +
      digits.slice(6);
  }
  if (Object.hasOwn(row, "website")) {
    const raw = line(row.website, "website", 4, 500);
    if (/^(?!https?:)[a-z][a-z0-9+.-]*:|^\/|[?#]/i.test(raw))
      throw new InputError(
        "Enter the public business website without tracking or sign-in links.",
      );
    const website = webLink(raw);
    const u = new URL(website);
    if (
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(u.hostname) ||
      u.port ||
      /\.(?:local|localhost|internal|invalid|test|onion)$/.test(u.hostname) ||
      website.length > 500
    )
      throw new InputError("Enter a public business website.");
    changes.website = website;
  }
  return changes;
}
export const locationHash = (shop: any) =>
  payloadHash([
    shop.lat,
    shop.lng,
    shop.google_place_id,
    shop.location_evidence,
  ]);
export function correctionStale(c: any, shop: any, grant: any) {
  return (
    !shop ||
    shop.status !== "active" ||
    !grant?.active ||
    grant.id !== c.grant_id ||
    grant.version !== c.grant_version ||
    grant.installer_id !== shop.id ||
    c.installer_id !== shop.id ||
    listingHash(shop) !== c.snapshot_hash ||
    (!!c.changes.street_address && c.location_hash !== locationHash(shop))
  );
}
// Never accept a different street or omitted unit just because the ZIP matched.
function comparable(s: string) {
  const aliases: Record<string, string> = {
    north: "n",
    south: "s",
    east: "e",
    west: "w",
    street: "st",
    road: "rd",
    drive: "dr",
    boulevard: "blvd",
    avenue: "ave",
    lane: "ln",
    court: "ct",
    parkway: "pkwy",
    highway: "hwy",
    freeway: "fwy",
    place: "pl",
    terrace: "ter",
    circle: "cir",
    suite: "unit",
    ste: "unit",
    apt: "unit",
  };
  return s
    .toLowerCase()
    .replaceAll("#", " unit ")
    .split(/[^\p{L}\d]+/u)
    .filter(Boolean)
    .map((w) => (Object.hasOwn(aliases, w) ? aliases[w] : w))
    .join(" ");
}
export async function locateCorrection(changes: Record<string, string>) {
  const candidate = await addressCandidate(changes);
  const [street, city] = String(candidate.formatted_address).split(",");
  return {
    ...candidate,
    eligible:
      candidate.eligible &&
      candidate.precision === "ROOFTOP" &&
      usableShopLocation({
        ...changes,
        lat: candidate.lat,
        lng: candidate.lng,
      }) &&
      comparable(street || "") === comparable(changes.street_address) &&
      comparable(city || "") === comparable(changes.city),
    owner_correction: true,
  };
}
export function reviewedLocation(c: any, stamp: unknown, now = Date.now()) {
  const date = Date.parse(c?.checked_at);
  if (
    c?.eligible !== true ||
    !c.owner_correction ||
    c.checked_at !== stamp ||
    !Number.isFinite(date) ||
    date > now + 60000 ||
    now - date > 86400000 ||
    !Number.isFinite(c.lat) ||
    !Number.isFinite(c.lng) ||
    Math.abs(c.lat) > 90 ||
    Math.abs(c.lng) > 180
  )
    throw new InputError(
      "Check a fresh, exact match for the proposed address and suite before approval.",
      409,
    );
  return c;
}

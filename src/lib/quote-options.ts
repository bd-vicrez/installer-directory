export type Availability = "checking" | "available" | "direct" | "unknown";
export const radii = [10, 25, 50, 100, 250];
export const wider = (miles: number) => radii.find((r) => r > miles) ?? 250;
export function availabilityLabel(state: Availability, direct: boolean) {
  if (state === "available") return "Online quote requests available";
  if (state === "checking") return "Checking online availability…";
  if (state === "unknown") return "Online availability could not be verified";
  return direct ? "Contact shop directly" : "No contact details confirmed";
}
export function parseAvailability(
  ids: string[],
  values: unknown,
): Record<string, Availability> {
  if (!Array.isArray(values) || values.length !== ids.length)
    throw Error("Incomplete check");
  return Object.fromEntries(
    ids.map((id, i) => [
      id,
      values[i] === true
        ? "available"
        : values[i] === false
          ? "direct"
          : "unknown",
    ]),
  );
}

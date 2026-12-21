// Only public application fields and reviewed check names belong in applicant guidance.
import { serviceLabels } from "./service-taxonomy";

export function socialOnly(value: string) {
  try {
    return /(^|\.)(instagram\.com|facebook\.com|fb\.com)$/i.test(new URL(value).hostname);
  } catch { return false; }
}
export const agentName = "Vicrez Installer Agent (AI)";
export function applicationGuide(row: any, evidence: any) {
  if (row.status !== "needs_information") return [];
  if ((row.details?.applicant_update && row.details.applicant_update.submitted_at !== evidence?.checked_update) ||
      (evidence?.reply && evidence.reply.comment !== evidence?.checked_reply)) return [
    "We received your update. Keep this reference and wait for review before sending the same details again.",
  ];
  const decision = evidence?.decision || {};
  if (decision.reason === "possible_duplicate" || decision.reason === "related_application")
    return ["Confirm whether this is a separate location or an existing listing that needs a correction."];
  const missing: string[] = decision.missing || [];
  const asks: string[] = [];
  if (socialOnly(row.website))
    asks.push("Add a public business profile and a link showing completed installation work. Staff can verify your shop through an independently published business contact.");
  if (missing.some(k => /address|mobile_area|mobile_on/.test(k)))
    asks.push(row.details?.mobile_service ? "Confirm your service city and a public page showing that you travel to customers." : "Confirm your customer-facing shop address, including the unit. Mobile installers can choose city-only display below.");
  if (!socialOnly(row.website) && missing.some(k => /phone|website_match|business_name|official_source/.test(k)))
    asks.push("Provide a public business page showing your shop name and current phone number.");
  if (missing.includes("services_on_website") || decision.held_capabilities?.length) {
    const services=serviceLabels(decision.held_capabilities?.length ? decision.held_capabilities : row.install_capabilities).join(", ");
    asks.push("Link to installation work for "+(services || "your selected services")+". Correct any categories you do not install.");
  }
  return asks;
}

export function reviewLane(row: any) {
  if (row.status === "expired") return "expired";
  if (["approved","rejected","resolved"].includes(row.status)) return "completed";
  if (row.delivery_hold || row.automation?.callback) return "recovery";
  if (row.status === "verified" || row.staff_owned || row.automation?.paused) return "staff";
  if (row.automation?.state === "awaiting_business_confirmation") return "waiting";
  if (row.status === "pending") return row.automation ? "queued" : "new";
  if (row.automation?.state === "staff_attention" && socialOnly(row.website)) return "staff";
  if (row.automation?.followup && !row.details?.applicant_update && !row.automation?.ticket) return "waiting";
  if (row.automation?.state === "staff_attention") return "staff";
  if (row.automation?.state === "recovery_requested" || row.automation?.state === "retry") return "queued";
  return "waiting";
}

export const lanes = {
  open: "Open requests", new: "New", queued: "Queued", waiting: "Waiting on shop",
  staff: "Staff review", recovery: "Contact recovery", completed: "Decided", expired: "Expired",
  all: "All requests",
};
export function inLane(row: any, lane: string) {
  const current = reviewLane(row);
  return lane==="all" || (lane==="open" ? !["completed","expired"].includes(current) : current===lane);
}

import { NextRequest, NextResponse } from "next/server";
import { getPool } from "@/lib/db-pool";
import { canReceiveQuote } from "@/lib/installer-contact";
import { rfqFetch, withinRateLimit } from "@/lib/directory-rfq";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };
const failure = (status: number) =>
  NextResponse.json(
    { error: "Availability check unavailable." },
    { status, headers },
  );

export async function GET(request: NextRequest) {
  const ids = request.nextUrl.searchParams.getAll("id");
  if (
    !ids.length ||
    ids.length > 24 ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !/^[a-zA-Z0-9_-]{1,80}$/.test(id))
  )
    return failure(400);
  try {
    const ip =
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      "unknown";
    if (!(await withinRateLimit(ip, "quote-lookup-page", 90, 900)))
      return failure(429);
    const { rows } = await getPool().query(
      "SELECT id,status,routing_email,quote_routing_enabled,owner_inquiry_paused,google_status FROM installers WHERE id=ANY($1::text[])",
      [ids],
    );
    const active = rows.filter(canReceiveQuote);
    const statuses = new Map<string, boolean | null>();
    if (active.length) {
      const result = await rfqFetch(
        "/internal/directory-rfq/recipient-availability",
        {
          recipients: active.map((row) =>
            row.routing_email.trim().toLowerCase(),
          ),
        },
      );
      if (!result.ok) return failure(503);
      const { available } = await result.json();
      if (
        !Array.isArray(available) ||
        available.length !== active.length ||
        available.some((v) => typeof v !== "boolean" && v !== null)
      )
        return failure(503);
      active.forEach((row, i) => statuses.set(String(row.id), available[i]));
    }
    return NextResponse.json(
      {
        available: ids.map((id) =>
          statuses.has(id) ? statuses.get(id) : false,
        ),
      },
      { headers },
    );
  } catch {
    return failure(503);
  }
}

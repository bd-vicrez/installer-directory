import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, adminIdentity } from "@/lib/admin-auth";
import { sameOrigin } from "@/lib/directory-rfq";
import { InputError, readSmallJson } from "@/lib/onboarding";
import {
  InstallerEditConflict,
  mutateInstallers,
} from "@/lib/admin-installer-mutation";
import { refreshContactPages } from "@/lib/contact-refresh";

async function mutate(request: NextRequest, id: string, remove = false) {
  const auth = await requireAdmin(request);
  if (auth) return auth;
  try {
    if (!sameOrigin(request)) throw new InputError("Invalid origin.", 403);
    // A full edit includes both edited values and their originals.
    const body = remove
      ? { status: "removed" }
      : await readSmallJson(request, 32000);
    if (!remove && (!body.original || body.original.id !== id))
      throw new InputError(
        "Refresh the page and reopen this listing before saving.",
        409,
      );
    const rows = await mutateInstallers(
      [id],
      body,
      false,
      adminIdentity?.(request)?.username,
      remove ? undefined : { original: body.original },
    );
    refreshContactPages(rows[0].slug);
    return NextResponse.json(remove ? { success: true, id } : rows[0]);
  } catch (e) {
    if (e instanceof InstallerEditConflict)
      return NextResponse.json(
        { error: e.message, current: e.current },
        { status: 409, headers: { "Cache-Control": "private, no-store" } },
      );
    return NextResponse.json(
      { error: e instanceof InputError ? e.message : "Update unavailable." },
      { status: e instanceof InputError ? e.status : 503 },
    );
  }
}
export async function PUT(
  r: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  return mutate(r, (await params).id);
}
export async function DELETE(
  r: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  return mutate(r, (await params).id, true);
}

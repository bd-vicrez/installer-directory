import Header from "@/components/Header";
import Footer from "@/components/Footer";
import ClaimForm from "@/components/ClaimForm";
import ShopLookup from "@/components/ShopLookup";
import { getPool } from "@/lib/db";
import { publicZip } from "@/lib/location-quality";
import { QUOTE_SUPPORT_EMAIL } from "@/lib/quote-contact";
export const dynamic = "force-dynamic";
export const metadata = {
  title: "Claim or update your shop listing",
  alternates: { canonical: "/claim" },
  robots: { index: false, follow: true },
};
export default async function ClaimPage({
  searchParams,
}: {
  searchParams: Promise<{ shop?: string | string[] }>;
}) {
  const { shop } = await searchParams;
  const listing =
    typeof shop === "string" && shop && shop.length < 100
      ? (
          await getPool().query(
            "SELECT id,business_name,street_address,city,state,zip_code FROM installers WHERE id=$1 AND status NOT IN ('removed','non_us_excluded')",
            [shop],
          )
        ).rows[0]
      : null;
  return (
    <>
      <Header />
      <main className="max-w-2xl mx-auto px-4 py-10 w-full">
        <h1 className="text-3xl font-bold mb-6">Claim or update a listing</h1>
        <p className="mb-5">
          Already approved?{" "}
          <a className="font-semibold underline" href="/owner">
            Sign in with your business email
          </a>{" "}
          to submit changes for review.
        </p>
        {listing ? (
          <>
            <div className="card p-4 mb-5 space-y-1">
              <h2 className="font-semibold">{listing.business_name}</h2>
              <p className="text-sm">
                {[
                  listing.street_address,
                  listing.city,
                  listing.state,
                  publicZip(listing.zip_code),
                ]
                  .filter(Boolean)
                  .join(", ")}
              </p>
              <a className="text-sm underline inline-block py-1" href="/claim">
                Choose a different listing
              </a>
            </div>
            <ClaimForm
              shop={{ id: listing.id, business_name: listing.business_name }}
            />
          </>
        ) : (
          <>
            {shop && (
              <p role="status" className="mb-4">
                This listing link is unavailable. Search for your shop below.
              </p>
            )}
            <p className="text-sm mb-4">
              Moved or renamed your shop? Try part of the old name and the
              previous ZIP code. Select the existing listing to request changes.
            </p>
            <ShopLookup />
          </>
        )}
        <p className="mt-5 text-sm">
          Need help finding your shop or getting access? Email{" "}
          <a
            className="underline break-words"
            href={"mailto:" + QUOTE_SUPPORT_EMAIL}
          >
            {QUOTE_SUPPORT_EMAIL}
          </a>{" "}
          with your business name and location.
        </p>
      </main>
      <Footer />
    </>
  );
}

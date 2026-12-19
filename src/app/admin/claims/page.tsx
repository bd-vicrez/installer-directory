import ReviewQueue from "@/components/ReviewQueue";
import ListingCorrectionReview from "@/components/ListingCorrectionReview";
export default function Page() {
  return (
    <>
      <ListingCorrectionReview />
      <ReviewQueue kind="claims" />
    </>
  );
}

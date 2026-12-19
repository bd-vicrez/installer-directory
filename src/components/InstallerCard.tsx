"use client";

import type { PublicInstaller } from "@/lib/public-installers";
import { formatPhone, formatDistance } from "@/lib/utils";
import StarRating from "./StarRating";
import QuoteButton from "./QuoteButton";
import { availabilityLabel, type Availability } from "@/lib/quote-options";

interface InstallerCardProps {
  installer: PublicInstaller;
  availability: Availability;
  onAvailability:(id:string,state:Availability)=>void;
  retryAvailability:()=>void;
  onClaimClick: () => void;
  onRemovalClick: (installer: PublicInstaller) => void;
  initialService?: string;
}

export default function InstallerCard({
  installer,
  availability,
  onAvailability,
  retryAvailability,
  onClaimClick,
  onRemovalClick,
  initialService,
}: InstallerCardProps) {
  const direct = !!(installer.phone || installer.website);
  const isVerified = installer.tier === "verified";

  return (
    <div
      data-installer-id={installer.id}
      className={`card installer-shop-card relative ${isVerified ? "border-green-500/30" : ""}`}
    >
      {/* Tier badge */}
      <div
        className={`px-4 py-2 flex items-center gap-2 text-xs font-medium ${
          isVerified
            ? "bg-green-500/10 text-green-700 border-b border-green-500/20"
            : "bg-vicrez-card text-gray-500 border-b border-gray-200"
        }`}
      >
        {isVerified ? (
          <>
            <svg
              className="w-4 h-4 flex-shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path
                d="M9.55 18.5L3.85 12.8L5.275 11.375L9.55 15.65L18.725 6.475L20.15 7.9L9.55 18.5Z"
                fill="white"
              />
              <path
                d="M12 1L14.7 3.3H18.4L19 7L22 9.5L20.7 13L22 16.5L19 19L18.4 22.7H14.7L12 25L9.3 22.7H5.6L5 19L2 16.5L3.3 13L2 9.5L5 7L5.6 3.3H9.3L12 1Z"
                fill="#1DA1F2"
                transform="scale(0.88) translate(1.5, 1.5)"
              />
              <path
                d="M9.55 18.5L3.85 12.8L5.275 11.375L9.55 15.65L18.725 6.475L20.15 7.9L9.55 18.5Z"
                fill="white"
                transform="scale(0.7) translate(5, 4.5)"
              />
            </svg>
            Vicrez-recorded shop
          </>
        ) : (
          <>
            <svg
              className="w-4 h-4 text-vicrez-muted flex-shrink-0"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z"
              />
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M15 11a3 3 0 11-6 0 3 3 0 016 0z"
              />
            </svg>
            Listed local shop
          </>
        )}
        {installer.distance !== null && (
          <span className="ml-auto text-xs font-semibold whitespace-nowrap">
            {formatDistance(installer.distance)}
          </span>
        )}
      </div>

      {/* Card body */}
      <div className="p-4 space-y-3">
        {/* Business name - links to profile */}
        <a
          href={`/installer/${installer.slug || installer.id}`}
          className="block"
        >
          <h3 className="text-lg font-bold text-white leading-tight hover:text-vicrez-red transition-colors">
            {installer.business_name}
          </h3>
        </a>

        {/* Permanently Closed Warning */}
        {installer.google_status === "CLOSED_PERMANENTLY" && (
          <div className="px-2 py-1 bg-red-500/10 border border-red-500/30 rounded text-xs text-red-400">
            ⚠️ This business may be permanently closed
          </div>
        )}

        {/* Rating */}
        <p
          className={`text-xs font-medium ${availability==="available" ? "text-green-800" : "text-gray-600"}`}
        >
          {availabilityLabel(availability, direct)}
          {availability==="unknown" && <>{" "}<button onClick={retryAvailability} className="underline">Retry</button></>}
        </p>
        {installer.location_note && (
          <p className="text-xs text-amber-800">{installer.location_note}</p>
        )}
        <StarRating
          rating={installer.google_rating ?? installer.rating}
          reviewCount={installer.google_review_count}
          googlePlaceId={installer.google_place_id}
        />

        {/* Address */}
        <div className="flex items-start gap-2 text-sm text-gray-300">
          <svg
            className="w-4 h-4 text-vicrez-muted mt-0.5 flex-shrink-0"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z"
            />
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M15 11a3 3 0 11-6 0 3 3 0 016 0z"
            />
          </svg>
          <span>
            {installer.street_address && `${installer.street_address}, `}
            {installer.city}, {installer.state} {installer.zip_code}
          </span>
        </div>

        {/* Phone */}
        {installer.phone && (
          <div className="flex items-center gap-2 text-sm">
            <svg
              className="w-4 h-4 text-vicrez-muted flex-shrink-0"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z"
              />
            </svg>
            <a
              href={`tel:${installer.phone}`}
              className="text-vicrez-red hover:underline"
            >
              {formatPhone(installer.phone)}
            </a>
          </div>
        )}

        {/* Capabilities */}
        {installer.capabilities.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {installer.capabilities.slice(0, 5).map((cap, i) => (
              <span
                key={i}
                className="text-xs px-2 py-1 rounded-full bg-gray-100 border border-gray-200 text-gray-400"
              >
                {cap}
              </span>
            ))}
            {installer.capabilities.length > 5 && (
              <span className="text-xs px-2 py-1 text-vicrez-muted">
                +{installer.capabilities.length - 5} more
              </span>
            )}
          </div>
        )}
      </div>

      {/* Card footer */}
      <div className="px-4 pb-4 pt-2 border-t border-vicrez-border space-y-2">
        {availability==="available" && (
          <QuoteButton
            available
            onAvailability={onAvailability}
            installer={{
              id: String(installer.id),
              business_name: installer.business_name,
              city: installer.city,
              state: installer.state,
              phone: installer.phone,
            }}
            initialService={initialService}
          />
        )}
        {/* View Profile */}
        <a
          href={`/installer/${installer.slug || installer.id}`}
          className="btn-secondary block w-full text-center text-sm mb-2"
        >
          {direct ? "Shop details & contact" : "View shop details"}
        </a>
        {!direct && availability!=="available" && (
          <a className="underline text-sm block mb-2" href={"/?q="+encodeURIComponent(installer.zip_code || installer.city+", "+installer.state)+"&inquiry=1#results"}>
            Find another installer
          </a>
        )}
        {/* Directions & Website buttons */}
        <div className="flex gap-2">
          {installer.lat && installer.lng && (
            <a
              href={`https://www.google.com/maps/dir/?api=1&destination=${installer.lat},${installer.lng}`}
              target="_blank"
              rel="noopener noreferrer"
              className="btn-secondary text-xs flex-1 text-center flex items-center justify-center gap-1"
            >
              <svg
                className="w-3.5 h-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M9 20l-5.447-2.724A1 1 0 013 16.382V5.618a1 1 0 011.447-.894L9 7m0 13l6-3m-6 3V7m6 10l4.553 2.276A1 1 0 0021 18.382V7.618a1 1 0 00-.553-.894L15 4m0 13V4m0 0L9 7"
                />
              </svg>
              Directions
            </a>
          )}
          {installer.website && (
            <a
              href={
                installer.website.startsWith("http")
                  ? installer.website
                  : `https://${installer.website}`
              }
              target="_blank"
              rel="noopener noreferrer"
              className="btn-secondary text-xs flex-1 text-center"
            >
              Website
            </a>
          )}
          {installer.google_place_id && (
            <a
              href={`https://www.google.com/maps/place/?q=place_id:${installer.google_place_id}`}
              target="_blank"
              rel="noopener noreferrer"
              className="btn-secondary text-xs flex-1 text-center flex items-center justify-center gap-1"
            >
              <svg
                className="w-3.5 h-3.5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                />
              </svg>
              Google Maps
            </a>
          )}
        </div>
        {/* Google attribution */}
        {installer.google_place_id && (
          <div className="text-[10px] text-vicrez-muted/50 text-right mt-1">
            Business data by Google
          </div>
        )}

        {/* Claim listing (Listed only) */}
        {!isVerified && (
          <div className="flex items-center justify-between">
            <button
              onClick={onClaimClick}
              className="text-xs font-medium text-vicrez-red hover:text-white transition-colors"
            >
              ✦ Claim This Listing
            </button>
            <button
              onClick={() => onRemovalClick(installer)}
              className="text-[10px] text-vicrez-muted hover:text-gray-400 transition-colors underline"
            >
              Request Removal
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

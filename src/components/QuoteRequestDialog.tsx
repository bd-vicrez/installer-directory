"use client";
import { sessionAcquisition } from "@/lib/acquisition-client";
import { useEffect, useRef, useState } from "react";
import ProjectBriefFields from "./ProjectBriefFields";
import AccessibleDialog from "./AccessibleDialog";
import QuoteVerification from "./QuoteVerification";
import { quoteStepError } from "@/lib/quote-steps";
import { QUOTE_SERVICES } from "@/lib/quote-services";
import { quoteEvent, quoteSession } from "@/lib/quote-telemetry";
import { discoveryEvent, pageKind } from "@/lib/discovery-client";
import { ga4JourneyEvent } from "@/lib/ga4-journeys";
import {
  measurementAllowed,
  measurementDevice,
} from "@/lib/measurement-client";

export type QuoteShop = {
  id: string;
  business_name: string;
  city: string;
  state: string;
  phone: string;
};
type Fields = {
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  vehicle_year: string;
  vehicle_make: string;
  vehicle_model: string;
  service: string;
  project_detail: string;
  what_needed: string;
  additional_notes: string;
  zip_code: string;
  install_timeline: string;
  budget_range: string;
  website_url: string;
  sharing_consent: boolean;
};
type Receipt = {
  reference: string;
  token: string;
  status: string;
  message: string;
};
const emptyFields = (): Fields => ({
  customer_name: "",
  customer_email: "",
  customer_phone: "",
  vehicle_year: "",
  vehicle_make: "",
  vehicle_model: "",
  service: "",
  project_detail: "",
  what_needed: "",
  additional_notes: "",
  zip_code: "",
  install_timeline: "",
  budget_range: "",
  website_url: "",
  sharing_consent: false,
});

export default function QuoteRequestDialog({
  isOpen,
  onClose,
  installer,
  locationLabel,
  initialService = "",
  onUnavailable,
}: {
  isOpen: boolean;
  onClose: () => void;
  installer?: QuoteShop;
  locationLabel?: string;
  initialService?: string;
  onUnavailable?:()=>void;
}) {
  const flow = installer ? "selected" : "network";
  const [step, setStep] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const goStep = (next: number) => {
    track("quote_step", next);
    setStep(next);
    setError("");
    requestAnimationFrame(() => {
      stepHeading.current?.focus();
      stepHeading.current?.scrollIntoView({ block: "nearest" });
    });
  };
  const [fields, setFields] = useState<Fields>(emptyFields);
  const [brief, setBrief] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [captchaToken, setCaptchaToken] = useState("");
  const [verificationAttempt, setVerificationAttempt] = useState(0);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [changed, setChanged] = useState(false);
  const requestId = useRef("");
  const attempted = useRef("");
  const wasOpen = useRef(false);
  const startedAt = useRef(0),
    entered = useRef(false),
    lastValidation = useRef(0);
  const track = (event: string, currentStep = step) => {
    if (!requestId.current) return;
    discoveryEvent(event, {
      journey_id: requestId.current,
      step: ["project", "contact", "review"][currentStep],
      duration_ms: Math.min(
        3600000,
        Math.max(0, Math.round(performance.now() - startedAt.current)),
      ),
    });
  };
  const validation = (currentStep = step) => {
    if (performance.now() - lastValidation.current < 1000) return;
    lastValidation.current = performance.now();
    track("quote_validation", currentStep);
  };
  const close = () => {
    if (!receipt) track("quote_close");
    onClose();
  };
  const notice = useRef<HTMLDivElement>(null);
  const field = (key: keyof Fields, value: string | boolean) =>
    setFields((current) => ({ ...current, [key]: value }));
  useEffect(() => {
    if (isOpen && !wasOpen.current) {
      if (!requestId.current) {
        requestId.current = crypto.randomUUID();
        startedAt.current = performance.now();
        if (initialService)
          setFields((current) => ({ ...current, service: initialService }));
      }
      quoteEvent("quote_open", flow);
      track("quote_open");
      if (!receipt) track("quote_step");
    }
    wasOpen.current = isOpen;
  }, [isOpen, flow, initialService]);
  useEffect(() => {
    if (receipt || error) notice.current?.focus();
  }, [!!receipt, error]);
  useEffect(() => {
    if (
      changed &&
      attempted.current ===
        JSON.stringify({
          ...fields,
          project_brief: brief,
          installer_id: installer?.id,
        })
    ) {
      setChanged(false);
      setError(
        "The original details are restored. You can retry this request without creating another one.",
      );
    }
  }, [fields, brief, installer?.id, changed]);
  useEffect(() => {
    if (!isOpen || !receipt?.token) return;
    let cancelled = false,
      polls = 0;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const response = await fetch("/api/quote-request/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: receipt.token }),
        });
        if (response.ok) {
          const status = await response.json();
          if (!cancelled && typeof status.message === "string")
            setReceipt((current) =>
              current ? { ...current, ...status } : current,
            );
          if (
            [
              "provider_accepted",
              "provider_delivered",
              "routing_needed",
              "needs_attention",
            ].includes(status.status)
          )
            return;
        }
      } catch {
        /* A status timeout does not invalidate the saved receipt. */
      }
      if (!cancelled && ++polls < 8) timer = setTimeout(refresh, 5000);
    };
    timer = setTimeout(refresh, 1500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOpen, receipt?.token]);

  function newRequest(keepDetails = false) {
    requestId.current = crypto.randomUUID();
    startedAt.current = performance.now();
    entered.current = false;
    track("quote_open", 0);
    track("quote_step", 0);
    attempted.current = "";
    setReceipt(null);
    setStep(0);
    setError("");
    setChanged(false);
    if (!keepDetails) {
      setFields(emptyFields());
      setBrief({});
    }
    requestAnimationFrame(() =>
      document
        .getElementById(
          (installer ? "shop-quote" : "network-quote") + "-vehicle_year",
        )
        ?.focus(),
    );
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting) return;
    const stepError = quoteStepError(fields, step, !!installer);
    if (stepError) {
      validation();
      setError(stepError);
      return;
    }
    if (step < 2) {
      goStep(step + 1);
      return;
    }
    for (const previous of [0, 1]) {
      const issue = quoteStepError(fields, previous, !!installer);
      if (issue) {
        validation(previous);
        track("quote_step", previous);
        setStep(previous);
        setError(issue);
        return;
      }
    }

    const content = {
      ...fields,
      project_brief: brief,
      installer_id: installer?.id,
    };
    const fingerprint = JSON.stringify(content);
    if (attempted.current && attempted.current !== fingerprint) {
      setChanged(true);
      setError(
        "Your earlier attempt may already be saved. Retry its original details, or explicitly start a separate request with these changes.",
      );
      return;
    }
    if (fields.website_url) {
      setError("Unable to accept this request.");
      return;
    }
    attempted.current = fingerprint;
    setSubmitting(true);
    setError("");
    setChanged(false);
    quoteEvent("quote_attempt", flow, fields.service);
    track("quote_attempt");
    try {
      const response = await fetch("/api/quote-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...content,
          request_id: requestId.current,
          turnstile_token: captchaToken,
          session_id: quoteSession(),
          acquisition: sessionAcquisition(),
          measurement: measurementAllowed()
            ? {
                page: pageKind(location.pathname),
                device_category: measurementDevice(),
              }
            : undefined,
        }),
      });
      const accepted = await response.json().catch(() => ({}));
      if (!response.ok) {
        // A clear pre-save validation/availability rejection can be corrected.
        if (
          response.status === 400 ||
          response.status === 429 ||
          accepted.code === "shop_unavailable"
        )
          attempted.current = "";
        if (accepted.code === "shop_unavailable") onUnavailable?.();
        if (accepted.code === "request_changed") setChanged(true);
        throw new Error(
          accepted.error ||
            "Your request could not be confirmed. Retry the same details.",
        );
      }
      if (accepted.success !== true || !accepted.reference || !accepted.token)
        throw new Error(
          "Your request could not be confirmed. Retry the same details.",
        );
      setReceipt(accepted);
      ga4JourneyEvent("quote_saved", {
        journey_id: requestId.current,
        page: pageKind(location.pathname),
      });
    } catch (issue) {
      setError(
        issue instanceof Error
          ? issue.message
          : "Unable to confirm your request.",
      );
      quoteEvent("quote_error", flow, fields.service);
      track("quote_error");
    } finally {
      setSubmitting(false);
      setCaptchaToken("");
      setVerificationAttempt((n) => n + 1);
    }
  }
  const prefix = installer ? "shop-quote" : "network-quote";
  const input = (
    key: keyof Fields,
    label: string,
    options: {
      type?: string;
      minLength?: number;
      maxLength?: number;
      autoComplete?: string;
      placeholder?: string;
    } = {},
  ) => (
    <div>
      <label
        htmlFor={prefix + "-" + key}
        className="block text-sm font-medium text-gray-800 mb-1"
      >
        {label} <span aria-hidden="true">*</span>
      </label>
      <input
        id={prefix + "-" + key}
        name={key}
        type={options.type || "text"}
        value={String(fields[key])}
        onChange={(e) => field(key, e.target.value)}
        required
        className="input-field w-full"
        {...options}
      />
    </div>
  );
  return (
    <AccessibleDialog
      className="installer-ui quote-request-dialog"
      open={isOpen}
      onClose={close}
      title={
        receipt
          ? "Quote request received"
          : installer
            ? "Request a quote from " + installer.business_name
            : "Find a shop for your installation"
      }
    >
      {receipt ? (
        <div
          ref={notice}
          tabIndex={-1}
          role="status"
          className="outline-none space-y-4"
        >
          <p className="text-gray-700">{receipt.message}</p>
          <p className="text-lg font-semibold text-gray-900">
            Reference: {receipt.reference}
          </p>
          <a
            className="btn-primary inline-block"
            href={"/inquiry-progress#" + receipt.token}
          >
            Track this inquiry and add private photos
          </a>
          <p className="text-sm text-gray-600">
            Keep this reference when contacting Vicrez about your request. The
            shop must confirm services, pricing and availability.
          </p>
          <a
            href={
              "mailto:b2bsupport@vicrezcom.zendesk.com?subject=" +
              encodeURIComponent("Installation inquiry " + receipt.reference)
            }
            className="text-vicrez-red underline"
          >
            Get help from Vicrez support
          </a>
          <div className="flex flex-wrap gap-3">
            <button onClick={onClose} className="btn-primary">
              Close
            </button>
            <button onClick={() => newRequest()} className="btn-secondary">
              Start a new request
            </button>
          </div>
        </div>
      ) : (
        <>
          <p className="quote-recipient-banner">
            {installer ? (
              <>
                Your contact and project details will be shared with{" "}
                <strong>{installer.business_name}</strong>. This request will
                not be sent to other shops.
              </>
            ) : (
              <>
                We will look for up to three shops within 100 miles of your ZIP
                with the recorded service you select
                {locationLabel ? " near " + locationLabel : ""}. A match and
                shop availability are not guaranteed.
              </>
            )}
          </p>
          <p className="ui-muted text-sm mb-5">
            The shop replies directly to your email. Vicrez support is available
            if you need help.
          </p>
          <form
            ref={formRef}
            onSubmit={submit}
            className="space-y-4"
            onInputCapture={() => {
              if (!entered.current) {
                entered.current = true;
                track("quote_input");
              }
            }}
            onInvalidCapture={() => validation()}
          >
            <ol className="quote-stepper" aria-label="Request progress">
              {["Project", "Contact", "Review"].map((label, index) => (
                <li
                  key={label}
                  aria-current={step === index ? "step" : undefined}
                >
                  <span>{index + 1}</span>
                  {label}
                </li>
              ))}
            </ol>
            <p className="sr-only" role="status">
              Step {step + 1} of 3
            </p>
            <h3
              ref={stepHeading}
              tabIndex={-1}
              className="text-lg font-semibold outline-none"
            >
              {
                [
                  "Your installation project",
                  "Your contact details",
                  "Review and send",
                ][step]
              }
            </h3>
            <fieldset disabled={submitting} className="space-y-4">
              <legend className="sr-only">
                Your contact and installation details. Fields marked with an
                asterisk are required.
              </legend>
              <div className="sr-only" aria-hidden="true">
                <label>
                  Leave this blank
                  <input
                    name="website_url"
                    tabIndex={-1}
                    autoComplete="off"
                    value={fields.website_url}
                    onChange={(e) => field("website_url", e.target.value)}
                  />
                </label>
              </div>
              <fieldset
                data-step="0"
                hidden={step !== 0}
                disabled={submitting || step !== 0}
                className="space-y-4"
              >
                <legend className="sr-only">Project details</legend>
                {!installer && (
                  <div>
                    <label
                      htmlFor={prefix + "-zip"}
                      className="block text-sm font-medium text-gray-800 mb-1"
                    >
                      Your ZIP code *
                    </label>
                    <input
                      id={prefix + "-zip"}
                      name="zip_code"
                      className="input-field w-full"
                      inputMode="numeric"
                      autoComplete="postal-code"
                      pattern="[0-9]{5}"
                      maxLength={5}
                      required
                      value={fields.zip_code}
                      onChange={(e) => field("zip_code", e.target.value)}
                    />
                  </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {input(
                    "vehicle_year",
                    "Vehicle year (1990–" +
                      (new Date().getFullYear() + 1) +
                      ")",
                    { minLength: 4, maxLength: 4, placeholder: "2024" },
                  )}
                  {input("vehicle_make", "Make", {
                    minLength: 2,
                    maxLength: 40,
                    placeholder: "Dodge",
                  })}
                  {input("vehicle_model", "Model", {
                    minLength: 1,
                    maxLength: 60,
                    placeholder: "Charger",
                  })}
                </div>
                <div>
                  <label
                    htmlFor={prefix + "-service"}
                    className="block text-sm font-medium text-gray-800 mb-1"
                  >
                    Installation service *
                  </label>
                  <select
                    id={prefix + "-service"}
                    name="service"
                    required
                    className="input-field w-full"
                    value={fields.service}
                    onChange={(e) => field("service", e.target.value)}
                  >
                    <option value="">Choose a service</option>
                    {QUOTE_SERVICES.map((service) => (
                      <option key={service.id} value={service.id}>
                        {service.label}
                      </option>
                    ))}
                  </select>
                  {!installer && fields.service === "other" && (
                    <p className="text-sm text-gray-600 mt-2">
                      This request will need review; we will not automatically
                      send it to shops with unrelated services.
                    </p>
                  )}
                </div>
                {input("what_needed", "Parts or work needed", {
                  minLength: 1,
                  maxLength: 80,
                  placeholder: "For example: install a rear diffuser",
                })}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor={prefix + "-timeline"}
                      className="block text-sm font-medium text-gray-800 mb-1"
                    >
                      Timeline (optional)
                    </label>
                    <select
                      id={prefix + "-timeline"}
                      className="input-field w-full"
                      value={fields.install_timeline}
                      onChange={(e) =>
                        field("install_timeline", e.target.value)
                      }
                    >
                      <option value="">Choose a timeline</option>
                      {[
                        "As soon as available",
                        "2–4 weeks",
                        "1–3 months",
                        "Researching options",
                      ].map((value) => (
                        <option key={value}>{value}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label
                      htmlFor={prefix + "-budget"}
                      className="block text-sm font-medium text-gray-800 mb-1"
                    >
                      Budget (optional)
                    </label>
                    <select
                      id={prefix + "-budget"}
                      className="input-field w-full"
                      value={fields.budget_range}
                      onChange={(e) => field("budget_range", e.target.value)}
                    >
                      <option value="">Choose a range</option>
                      {[
                        "Under $1,000",
                        "$1,000–$2,500",
                        "$2,500–$5,000",
                        "$5,000+",
                        "Not sure",
                      ].map((value) => (
                        <option key={value}>{value}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <div>
                  <label
                    htmlFor={prefix + "-project-detail"}
                    className="block text-sm font-medium text-gray-800 mb-1"
                  >
                    {fields.service === "wheels-tires"
                      ? "Tire/wheel size and parts already owned (optional)"
                      : fields.service === "body-kits" ||
                          fields.service === "paint-bodywork"
                        ? "Part or product link, test fitting and paint needs (optional)"
                        : fields.service === "ppf" ||
                            fields.service === "vinyl-wrap"
                          ? "Desired coverage, finish and existing film (optional)"
                          : "Project requirements (optional)"}
                  </label>
                  <textarea
                    id={prefix + "-project-detail"}
                    maxLength={250}
                    className="input-field w-full"
                    value={fields.project_detail}
                    onChange={(e) => field("project_detail", e.target.value)}
                  />
                </div>
                <details className="my-4">
                  <summary className="font-semibold cursor-pointer">
                    Add product and installation details
                  </summary>
                  <ProjectBriefFields
                    value={brief}
                    onChange={setBrief}
                    service={fields.service}
                  />
                </details>
                <div>
                  <label
                    htmlFor={prefix + "-notes"}
                    className="block text-sm font-medium text-gray-800 mb-1"
                  >
                    Additional details (optional)
                  </label>
                  <textarea
                    id={prefix + "-notes"}
                    className="input-field w-full min-h-24"
                    maxLength={
                      fields.project_detail
                        ? Math.max(0, 480 - fields.project_detail.length)
                        : 500
                    }
                    value={fields.additional_notes}
                    onChange={(e) => field("additional_notes", e.target.value)}
                  />
                </div>
              </fieldset>
              <fieldset
                data-step="1"
                hidden={step !== 1}
                disabled={submitting || step !== 1}
                className="space-y-4"
              >
                <legend className="sr-only">Contact details</legend>
                {input("customer_name", "Your name", {
                  minLength: 2,
                  maxLength: 80,
                  autoComplete: "name",
                })}
                {input("customer_email", "Email", {
                  type: "email",
                  minLength: 5,
                  maxLength: 255,
                  autoComplete: "email",
                })}
                {input("customer_phone", "Phone", {
                  type: "tel",
                  minLength: 10,
                  maxLength: 30,
                  autoComplete: "tel",
                })}
                <p className="text-sm text-gray-600">
                  Your contact details are used to handle this installation
                  request.
                </p>
              </fieldset>
              <fieldset
                data-step="2"
                hidden={step !== 2}
                disabled={submitting || step !== 2}
                className="space-y-4"
              >
                <legend className="sr-only">Review and permission</legend>
                <div className="rounded-lg bg-gray-50 border p-4 space-y-2 text-sm break-words">
                  <p>
                    <strong>Vehicle:</strong> {fields.vehicle_year}{" "}
                    {fields.vehicle_make} {fields.vehicle_model}
                  </p>
                  <p>
                    <strong>Service:</strong>{" "}
                    {QUOTE_SERVICES.find((s) => s.id === fields.service)?.label}
                  </p>
                  <p>
                    <strong>Work requested:</strong> {fields.what_needed}
                  </p>
                  {!installer && (
                    <p>
                      <strong>ZIP:</strong> {fields.zip_code}
                    </p>
                  )}
                  <p>
                    <strong>Contact:</strong> {fields.customer_name} ·{" "}
                    {fields.customer_email} · {fields.customer_phone}
                  </p>
                  {fields.install_timeline && (
                    <p>
                      <strong>Timeline:</strong> {fields.install_timeline}
                    </p>
                  )}
                  {fields.budget_range && (
                    <p>
                      <strong>Budget:</strong> {fields.budget_range}
                    </p>
                  )}
                  {fields.project_detail && (
                    <p>
                      <strong>Project details:</strong> {fields.project_detail}
                    </p>
                  )}
                  {fields.additional_notes && (
                    <p>
                      <strong>Additional details:</strong>{" "}
                      {fields.additional_notes}
                    </p>
                  )}
                  {Object.entries(brief)
                    .filter(([, v]) => v)
                    .map(([k, v]) => (
                      <p key={k}>
                        <strong>{k.replaceAll("_", " ")}:</strong> {v}
                      </p>
                    ))}
                </div>
                <label
                  htmlFor={prefix + "-consent"}
                  className="flex gap-3 items-start text-sm text-gray-800 rounded-xl border border-gray-200 p-3"
                >
                  <input
                    id={prefix + "-consent"}
                    type="checkbox"
                    required
                    className="mt-1 w-5 h-5 shrink-0 accent-red-700"
                    checked={fields.sharing_consent}
                    onChange={(e) => field("sharing_consent", e.target.checked)}
                  />
                  <span>
                    {installer ? (
                      <>
                        I want Vicrez to share these details with{" "}
                        {installer.business_name} so the shop can contact me
                        about this installation.
                      </>
                    ) : (
                      <>
                        I want Vicrez to share these details with up to three
                        eligible nearby shops matching my selected service, so
                        they can contact me about this installation.
                      </>
                    )}
                  </span>
                </label>
                {isOpen && step === 2 && (
                  <QuoteVerification
                    key={verificationAttempt}
                    onToken={setCaptchaToken}
                  />
                )}
              </fieldset>
            </fieldset>
            {error && (
              <div
                ref={notice}
                role="alert"
                tabIndex={-1}
                className="text-sm text-red-800 bg-red-50 p-3 rounded-lg outline-none"
              >
                {error}
              </div>
            )}
            {changed && (
              <button
                type="button"
                className="btn-secondary w-full"
                onClick={() => newRequest(true)}
              >
                Start a separate request with these details
              </button>
            )}
            {step > 0 && (
              <button
                type="button"
                disabled={submitting}
                className="btn-secondary w-full"
                onClick={() => goStep(step - 1)}
              >
                Back
              </button>
            )}
            <button
              type="submit"
              disabled={submitting || changed}
              className="btn-primary w-full disabled:opacity-60"
            >
              {submitting
                ? "Saving your request…"
                : step === 0
                  ? "Continue to contact details"
                  : step === 1
                    ? "Review request"
                    : "Send installation request"}
            </button>
            <p className="text-xs text-gray-600">
              For vehicles outside the supported year range, contact the shop
              directly. Submitting is a request for contact, not a booking or an
              installed-price quote. Required contact details are used to handle
              this request.
            </p>
          </form>
        </>
      )}
    </AccessibleDialog>
  );
}

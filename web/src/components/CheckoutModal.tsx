import { useEffect, useRef, useState } from "react";
import { ApiCallError, createBillingCheckout } from "../api";
import type { BillingPlanId, BillingPlansResponse } from "../types";

export interface CheckoutModalProps {
  open: boolean;
  plansData: BillingPlansResponse | null;
  onClose: () => void;
}

const DEFAULT_VERTICALS = ["HVAC", "Plumbing", "Dental", "Legal", "Other"];

export function CheckoutModal({ open, plansData, onClose }: CheckoutModalProps) {
  const [plan, setPlan] = useState<BillingPlanId>("monthly");
  const [vertical, setVertical] = useState("HVAC");
  const [businessName, setBusinessName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const businessInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    const id = window.setTimeout(() => businessInputRef.current?.focus(), 40);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(id);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, submitting, onClose]);

  if (!open) return null;

  const verticals = plansData?.verticals?.length ? plansData.verticals : DEFAULT_VERTICALS;
  const billingEnabled = plansData ? plansData.enabled : true;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmedBiz = businessName.trim();
    const trimmedEmail = email.trim();
    const trimmedPhone = phone.trim();
    if (trimmedBiz.length < 2) {
      setError("Enter your business name (at least 2 characters).");
      businessInputRef.current?.focus();
      return;
    }
    if (trimmedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setError("Enter a valid work email address.");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const res = await createBillingCheckout({
        plan,
        businessName: trimmedBiz,
        vertical,
        ...(trimmedEmail ? { email: trimmedEmail } : {}),
        ...(trimmedPhone ? { phone: trimmedPhone } : {}),
      });
      window.location.assign(res.url);
    } catch (err) {
      setSubmitting(false);
      if (err instanceof ApiCallError) {
        setError(err.info.message ?? "Could not open Stripe Checkout. Please try again.");
      } else {
        setError(err instanceof Error ? err.message : "Could not open Stripe Checkout.");
      }
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="checkout-modal-title"
        data-testid="checkout-modal"
      >
        <div className="modal-head">
          <div>
            <div className="modal-eyebrow">Deploy RingZero on your business line</div>
            <h2 id="checkout-modal-title" className="modal-title">
              Never miss an $8,000 call again.
            </h2>
          </div>
          <button
            type="button"
            className="modal-close"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close checkout dialog"
          >
            ✕
          </button>
        </div>

        <form className="modal-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="plan-grid" role="radiogroup" aria-label="Billing plan">
            <button
              type="button"
              role="radio"
              aria-checked={plan === "monthly"}
              className={"plan-option" + (plan === "monthly" ? " is-selected" : "")}
              onClick={() => setPlan("monthly")}
              disabled={submitting}
            >
              <div className="plan-top">
                <span className="plan-name">Monthly</span>
                <span className="plan-tag">Cancel anytime</span>
              </div>
              <div className="plan-price">
                $299<span className="plan-unit">/mo</span>
              </div>
              <div className="plan-desc">24/7 first-ring answering, live calendar booking &amp; SMS alerts.</div>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={plan === "annual"}
              className={"plan-option" + (plan === "annual" ? " is-selected" : "")}
              onClick={() => setPlan("annual")}
              disabled={submitting}
            >
              <div className="plan-top">
                <span className="plan-name">Annual</span>
                <span className="plan-badge">Save $598</span>
              </div>
              <div className="plan-price">
                $2,990<span className="plan-unit">/yr</span>
              </div>
              <div className="plan-desc">2 months free ($249/mo effective) + priority line onboarding.</div>
            </button>
          </div>

          <div className="field">
            <span className="field-label">Service vertical</span>
            <div className="vertical-row">
              {verticals.map((v) => (
                <button
                  key={v}
                  type="button"
                  className={"vertical-chip" + (vertical === v ? " is-selected" : "")}
                  onClick={() => setVertical(v)}
                  disabled={submitting}
                >
                  {v}
                </button>
              ))}
            </div>
          </div>

          <label className="field">
            <span className="field-label">
              Business name <span className="field-req">*</span>
            </span>
            <input
              ref={businessInputRef}
              type="text"
              required
              minLength={2}
              maxLength={120}
              value={businessName}
              onChange={(e) => setBusinessName(e.target.value)}
              placeholder="e.g. Apex Air & Heat"
              disabled={submitting}
              data-testid="checkout-business-name"
            />
          </label>

          <div className="field-row">
            <label className="field">
              <span className="field-label">Work email</span>
              <input
                type="email"
                maxLength={254}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="owner@yourbusiness.com"
                disabled={submitting}
                data-testid="checkout-email"
              />
            </label>

            <label className="field">
              <span className="field-label">Business phone line</span>
              <input
                type="tel"
                maxLength={40}
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="(512) 555-0199"
                disabled={submitting}
                data-testid="checkout-phone"
              />
            </label>
          </div>

          {error && (
            <div className="banner banner-bad" role="alert">
              {error}
            </div>
          )}

          <div className="modal-actions">
            <button
              type="submit"
              className="cta-primary cta-block"
              disabled={submitting || !billingEnabled}
              data-testid="checkout-submit"
            >
              {submitting
                ? "Opening Stripe Checkout…"
                : plan === "annual"
                  ? "Continue to Stripe · $2,990/yr →"
                  : "Continue to Stripe · $299/mo →"}
            </button>
            <div className="modal-trust">
              Secured by Stripe · Instant receipt · Dedicated local number or call forwarding included
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

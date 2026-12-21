/**
 * RingZero commercial Stripe billing (subscription mode) + Web Crypto webhook verification.
 *
 * Designed for Cloudflare Pages Functions (Web Crypto only, zero Node built-ins) and unit-testable
 * under Vitest / Node 20+. Fail-closed: without STRIPE_SECRET_KEY no checkout session is ever
 * minted; without STRIPE_WEBHOOK_SECRET every webhook call returns HTTP 400.
 */

export type PlanId = "monthly" | "annual";

export interface RingZeroPlan {
  id: PlanId;
  name: string;
  priceUsd: number;
  amountCents: number;
  interval: "month" | "year";
  badge?: string;
  summary: string;
  features: readonly string[];
}

export const RINGZERO_PLANS: readonly RingZeroPlan[] = [
  {
    id: "monthly",
    name: "RingZero AI Receptionist — Monthly",
    priceUsd: 299,
    amountCents: 29900,
    interval: "month",
    summary: "24/7 first-ring AI front desk for local service businesses. Cancel anytime.",
    features: [
      "Answers every call on the first ring — 24/7/365",
      "Qualifies callers & books jobs onto your live calendar",
      "Instant SMS appointment confirmations",
      "Dedicated local number or forward your existing business line",
    ],
  },
  {
    id: "annual",
    name: "RingZero AI Receptionist — Annual",
    priceUsd: 2990,
    amountCents: 299000,
    interval: "year",
    badge: "Save $598 · 2 months free",
    summary: "Full 24/7 AI front desk billed annually — equivalent to $249/mo.",
    features: [
      "Everything in Monthly, plus priority onboarding",
      "Custom greeting & script tuned to your service area",
      "2 months free ($598 annual savings)",
      "Dedicated local number or forward your existing business line",
    ],
  },
] as const;

export const RINGZERO_VERTICALS = ["HVAC", "Plumbing", "Dental", "Legal", "Other"] as const;
export type Vertical = (typeof RINGZERO_VERTICALS)[number];

export interface CheckoutInput {
  plan: PlanId;
  businessName: string;
  vertical: Vertical;
  email?: string;
  phone?: string;
}

export interface SubscriberRecord {
  id: string;
  sessionId?: string;
  customerId?: string;
  subscriptionId?: string;
  email?: string;
  businessName?: string;
  vertical?: string;
  phone?: string;
  plan?: string;
  status: string;
  amountTotal?: number;
  currency?: string;
  updatedAt: string;
}

export interface SubscriberStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export class BillingError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code = "billing_error") {
    super(message);
    this.name = "BillingError";
    this.status = status;
    this.code = code;
  }
}

export function planById(id: string): RingZeroPlan | null {
  return RINGZERO_PLANS.find((p) => p.id === id) ?? null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateCheckoutInput(
  raw: unknown,
): { ok: true; value: CheckoutInput } | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "Request body must be a JSON object." };
  }
  const body = raw as Record<string, unknown>;
  const planRaw = typeof body.plan === "string" ? body.plan.trim().toLowerCase() : "monthly";
  if (planRaw !== "monthly" && planRaw !== "annual") {
    return { ok: false, message: "plan must be 'monthly' or 'annual'." };
  }
  const businessName = typeof body.businessName === "string" ? body.businessName.trim() : "";
  if (businessName.length < 2 || businessName.length > 120) {
    return { ok: false, message: "businessName must be between 2 and 120 characters." };
  }
  const verticalRaw = typeof body.vertical === "string" ? body.vertical.trim() : "HVAC";
  const matchedVertical =
    RINGZERO_VERTICALS.find((v) => v.toLowerCase() === verticalRaw.toLowerCase()) ?? "Other";

  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (email.length > 0 && (!EMAIL_RE.test(email) || email.length > 254)) {
    return { ok: false, message: "email must be a valid email address." };
  }

  const phone = typeof body.phone === "string" ? body.phone.trim() : "";
  if (phone.length > 40) {
    return { ok: false, message: "phone must be at most 40 characters." };
  }

  return {
    ok: true,
    value: {
      plan: planRaw,
      businessName,
      vertical: matchedVertical,
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
    },
  };
}

export async function createCheckoutSession(params: {
  stripeSecretKey: string;
  input: CheckoutInput;
  priceId?: string;
  successUrl: string;
  cancelUrl: string;
  fetchImpl?: typeof fetch;
}): Promise<{ id: string; url: string; plan: PlanId; amountCents: number; interval: "month" | "year" }> {
  const plan = planById(params.input.plan);
  if (!plan) throw new BillingError("Unsupported billing plan.", 400, "invalid_plan");

  const form = new URLSearchParams({
    mode: "subscription",
    "line_items[0][quantity]": "1",
    allow_promotion_codes: "true",
    "phone_number_collection[enabled]": "true",
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
    "metadata[app]": "ringzero",
    "metadata[plan]": plan.id,
    "metadata[business_name]": params.input.businessName,
    "metadata[vertical]": params.input.vertical,
    "subscription_data[metadata][app]": "ringzero",
    "subscription_data[metadata][plan]": plan.id,
    "subscription_data[metadata][business_name]": params.input.businessName,
    "subscription_data[metadata][vertical]": params.input.vertical,
  });

  if (params.priceId && params.priceId.startsWith("price_")) {
    form.set("line_items[0][price]", params.priceId);
  } else {
    form.set("line_items[0][price_data][currency]", "usd");
    form.set("line_items[0][price_data][unit_amount]", String(plan.amountCents));
    form.set("line_items[0][price_data][recurring][interval]", plan.interval);
    form.set("line_items[0][price_data][product_data][name]", plan.name);
    form.set("line_items[0][price_data][product_data][description]", plan.summary);
  }

  if (params.input.email) {
    form.set("customer_email", params.input.email);
    form.set("metadata[email]", params.input.email);
    form.set("subscription_data[metadata][email]", params.input.email);
  }
  if (params.input.phone) {
    form.set("metadata[phone]", params.input.phone);
    form.set("subscription_data[metadata][phone]", params.input.phone);
  }

  const doFetch = params.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await doFetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${params.stripeSecretKey}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
  } catch {
    throw new BillingError("Could not reach payment provider. No charge was made.", 502, "stripe_network_error");
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new BillingError("Payment provider refused the checkout request. No charge was made.", 502, "stripe_error");
  }

  const session = (await response.json()) as { id?: unknown; url?: unknown };
  if (typeof session.id !== "string" || typeof session.url !== "string" || !session.id || !session.url) {
    throw new BillingError("Payment provider returned an incomplete checkout session.", 502, "stripe_incomplete");
  }

  return {
    id: session.id,
    url: session.url,
    plan: plan.id,
    amountCents: plan.amountCents,
    interval: plan.interval,
  };
}

// ---------------------------------------------------------------------------
// Stripe webhook signature verification (pure Web Crypto HMAC-SHA256)
// ---------------------------------------------------------------------------

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function signStripePayload(
  timestamp: string,
  rawBody: string,
  secret: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${rawBody}`));
  return Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  secret: string | undefined,
  toleranceSeconds = 300,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (!secret || !header) return false;
  const parts = header.split(",").map((part) => {
    const eq = part.indexOf("=");
    return eq === -1 ? [part.trim(), ""] : [part.slice(0, eq).trim(), part.slice(eq + 1).trim()];
  });
  const timestamp = parts.find(([name]) => name === "t")?.[1];
  const signatures = parts.filter(([name]) => name === "v1").map(([, val]) => val);
  if (!timestamp || !/^\d+$/.test(timestamp) || signatures.length === 0) return false;

  const age = Math.abs(nowMs / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > toleranceSeconds) return false;

  const expected = await signStripePayload(timestamp, rawBody, secret);
  for (const sig of signatures) {
    if (/^[0-9a-f]{64}$/i.test(sig) && constantTimeEqualHex(sig.toLowerCase(), expected)) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Webhook event persistence in Cloudflare KV DESK
// ---------------------------------------------------------------------------

export interface StripeWebhookEvent {
  id?: string;
  type?: string;
  data?: {
    object?: {
      id?: string;
      status?: string;
      payment_status?: string;
      customer?: string;
      subscription?: string;
      customer_email?: string;
      customer_details?: { email?: string; phone?: string; name?: string };
      amount_total?: number;
      amount_paid?: number;
      currency?: string;
      metadata?: Record<string, string | undefined>;
    };
  };
}

async function recordSubscriber(store: SubscriberStore, record: SubscriberRecord): Promise<void> {
  const serialized = JSON.stringify(record);
  if (record.subscriptionId) {
    await store.put("sub:id:" + record.subscriptionId, serialized);
  }
  if (record.sessionId) {
    await store.put("sub:session:" + record.sessionId, serialized);
  }
  if (!record.subscriptionId && !record.sessionId) {
    await store.put("sub:id:" + record.id, serialized);
  }

  // Keep a bounded recent subscribers index (up to 100 entries)
  try {
    const raw = await store.get("subs:recent");
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    const list = Array.isArray(parsed) ? (parsed as SubscriberRecord[]) : [];
    const next = [record, ...list.filter((s) => s.id !== record.id)].slice(0, 100);
    await store.put("subs:recent", JSON.stringify(next));
  } catch {
    // Index update is best-effort; primary keys already written.
  }
}

export async function processStripeWebhookEvent(
  event: StripeWebhookEvent,
  store: SubscriberStore,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const eventId = typeof event.id === "string" && event.id ? event.id : "";
  const eventType = typeof event.type === "string" ? event.type : "";
  const obj = event.data?.object;

  if (eventId) {
    const seen = await store.get("stripe:evt:" + eventId);
    if (seen) {
      return { status: 200, body: { ok: true, received: true, duplicate: true } };
    }
  }

  const nowIso = new Date().toISOString();
  let handled = false;
  let subscriberId: string | undefined;

  if (eventType === "checkout.session.completed" && obj) {
    const meta = obj.metadata ?? {};
    const subId = typeof obj.subscription === "string" ? obj.subscription : undefined;
    const sessId = typeof obj.id === "string" ? obj.id : undefined;
    const id = subId ?? sessId ?? eventId;
    const email = obj.customer_details?.email || obj.customer_email || meta.email;
    const phone = obj.customer_details?.phone || meta.phone;
    const record: SubscriberRecord = {
      id,
      ...(sessId ? { sessionId: sessId } : {}),
      ...(typeof obj.customer === "string" ? { customerId: obj.customer } : {}),
      ...(subId ? { subscriptionId: subId } : {}),
      ...(email ? { email } : {}),
      ...(meta.business_name ? { businessName: meta.business_name } : {}),
      ...(meta.vertical ? { vertical: meta.vertical } : {}),
      ...(phone ? { phone } : {}),
      ...(meta.plan ? { plan: meta.plan } : {}),
      status: obj.payment_status === "paid" || obj.payment_status === "no_payment_required" ? "active" : (obj.status ?? "pending"),
      ...(typeof obj.amount_total === "number" ? { amountTotal: obj.amount_total } : {}),
      ...(typeof obj.currency === "string" ? { currency: obj.currency } : {}),
      updatedAt: nowIso,
    };
    await recordSubscriber(store, record);
    handled = true;
    subscriberId = id;
  } else if (
    (eventType === "customer.subscription.created" ||
      eventType === "customer.subscription.updated" ||
      eventType === "customer.subscription.deleted") &&
    obj?.id
  ) {
    const meta = obj.metadata ?? {};
    const existingRaw = await store.get("sub:id:" + obj.id);
    const existing = existingRaw ? (JSON.parse(existingRaw) as Partial<SubscriberRecord>) : {};
    const record: SubscriberRecord = {
      ...existing,
      id: obj.id,
      subscriptionId: obj.id,
      ...(typeof obj.customer === "string" ? { customerId: obj.customer } : {}),
      ...(meta.business_name ? { businessName: meta.business_name } : {}),
      ...(meta.vertical ? { vertical: meta.vertical } : {}),
      ...(meta.email ? { email: meta.email } : {}),
      ...(meta.phone ? { phone: meta.phone } : {}),
      ...(meta.plan ? { plan: meta.plan } : {}),
      status: eventType === "customer.subscription.deleted" ? "canceled" : (obj.status ?? "active"),
      updatedAt: nowIso,
    };
    await recordSubscriber(store, record);
    handled = true;
    subscriberId = obj.id;
  } else if ((eventType === "invoice.paid" || eventType === "invoice.payment_failed") && obj) {
    const subId = typeof obj.subscription === "string" ? obj.subscription : undefined;
    if (subId) {
      const existingRaw = await store.get("sub:id:" + subId);
      const existing = existingRaw ? (JSON.parse(existingRaw) as Partial<SubscriberRecord>) : {};
      const record: SubscriberRecord = {
        ...existing,
        id: subId,
        subscriptionId: subId,
        ...(typeof obj.customer === "string" ? { customerId: obj.customer } : {}),
        ...(typeof obj.customer_email === "string" ? { email: obj.customer_email } : {}),
        status: eventType === "invoice.paid" ? "active" : "past_due",
        ...(typeof obj.amount_paid === "number" ? { amountTotal: obj.amount_paid } : {}),
        ...(typeof obj.currency === "string" ? { currency: obj.currency } : {}),
        updatedAt: nowIso,
      };
      await recordSubscriber(store, record);
      handled = true;
      subscriberId = subId;
    }
  }

  if (eventId) {
    await store.put("stripe:evt:" + eventId, nowIso);
  }

  return {
    status: 200,
    body: {
      ok: true,
      received: true,
      ...(handled ? { recorded: true, subscriberId } : { ignored: eventType || "unknown" }),
    },
  };
}

export interface Health {
  ok: boolean;
  service?: string;
  hasNexusKey: boolean;
  hasVoiceKey: boolean;
  voiceReady?: boolean;
  billing?: {
    configured: boolean;
    stripe: boolean;
    webhook: boolean;
    monthlyPriceUsd: number;
    annualPriceUsd: number;
  };
  telemetry?: {
    posthog: boolean;
    datadog: boolean;
  };
  model: string;
  voice: string;
  business?: { name: string; city: string };
}

export type BillingPlanId = "monthly" | "annual";

export interface BillingPlan {
  id: BillingPlanId;
  name: string;
  priceUsd: number;
  amountCents: number;
  interval: "month" | "year";
  badge?: string;
  summary: string;
  features: string[];
}

export interface BillingPlansResponse {
  ok: boolean;
  enabled: boolean;
  currency: string;
  plans: BillingPlan[];
  verticals: string[];
}

export interface CheckoutResponse {
  ok: boolean;
  id: string;
  url: string;
  plan: BillingPlanId;
  amountCents: number;
  interval: "month" | "year";
}

export interface Usage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
  ok: boolean;
  ms: number;
  at: string;
}

export interface Booking {
  id: string;
  slot: string;
  dateKey: string;
  dateLabel: string;
  createdAt: string;
  callerName?: string;
  phone?: string;
}

export interface TurnTimings {
  sttMs?: number;
  llmMs: number;
  ttsMs?: number;
  serverMs: number;
}

export interface CallRecord {
  id: string;
  startedAt: string;
  transcript: string;
  reply: string;
  servedModel: string;
  usage: Usage;
  timings: TurnTimings;
  toolCalls: ToolCall[];
  booking: Booking | null;
  sms: string | null;
  outcome: "booked" | "info";
  audioDurationSec?: number;
  error?: string;
}

export interface SlotState {
  slot: string;
  available: boolean;
}

export interface BusinessInfo {
  name: string;
  city: string;
  phone: string;
  timeZone: string;
  services: string[];
  slots: string[];
  monthlyPrice: number;
  avgJobValue: number;
  avgJobValueNote: string;
}

export interface Stats {
  bookedJobs: number;
  recoveredRevenue: number;
}

export interface StateResponse {
  ok: boolean;
  business: BusinessInfo;
  date: { dateKey: string; dateLabel: string };
  slots: SlotState[];
  bookings: Booking[];
  calls: CallRecord[];
  stats: Stats;
}

export interface TurnResponse {
  ok: boolean;
  call: CallRecord;
  audio: { base64: string; mime: string; durationSec: number | null } | null;
  stats: Stats;
  slots: SlotState[];
}

export interface SttResponse {
  ok: boolean;
  text: string;
  sttMs: number;
  durationSec: number | null;
}

export interface SttTokenResponse {
  ok: boolean;
  token: string;
  expiresIn: number;
  model: string;
  cartesiaVersion: string;
}

export interface ApiError {
  error: string;
  message?: string;
  resetsAt?: number | null;
  code?: string;
  status?: number;
}

export type Phase = "idle" | "listening" | "transcribing" | "thinking" | "speaking" | "done" | "error";

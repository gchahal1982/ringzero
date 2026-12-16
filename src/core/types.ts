// RingZero shared types (engine, CLI, Pages Functions, web).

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

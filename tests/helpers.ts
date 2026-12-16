import type { ChatMessage, LlmResult } from "../src/core/nexus.js";

/** Build a valid 24 kHz / 16-bit mono PCM WAV of the given duration. */
export function makeWav(seconds: number, sampleRate = 24000): Uint8Array {
  const dataSize = Math.round(seconds * sampleRate) * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const dv = new DataView(buf);
  const w = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  w(0, "RIFF");
  dv.setUint32(4, 36 + dataSize, true);
  w(8, "WAVE");
  w(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  w(36, "data");
  dv.setUint32(40, dataSize, true);
  return new Uint8Array(buf);
}

export interface StubReply {
  content: string;
  servedModel?: string;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
  ms?: number;
}

export function stubLlm(replies: StubReply[]): {
  llm: (messages: ChatMessage[]) => Promise<LlmResult>;
  requests: ChatMessage[][];
  callCount: () => number;
} {
  const requests: ChatMessage[][] = [];
  let i = 0;
  return {
    requests,
    callCount: () => i,
    llm: async (messages: ChatMessage[]) => {
      requests.push(messages);
      const r = replies[Math.min(i, replies.length - 1)]!;
      i++;
      return {
        content: r.content,
        servedModel: r.servedModel ?? "stub-served-model",
        usage: r.usage ?? { promptTokens: 300, completionTokens: 80, totalTokens: 380 },
        ms: r.ms ?? 5,
      };
    },
  };
}

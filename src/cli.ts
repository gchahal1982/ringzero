#!/usr/bin/env node
// RingZero CLI — run a live call turn (Nexus Auto + Prism Cartesia voice) and save evidence.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BUSINESS } from "./core/business.js";
import { runTurn } from "./core/desk.js";
import { MemoryStore } from "./core/memoryStore.js";
import { chatCompletion, NexusError } from "./core/nexus.js";
import { stt, tts, VoiceError } from "./core/voice.js";

const USAGE = [
  "RingZero CLI",
  '  ringzero call --text "My AC is out, can someone come today?" [--out evidence/runs]',
  "  ringzero call --audio recording.wav [--out evidence/runs] [--no-tts]",
  "  ringzero transcribe --audio recording.wav",
  "",
  "Env: FIREWORKS_API_KEY (Nexus Auto) and PRISM_API_KEY (Cartesia voice via Prism).",
].join("\n");

function audioMeta(path: string): { mime: string; filename: string } {
  const lower = path.toLowerCase();
  if (lower.endsWith(".webm")) return { mime: "audio/webm", filename: "recording.webm" };
  if (lower.endsWith(".mp3")) return { mime: "audio/mpeg", filename: "recording.mp3" };
  if (lower.endsWith(".ogg") || lower.endsWith(".opus")) return { mime: "audio/ogg", filename: "recording.ogg" };
  return { mime: "audio/wav", filename: "recording.wav" };
}

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      text: { type: "string" },
      audio: { type: "string" },
      out: { type: "string", default: "evidence/runs" },
      "no-tts": { type: "boolean", default: false },
    },
  });
  const cmd = positionals[0] ?? "call";
  if (cmd === "help" || cmd === "--help") {
    console.log(USAGE);
    return 0;
  }
  const nexusKey = process.env.FIREWORKS_API_KEY?.trim();
  const prismKey = process.env.PRISM_API_KEY?.trim();

  if (cmd === "transcribe") {
    const audioPath = values.audio;
    if (!audioPath) {
      console.error("transcribe needs --audio <file>");
      return 2;
    }
    if (!prismKey) {
      console.error("PRISM_API_KEY is not set");
      return 2;
    }
    const meta = audioMeta(audioPath);
    const bytes = new Uint8Array(readFileSync(audioPath));
    const r = await stt({ apiKey: prismKey }, bytes, meta.mime, meta.filename);
    console.log(JSON.stringify({ text: r.text, sttMs: r.ms, durationSec: r.durationSec ?? null }, null, 1));
    return 0;
  }
  if (cmd !== "call") {
    console.error(USAGE);
    return 2;
  }

  let transcript = (values.text ?? "").trim();
  let sttMs: number | undefined;
  if (!transcript) {
    const audioPath = values.audio;
    if (!audioPath) {
      console.error('give --text "..." or --audio <file>');
      return 2;
    }
    if (!prismKey) {
      console.error("PRISM_API_KEY is not set (needed for --audio STT)");
      return 2;
    }
    const meta = audioMeta(audioPath);
    const bytes = new Uint8Array(readFileSync(audioPath));
    const r = await stt({ apiKey: prismKey }, bytes, meta.mime, meta.filename);
    transcript = r.text;
    sttMs = r.ms;
  }
  if (!nexusKey) {
    console.error("FIREWORKS_API_KEY is not set");
    return 2;
  }

  const store = new MemoryStore();
  try {
    const result = await runTurn({
      transcript,
      ...(sttMs !== undefined ? { sttMs } : {}),
      deps: {
        llm: (messages) => chatCompletion({ apiKey: nexusKey, maxTokens: 900 }, messages),
        ...(prismKey && !values["no-tts"]
          ? {
              tts: async (text: string) => {
                const t = await tts({ apiKey: prismKey }, text);
                return {
                  wav: t.wav,
                  mime: t.mime,
                  ms: t.ms,
                  ...(t.durationSec !== undefined ? { durationSec: t.durationSec } : {}),
                };
              },
            }
          : {}),
        store,
      },
    });
    const rec = result.record;
    const lines = [
      "RingZero live call -> " + BUSINESS.name + " (" + BUSINESS.city + ")",
      'caller:  "' + rec.transcript + '"',
      'reply:   "' + rec.reply + '"',
      "served:  " + rec.servedModel + " (Nexus Auto) · tokens " + (rec.usage.totalTokens ?? "?"),
      "timings: llm " + rec.timings.llmMs + "ms" +
        (rec.timings.ttsMs !== undefined ? " · tts " + rec.timings.ttsMs + "ms" : "") +
        (rec.timings.sttMs !== undefined ? " · stt " + rec.timings.sttMs + "ms" : "") +
        " · server " + rec.timings.serverMs + "ms",
      "outcome: " + rec.outcome + (rec.booking ? " (" + rec.booking.slot + ")" : ""),
      ...rec.toolCalls.map((t) => "  tool " + t.name + " " + JSON.stringify(t.args) + " -> " + (t.ok ? "ok" : "fail") + " (" + t.ms + "ms)"),
      ...(rec.sms ? ["sms:     " + rec.sms] : []),
      ...(rec.error ? ["error:   " + rec.error] : []),
    ];
    console.log(lines.join("\n"));

    const outDir = values.out ?? "evidence/runs";
    if (outDir !== "none") {
      mkdirSync(outDir, { recursive: true });
      const stamp = rec.startedAt.replace(/[:.]/g, "-");
      const jsonPath = join(outDir, "call-" + stamp + "-" + rec.id.slice(0, 8) + ".json");
      writeFileSync(jsonPath, JSON.stringify(rec, null, 2) + "\n");
      let wavPath: string | undefined;
      if (result.audio) {
        wavPath = jsonPath.replace(/\.json$/, ".wav");
        writeFileSync(wavPath, result.audio.wav);
      }
      console.log("saved:   " + jsonPath + (wavPath ? " + " + wavPath : ""));
    }
    return 0;
  } catch (err) {
    if (err instanceof NexusError) {
      console.error(
        "Nexus Auto error (" + err.status + " " + err.code + "): " + err.message +
          (err.resetsAt ? " [resetsAt=" + err.resetsAt + "]" : ""),
      );
      return 3;
    }
    if (err instanceof VoiceError) {
      console.error("Voice error (" + err.status + " " + err.code + "): " + err.message);
      return 4;
    }
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });

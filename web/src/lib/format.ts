export function fmtMs(ms: number | undefined | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return Math.round(ms) + "ms";
  return (ms / 1000).toFixed(2) + "s";
}

export function fmtSeconds(ms: number | null | undefined): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return "—";
  return (ms / 1000).toFixed(2) + "s";
}

export function fmtClock(iso: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(new Date(iso));
  } catch {
    return "—";
  }
}

export function countdown(unixSeconds: number | null | undefined, nowMs: number = Date.now()): string {
  if (unixSeconds === undefined || unixSeconds === null) return "";
  const s = Math.max(0, Math.round(unixSeconds - nowMs / 1000));
  if (s <= 0) return "now";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return h + "h " + m + "m";
  if (m > 0) return m + "m " + (s % 60) + "s";
  return s + "s";
}

export function fmtResetTime(unixSeconds: number | null | undefined): string {
  if (unixSeconds === undefined || unixSeconds === null) return "";
  return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(new Date(unixSeconds * 1000));
}

export function shortModel(name: string): string {
  const clean = name.replace(/^accounts\/fireworks\/models\//, "");
  if (clean.length <= 40) return clean;
  return clean.slice(0, 39) + "…";
}

export function fmtUsd(n: number): string {
  return "$" + Math.round(n).toLocaleString("en-US");
}

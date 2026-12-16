import { describe, expect, it } from "vitest";
import { countdown, fmtMs, fmtSeconds, fmtUsd, shortModel } from "../lib/format";

describe("format", () => {
  it("formats milliseconds and seconds", () => {
    expect(fmtMs(420)).toBe("420ms");
    expect(fmtMs(1234)).toBe("1.23s");
    expect(fmtMs(undefined)).toBe("—");
    expect(fmtSeconds(932)).toBe("0.93s");
    expect(fmtSeconds(null)).toBe("—");
  });

  it("formats model names and money", () => {
    expect(shortModel("deepseek-v4p1-flash-1214-ultrafast")).toBe("deepseek-v4p1-flash-1214-ultrafast");
    expect(shortModel("accounts/fireworks/models/very-long-model-name-that-goes-on-and-on-forever")).toBe("very-long-model-name-that-goes-on-and-o…");
    expect(fmtUsd(8000)).toBe("$8,000");
  });

  it("counts down to a unix reset time", () => {
    expect(countdown(1000, 900 * 1000)).toBe("1m 40s");
    expect(countdown(1000, 1000 * 1000)).toBe("now");
    expect(countdown(null)).toBe("");
  });
});

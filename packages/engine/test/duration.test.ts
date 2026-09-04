import { describe, expect, it } from "vitest";
import { parseDuration, parseSince, EngineError } from "../src/index";

describe("parseDuration", () => {
  it("parses compact and spaced forms", () => {
    expect(parseDuration("5s")).toBe(5_000);
    expect(parseDuration("10m")).toBe(600_000);
    expect(parseDuration("1h")).toBe(3_600_000);
    expect(parseDuration("2 days")).toBe(172_800_000);
    expect(parseDuration("7 days")).toBe(604_800_000);
    expect(parseDuration("1 week")).toBe(604_800_000);
    expect(parseDuration("250ms")).toBe(250);
    expect(parseDuration("1.5h")).toBe(5_400_000);
  });

  it("passes through millisecond numbers", () => {
    expect(parseDuration(1234)).toBe(1234);
    expect(parseDuration(0)).toBe(0);
  });

  it("rejects garbage", () => {
    expect(() => parseDuration("soon")).toThrow(EngineError);
    expect(() => parseDuration("5 parsecs")).toThrow(EngineError);
    expect(() => parseDuration(-5)).toThrow(EngineError);
    expect(() => parseDuration(NaN)).toThrow(EngineError);
  });
});

describe("parseSince", () => {
  const now = Date.UTC(2026, 8, 1, 12, 0, 0);

  it("counts durations back from now", () => {
    expect(parseSince("24h", now)).toBe(now - 86_400_000);
    expect(parseSince("30s", now)).toBe(now - 30_000);
    expect(parseSince(5_000, now)).toBe(now - 5_000);
  });

  it("takes a Date as the instant itself", () => {
    const at = new Date(Date.UTC(2026, 7, 15));
    expect(parseSince(at, now)).toBe(at.getTime());
  });

  it("takes a datetime string as the instant itself", () => {
    expect(parseSince("2026-09-01T10:30:00Z", now)).toBe(Date.UTC(2026, 8, 1, 10, 30, 0));
    expect(parseSince("2026-08-15", now)).toBe(Date.UTC(2026, 7, 15));
    expect(parseSince("2026-09-01T08:00:00+02:00", now)).toBe(Date.UTC(2026, 8, 1, 6, 0, 0));
  });

  it("reads a string that parses as a duration as a duration", () => {
    expect(parseSince("2 days", now)).toBe(now - 172_800_000);
  });

  it("rejects garbage and invalid Dates", () => {
    expect(() => parseSince("soon", now)).toThrow(EngineError);
    expect(() => parseSince("2026-13-45", now)).toThrow(EngineError);
    expect(() => parseSince(new Date(NaN), now)).toThrow(EngineError);
  });
});

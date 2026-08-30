import { describe, expect, it } from "vitest";
import { parseDuration, EngineError } from "../src/index";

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

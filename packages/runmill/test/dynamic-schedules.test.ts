/**
 * Runtime schedule creation, updates, deletion, environment isolation, and
 * delivery of the stored payload.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { schedules } from "../src/index";
import { digests, sendDigest } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
  }
}

interface ClockStub {
  advanceClock(ms: number): Promise<void>;
}

// Use a unique environment because dynamic schedule state is environment-scoped.
const envName = `dynsched-${crypto.randomUUID().slice(0, 8)}`;
const testVars = () =>
  ({ ...(env as unknown as Record<string, unknown>), RUNMILL_ENV: envName }) as Record<
    string,
    unknown
  >;
const dynStub = (externalId: string) =>
  env.RUNMILL.get(
    env.RUNMILL.idFromName(`${envName}:schedule:send-digest::${externalId}`)
  ) as unknown as ClockStub;

describe("schedules.create/get/delete", () => {
  it("creates with upsert semantics and reports nextRunAt", async () => {
    const created = await schedules.create(sendDigest, {
      externalId: "u1",
      cron: "0 8 * * *",
      timezone: "Europe/Paris",
      payload: { userId: "u1" },
      env: testVars(),
    });
    expect(created.active).toBe(true);
    expect(created.taskId).toBe("send-digest");
    expect(created.nextRunAt!.getTime()).toBeGreaterThan(Date.now());

    // Reusing externalId updates the existing schedule.
    const updated = await schedules.create(sendDigest, {
      externalId: "u1",
      every: "30m",
      payload: { userId: "u1" },
      env: testVars(),
    });
    expect(updated.everyMs).toBe(30 * 60_000);
    expect(updated.cron).toBeUndefined();

    const got = await schedules.get(sendDigest, { externalId: "u1", env: testVars() });
    expect(got?.everyMs).toBe(30 * 60_000);
    expect(got?.nextRunAt).toBeInstanceOf(Date);
  });

  it("ticks enqueue the stored payload verbatim", async () => {
    await schedules.create(sendDigest, {
      externalId: "u2",
      every: "1h",
      payload: { userId: "u2" },
      env: testVars(),
    });
    const before = digests.length;
    await dynStub("u2").advanceClock(61 * 60_000);

    const deadline = Date.now() + 20_000;
    while (digests.length === before) {
      if (Date.now() > deadline) throw new Error("dynamic schedule never fired");
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(digests[digests.length - 1]).toBe("u2");
  });

  it("delete removes it outright; get reports it gone", async () => {
    await schedules.create(sendDigest, {
      externalId: "u3",
      every: "1h",
      payload: { userId: "u3" },
      env: testVars(),
    });
    expect(await schedules.delete(sendDigest, { externalId: "u3", env: testVars() })).toBe(true);
    expect(await schedules.get(sendDigest, { externalId: "u3", env: testVars() })).toBeUndefined();
    // Idempotent: deleting again (or a never-created id) is false, not an error.
    expect(await schedules.delete(sendDigest, { externalId: "u3", env: testVars() })).toBe(false);
    expect(await schedules.delete(sendDigest, { externalId: "ghost", env: testVars() })).toBe(false);
  });

  it("requires exactly one of cron/every", async () => {
    await expect(
      schedules.create(sendDigest, { externalId: "x", payload: { userId: "x" }, env: testVars() })
    ).rejects.toThrow(/exactly one/);
    await expect(
      schedules.create(sendDigest, {
        externalId: "x",
        cron: "0 8 * * *",
        every: "5m",
        payload: { userId: "x" },
        env: testVars(),
      })
    ).rejects.toThrow(/exactly one/);
  });
});

/**
 * Type-level checks for the helpers exported from `runmill/react`. The
 * assertions run as no-ops; `tsc --noEmit` is what enforces them.
 */
import { describe, expectTypeOf, it } from "vitest";
import type { OutputOf, PayloadOf } from "../src/react/index";
import type { sendReceipt, signup, introspect } from "./fixtures/worker";

describe("PayloadOf and OutputOf", () => {
  it("resolves a plain task handle's payload and output", () => {
    expectTypeOf<PayloadOf<typeof sendReceipt>>().toEqualTypeOf<{
      orderId: string;
      to: string;
    }>();
    expectTypeOf<OutputOf<typeof sendReceipt>>().toEqualTypeOf<{
      sent: boolean;
      to: string;
    }>();
  });

  it("resolves a void payload and an unknown handle", () => {
    expectTypeOf<PayloadOf<typeof introspect>>().toEqualTypeOf<void>();
    expectTypeOf<PayloadOf<{ notATask: true }>>().toEqualTypeOf<unknown>();
    expectTypeOf<OutputOf<{ notATask: true }>>().toEqualTypeOf<unknown>();
  });

  it("resolves a schema task to the schema input, not the parsed output", () => {
    // `plan` has a default, so the trigger side may omit it.
    const accepted: PayloadOf<typeof signup> = { email: "a@b.co" };
    void accepted;
    // @ts-expect-error "enterprise" is not one of the schema's plans
    const rejected: PayloadOf<typeof signup> = { email: "a@b.co", plan: "enterprise" };
    void rejected;
    // The task body, and therefore the output, sees the parsed value.
    expectTypeOf<OutputOf<typeof signup>>().toEqualTypeOf<{
      email: string;
      plan: "free" | "pro";
    }>();
  });
});

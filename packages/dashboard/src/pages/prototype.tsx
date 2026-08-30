/**
 * THROWAWAY PROTOTYPE ROUTE.
 *
 * Three variants of the redesigned dashboard (app shell, runs list, run detail,
 * metrics) live on this one route, switchable via `?variant=` and the floating
 * bar at the bottom. Variant A is the picked direction and the default. Every
 * variant runs on fabricated data from `src/prototype/fake-data.ts` and makes no
 * API calls.
 *
 * Query state comes from the app-wide nuqs adapter in `app.tsx`; this route
 * mounts no adapter of its own, because nesting two providers gives the inner
 * one no way to see the outer one's pending updates. Delete the whole
 * `src/prototype` folder and this file once the winner is folded into the real
 * pages.
 */
import { PrototypeSwitcher, usePrototypeVariant } from "@/prototype/prototype-switcher";
import { PrototypeVariantA } from "@/prototype/prototype-variant-a";
import { PrototypeVariantB } from "@/prototype/prototype-variant-b";
import { PrototypeVariantC } from "@/prototype/prototype-variant-c";

export function PrototypePage() {
  const [variant, setVariant] = usePrototypeVariant();

  return (
    <>
      {variant === "A" && <PrototypeVariantA />}
      {variant === "B" && <PrototypeVariantB />}
      {variant === "C" && <PrototypeVariantC />}
      <PrototypeSwitcher variant={variant} onChange={setVariant} />
    </>
  );
}

/**
 * THROWAWAY PROTOTYPE switcher. Floating bottom-center pill that cycles the
 * `?variant=` search param. Deliberately loud so it never reads as part of the
 * design under evaluation, and compiled out of production builds.
 */
import { ChevronLeft, ChevronRight, FlaskConical } from "lucide-react";
import { parseAsString, useQueryState } from "nuqs";
import { useEffect } from "react";

export const PROTOTYPE_VARIANTS: { key: string; name: string }[] = [
  { key: "A", name: "Trace-first split" },
  { key: "B", name: "Ops console" },
  { key: "C", name: "Timeline-first" },
];

const FALLBACK_VARIANT = { key: "A", name: "Trace-first split" };

function variantAt(index: number): { key: string; name: string } {
  return PROTOTYPE_VARIANTS[index] ?? FALLBACK_VARIANT;
}

export function usePrototypeVariant(): [string, (key: string) => void] {
  // The variant always stays in the URL, so a shared link is unambiguous.
  const [raw, setRaw] = useQueryState(
    "variant",
    parseAsString.withDefault("A").withOptions({ history: "push", clearOnDefault: false })
  );
  const upper = raw.toUpperCase();
  const variant = PROTOTYPE_VARIANTS.some((v) => v.key === upper) ? upper : "A";

  return [variant, (key: string) => void setRaw(key)];
}

function shouldIgnoreArrows(): boolean {
  // An open dropdown, dialog or command palette owns the arrow keys.
  if (document.querySelector("[data-radix-popper-content-wrapper]") !== null) return true;
  if (document.querySelector("[role='dialog']") !== null) return true;

  const el = document.activeElement;
  if (el === null) return false;
  const tag = el.tagName.toLowerCase();
  return (
    tag === "input" ||
    tag === "textarea" ||
    tag === "select" ||
    (el as HTMLElement).isContentEditable === true
  );
}

export function PrototypeSwitcher({
  variant,
  onChange,
}: {
  variant: string;
  onChange: (key: string) => void;
}) {
  const index = Math.max(
    0,
    PROTOTYPE_VARIANTS.findIndex((v) => v.key === variant)
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (shouldIgnoreArrows()) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      const delta = e.key === "ArrowRight" ? 1 : -1;
      const next = (index + delta + PROTOTYPE_VARIANTS.length) % PROTOTYPE_VARIANTS.length;
      onChange(variantAt(next).key);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, onChange]);

  if (import.meta.env.PROD) return null;

  const step = (delta: number) => {
    const next = (index + delta + PROTOTYPE_VARIANTS.length) % PROTOTYPE_VARIANTS.length;
    onChange(variantAt(next).key);
  };

  const current = variantAt(index);

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-[100] flex justify-center">
      <div className="pointer-events-auto flex items-center gap-1 rounded-full border border-fuchsia-400/60 bg-fuchsia-950 px-1.5 py-1 text-fuchsia-50 shadow-[0_8px_30px_rgba(0,0,0,0.45)]">
        <button
          type="button"
          onClick={() => step(-1)}
          aria-label="Previous variant"
          className="flex h-7 w-7 items-center justify-center rounded-full hover:bg-fuchsia-800"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        <span className="flex items-center gap-2 px-2 text-xs font-medium whitespace-nowrap">
          <FlaskConical className="h-3.5 w-3.5 text-fuchsia-300" />
          <span className="font-mono">{current.key}</span>
          <span className="text-fuchsia-200">{current.name}</span>
          <span className="hidden text-[10px] text-fuchsia-400 sm:inline">
            arrow keys to cycle
          </span>
        </span>
        <button
          type="button"
          onClick={() => step(1)}
          aria-label="Next variant"
          className="flex h-7 w-7 items-center justify-center rounded-full hover:bg-fuchsia-800"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

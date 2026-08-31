import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * A single key cap, sized to sit inline with 10px and 11px text.
 *
 * A device with no keyboard is not told which key to press: the cap is hidden
 * on coarse pointers rather than on narrow widths, because a small window on a
 * laptop still has the keyboard the hint is about. Everything a cap advertises
 * is also reachable by tapping, so nothing is lost when it goes.
 */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        "hidden h-4 min-w-4 items-center justify-center border border-border px-1 font-mono text-[10px] leading-none text-muted-foreground fine:inline-flex",
        className
      )}
    >
      {children}
    </kbd>
  );
}

/**
 * A key cap and what it does, for the hints footer and inline affordances.
 * The whole pair goes on a touch device, not just the cap, since the label
 * alone would read as a floating word.
 */
export function KeyHint({
  keys,
  label,
  className,
}: {
  keys: string;
  label: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "hidden items-center gap-1 text-[10px] text-muted-foreground fine:flex",
        className
      )}
    >
      <Kbd>{keys}</Kbd>
      <span className="truncate">{label}</span>
    </span>
  );
}

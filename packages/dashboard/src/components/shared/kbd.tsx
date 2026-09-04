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

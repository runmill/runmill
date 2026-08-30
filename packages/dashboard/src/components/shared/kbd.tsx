import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** A single key cap, sized to sit inline with 10px and 11px text. */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        "inline-flex h-4 min-w-4 items-center justify-center border border-border px-1 font-mono text-[10px] leading-none text-muted-foreground",
        className
      )}
    >
      {children}
    </kbd>
  );
}

/** A key cap and what it does, for the hints footer and inline affordances. */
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
    <span className={cn("flex items-center gap-1 text-[10px] text-muted-foreground", className)}>
      <Kbd>{keys}</Kbd>
      <span className="truncate">{label}</span>
    </span>
  );
}

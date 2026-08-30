/**
 * A paired p50 and p95 bar for one row of a duration table.
 *
 * Both bars start at zero and share the scale the caller passes, so bar
 * lengths compare across rows. The bars are the shape of the comparison only:
 * the row prints both numbers next to them, which is what a reader quotes.
 */
import { cn, formatDuration } from "@/lib/utils";

export function LatencyBars({
  p50,
  p95,
  max,
  className,
}: {
  /** Median duration in ms. Undefined when the task had no sampled run. */
  p50?: number;
  p95?: number;
  /** Longest p95 in the table, the top of the shared scale. */
  max: number;
  className?: string;
}) {
  const width = (value: number | undefined) =>
    value === undefined || max <= 0 ? 0 : Math.min(100, (value / max) * 100);

  return (
    <div className={cn("space-y-0.5", className)}>
      <div className="h-1.5 w-full bg-muted" title={p50 === undefined ? "p50 not sampled" : `p50 ${formatDuration(p50)}`}>
        <div className="h-full bg-status-active" style={{ width: `${width(p50)}%` }} />
      </div>
      <div className="h-1.5 w-full bg-muted" title={p95 === undefined ? "p95 not sampled" : `p95 ${formatDuration(p95)}`}>
        <div className="h-full bg-status-warning" style={{ width: `${width(p95)}%` }} />
      </div>
    </div>
  );
}

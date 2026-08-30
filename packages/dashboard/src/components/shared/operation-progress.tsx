/**
 * One long-running operation's progress, shared by the batch detail page and
 * the bulk action detail page.
 *
 * Both screens describe the same thing in different words: a fixed set of
 * members, a growing set of outcomes, and a remainder that has not happened
 * yet. So both get the same reading: one segmented bar over the total, one
 * count per outcome, and an explicit remainder. A caller names its own
 * segments, because "succeeded, failed, canceled" and "done, skipped, failed"
 * are the vocabularies of the two operations and neither should be bent into
 * the other's.
 *
 * The remainder is drawn from `total` minus the segments rather than passed in,
 * so a bar can never claim more progress than the denominator allows, even
 * while counters are arriving from a live poll one read behind each other.
 */
import { cn } from "@/lib/utils";

export interface ProgressSegment {
  /** Stable key, and the machine name of the outcome. */
  key: string;
  /** What to call it in the legend and the bar's accessible label. */
  label: string;
  count: number;
  /** Background utility class for the bar segment and the legend swatch. */
  className: string;
}

const format = (n: number) => n.toLocaleString("en-US");

/**
 * Total is the denominator: the members a batch holds, or the targets an action
 * resolved. It may be zero, for an action that matched nothing or a batch still
 * being streamed, and the bar then reads as empty rather than dividing by it.
 */
export function OperationProgress({
  total,
  segments,
  /** What the untouched remainder is called. */
  pendingLabel = "pending",
  /** True while the operation is still moving, which pulses the bar. */
  live = false,
  /** One line under the legend, for whatever the operation wants to add. */
  caption,
  className,
}: {
  total: number;
  segments: ProgressSegment[];
  pendingLabel?: string;
  live?: boolean;
  caption?: React.ReactNode;
  className?: string;
}) {
  const shown = segments.filter((segment) => segment.count > 0);
  const accounted = segments.reduce((sum, segment) => sum + segment.count, 0);
  const pending = Math.max(0, total - accounted);
  // Clamped so a counter that has run ahead of the denominator, which a live
  // poll can catch mid-write, never overflows the track.
  const width = (count: number) => (total <= 0 ? 0 : Math.min(100, (count / total) * 100));
  const percent = total <= 0 ? 0 : Math.min(100, Math.round((accounted / total) * 100));

  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <div className="flex items-baseline justify-between gap-4">
        <span className="font-mono text-xs tabular-nums">
          {format(Math.min(accounted, total))}
          <span className="text-muted-foreground"> of {format(total)}</span>
        </span>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">{percent}%</span>
      </div>

      <span
        className={cn("flex h-2 w-full overflow-hidden bg-muted", live && "animate-pulse")}
        role="img"
        aria-label={
          shown.length === 0
            ? `${format(total)} ${pendingLabel}`
            : [
                ...shown.map((segment) => `${format(segment.count)} ${segment.label.toLowerCase()}`),
                ...(pending > 0 ? [`${format(pending)} ${pendingLabel}`] : []),
              ].join(", ")
        }
      >
        {shown.map((segment) => (
          <span
            key={segment.key}
            className={cn("h-full", segment.className)}
            style={{ width: `${width(segment.count)}%` }}
            title={`${segment.label}: ${format(segment.count)}`}
          />
        ))}
      </span>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
        {segments.map((segment) => (
          <span key={segment.key} className="flex items-center gap-1.5">
            <span className={cn("h-2 w-2 shrink-0", segment.className)} />
            <span className="text-muted-foreground">{segment.label}</span>
            <span className="font-mono tabular-nums">{format(segment.count)}</span>
          </span>
        ))}
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 shrink-0 bg-muted" />
          <span className="text-muted-foreground">{pendingLabel}</span>
          <span className="font-mono tabular-nums">{format(pending)}</span>
        </span>
      </div>

      {caption !== undefined && (
        <p className="text-[11px] text-muted-foreground">{caption}</p>
      )}
    </div>
  );
}

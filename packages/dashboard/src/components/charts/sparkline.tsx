/**
 * One line over a time window, sized for a table cell or a strip.
 *
 * Points carry their own timestamps and the window is passed in, so a sparse
 * series (a queue that only samples while it dispatches) sits where it
 * happened instead of being stretched over the whole width. The stroke does
 * not scale with the box, so the line keeps its weight however wide the cell
 * gets. There is no axis and no legend here: the caller labels the line and
 * prints the latest value beside it.
 */
import { cn } from "@/lib/utils";

export interface SparklinePoint {
  /** Sample time in epoch ms. */
  at: number;
  value: number;
}

export type SparklineTone = "active" | "error" | "success" | "warning" | "muted";

const STROKE: Record<SparklineTone, string> = {
  active: "hsl(var(--status-active))",
  error: "hsl(var(--status-error))",
  success: "hsl(var(--status-success))",
  warning: "hsl(var(--status-warning))",
  muted: "hsl(var(--muted-foreground))",
};

export interface SparklineProps {
  points: readonly SparklinePoint[];
  /** Window start in epoch ms. */
  since: number;
  /** Window end in epoch ms. */
  until: number;
  /**
   * Top of the value scale. Pass a shared value to compare two sparklines,
   * such as one queue's pending and executing lines.
   */
  max?: number;
  tone?: SparklineTone;
  height?: number;
  ariaLabel: string;
  className?: string;
}

export function Sparkline({
  points,
  since,
  until,
  max,
  tone = "active",
  height = 24,
  ariaLabel,
  className,
}: SparklineProps) {
  const span = until - since;
  const top = Math.max(max ?? 0, ...points.map((p) => p.value), 1);
  const x = (at: number) =>
    span <= 0 ? 0 : Math.min(100, Math.max(0, ((at - since) / span) * 100));
  const y = (value: number) => height - 1 - (value / top) * (height - 2);

  // A single sample has no line to draw, so it gets a short level mark instead.
  const coords =
    points.length === 1 && points[0] !== undefined
      ? [
          `${Math.max(0, x(points[0].at) - 1.5)},${y(points[0].value)}`,
          `${Math.min(100, x(points[0].at) + 1.5)},${y(points[0].value)}`,
        ]
      : points.map((p) => `${x(p.at)},${y(p.value)}`);

  return (
    <svg
      viewBox={`0 0 100 ${height}`}
      preserveAspectRatio="none"
      className={cn("w-full", className)}
      style={{ height }}
      role="img"
      aria-label={ariaLabel}
    >
      {coords.length === 0 ? (
        <line
          x1={0}
          x2={100}
          y1={height - 1}
          y2={height - 1}
          stroke="hsl(var(--muted-foreground))"
          strokeOpacity={0.4}
          strokeWidth={1}
          strokeDasharray="3 3"
          vectorEffect="non-scaling-stroke"
        />
      ) : (
        <polyline
          points={coords.join(" ")}
          fill="none"
          stroke={STROKE[tone]}
          strokeWidth={1.5}
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  );
}

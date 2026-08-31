/**
 * Stacked area over evenly spaced time buckets, drawn by hand so the fills
 * carry the same status tokens as the rest of the dashboard.
 *
 * The SVG holds geometry only: it stretches with `preserveAspectRatio="none"`
 * and every label lives in HTML beside it, so no text is ever distorted.
 * Series stack bottom to top in the order given, which is why the caller puts
 * failures first: a failure layer on the baseline reads by its own height
 * instead of by comparing two floating edges. A two pixel line in the surface
 * color separates neighbouring layers, so identity survives a reader who
 * cannot tell the two hues apart.
 */
import { type MouseEvent, useState } from "react";
import { cn, formatClockTime } from "@/lib/utils";

export interface StackedAreaSeries {
  /** Key into each point's `values`. */
  key: string;
  label: string;
  /** Fill color. Always a design token, for example `hsl(var(--status-error))`. */
  color: string;
  /** Class painting the legend swatch from the same token. */
  swatch: string;
}

export interface StackedAreaPoint {
  /** Bucket start in epoch ms. */
  at: number;
  /** Value per series key. A missing key reads as zero. */
  values: Record<string, number>;
}

/** Round a maximum up to a readable top gridline. */
function niceMax(value: number): number {
  if (value <= 4) return 4;
  const pow = 10 ** Math.floor(Math.log10(value));
  return Math.ceil(value / pow) * pow;
}

/** Legend for a stacked chart, listing the top of the stack first. */
export function ChartLegend({
  series,
  className,
}: {
  series: readonly StackedAreaSeries[];
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-1", className)}>
      {[...series].reverse().map((s) => (
        <span
          key={s.key}
          className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground"
        >
          <span className={cn("h-2 w-2", s.swatch)} />
          {s.label}
        </span>
      ))}
    </div>
  );
}

export interface StackedAreaChartProps {
  series: readonly StackedAreaSeries[];
  /** Buckets, oldest first. Two or more render an area; fewer render the frame. */
  points: readonly StackedAreaPoint[];
  height?: number;
  /** Unit shown beside the top gridline value, for example "runs per 1h". */
  unitLabel?: string;
  /** Note drawn inside the frame when every bucket is empty. */
  emptyNote?: string;
  /** Bucket start to axis label. Defaults to a clock time. */
  formatBucket?: (at: number) => string;
  /** Bucket start to the heading of the hover readout. Defaults to the axis label. */
  formatTooltip?: (at: number) => string;
  ariaLabel: string;
  className?: string;
}

export function StackedAreaChart({
  series,
  points,
  height = 210,
  unitLabel,
  emptyNote = "No data in this range yet",
  formatBucket = formatClockTime,
  formatTooltip,
  ariaLabel,
  className,
}: StackedAreaChartProps) {
  const tooltipLabel = formatTooltip ?? formatBucket;
  const [hover, setHover] = useState<number | undefined>(undefined);

  const totals = points.map((p) =>
    series.reduce((sum, s) => sum + (p.values[s.key] ?? 0), 0)
  );
  const grandTotal = totals.reduce((sum, v) => sum + v, 0);
  const max = niceMax(Math.max(...totals, 0));
  const width = 100;
  const x = (i: number) => (points.length < 2 ? 0 : (i / (points.length - 1)) * width);
  const y = (value: number) => height - (value / max) * height;

  // Each layer keeps the layer below it as its lower edge, so the fills tile
  // the plot without overlapping.
  let lower = points.map(() => 0);
  const layers = series.map((s) => {
    const base = lower;
    const upper = points.map((p, i) => (base[i] ?? 0) + (p.values[s.key] ?? 0));
    lower = upper;
    const top = upper.map((v, i) => `${x(i)},${y(v)}`);
    const bottom = base.map((v, i) => `${x(i)},${y(v)}`).reverse();
    return {
      key: s.key,
      color: s.color,
      area: `M ${top.join(" L ")} L ${bottom.join(" L ")} Z`,
      edge: top.join(" "),
    };
  });

  const labelIndices = points.length === 0 ? [] : [0, 0.25, 0.5, 0.75].map((f) => Math.floor(f * points.length));

  const onMove = (event: MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width === 0 || points.length === 0) return;
    const ratio = (event.clientX - rect.left) / rect.width;
    const index = Math.round(ratio * (points.length - 1));
    setHover(Math.min(points.length - 1, Math.max(0, index)));
  };

  const hovered = hover === undefined ? undefined : points[hover];

  return (
    <div className={className}>
      <div
        className="relative"
        style={{ height }}
        onMouseMove={onMove}
        onMouseLeave={() => setHover(undefined)}
      >
        <div className="pointer-events-none absolute inset-0 flex flex-col justify-between">
          {[0, 1, 2, 3].map((i) => (
            <div key={i.toString()} className="border-t border-border/60" />
          ))}
        </div>

        <svg
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          className="relative h-full w-full"
          role="img"
          aria-label={ariaLabel}
        >
          {points.length >= 2 && grandTotal > 0 && (
            <>
              {layers.map((l) => (
                <path key={l.key} d={l.area} fill={l.color} fillOpacity={0.75} />
              ))}
              {/* Surface-colored separators, drawn over every edge but the top one. */}
              {layers.slice(0, -1).map((l) => (
                <polyline
                  key={`edge-${l.key}`}
                  points={l.edge}
                  fill="none"
                  stroke="hsl(var(--background))"
                  strokeWidth={2}
                  vectorEffect="non-scaling-stroke"
                />
              ))}
            </>
          )}
          {hover !== undefined && points.length >= 2 && (
            <line
              x1={x(hover)}
              x2={x(hover)}
              y1={0}
              y2={height}
              stroke="hsl(var(--muted-foreground))"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>

        <span className="pointer-events-none absolute right-0 top-0 bg-background/80 px-1 font-mono text-[10px] tabular-nums text-muted-foreground">
          {max.toLocaleString()}
          {unitLabel === undefined ? "" : ` ${unitLabel}`}
        </span>

        {grandTotal === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <span className="bg-background/80 px-2 py-1 text-xs text-muted-foreground">
              {emptyNote}
            </span>
          </div>
        )}

        {hovered !== undefined && hover !== undefined && (
          <div
            className="pointer-events-none absolute top-2 z-10 min-w-40 border border-border bg-popover p-2 shadow-sm"
            style={{
              left: `${x(hover)}%`,
              transform:
                x(hover) < 25
                  ? "translateX(0)"
                  : x(hover) > 75
                    ? "translateX(-100%)"
                    : "translateX(-50%)",
            }}
          >
            <div className="mb-1 font-mono text-[10px] tabular-nums text-muted-foreground">
              {tooltipLabel(hovered.at)}
            </div>
            {(totals[hover] ?? 0) === 0 ? (
              <div className="text-[11px] text-muted-foreground">Nothing in this bucket</div>
            ) : (
              <>
                {[...series]
                  .reverse()
                  .filter((s) => (hovered.values[s.key] ?? 0) > 0)
                  .map((s) => (
                    <div key={s.key} className="flex items-center gap-2 text-[11px]">
                      <span className={cn("h-2 w-2 shrink-0", s.swatch)} />
                      <span className="text-muted-foreground">{s.label}</span>
                      <span className="ml-auto font-mono tabular-nums">
                        {(hovered.values[s.key] ?? 0).toLocaleString()}
                      </span>
                    </div>
                  ))}
                <div className="mt-1 flex items-center gap-2 border-t border-border pt-1 text-[11px]">
                  <span className="text-muted-foreground">total</span>
                  <span className="ml-auto font-mono tabular-nums">
                    {(totals[hover] ?? 0).toLocaleString()}
                  </span>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      <div className="mt-1 flex justify-between font-mono text-[10px] tabular-nums text-muted-foreground">
        {labelIndices.map((index, position) => (
          <span
            key={position.toString()}
            /* Five clock stamps collide below about 400px. Every other one
               drops out there: the start, the middle, and now still say what
               range the axis covers. */
            className={position % 2 === 1 ? "hidden sm:inline" : undefined}
          >
            {formatBucket(points[index]?.at ?? 0)}
          </span>
        ))}
        <span>now</span>
      </div>
    </div>
  );
}

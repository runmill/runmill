/**
 * THROWAWAY PROTOTYPE atoms shared by variants A, B and C.
 *
 * Deliberately small: chips, formatters, span colouring, and hand rolled SVG
 * charts. Layout is never shared, each variant builds its own shell.
 */
import { Check, CalendarClock, Copy, Maximize2, Play } from "lucide-react";
import * as React from "react";
import { JsonViewer } from "@/components/shared/json-viewer";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { PrototypeStatus, Span, TaskKind } from "./fake-data";

/* -------------------------------------------------------------- formatters */

export function ms(value: number): string {
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  if (value < 3_600_000) return `${(value / 60_000).toFixed(1)}m`;
  return `${(value / 3_600_000).toFixed(1)}h`;
}

export function clock(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function ago(at: number, now: number): string {
  const diff = Math.max(0, now - at);
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  return `${Math.floor(diff / 3_600_000)}h ago`;
}

/* ------------------------------------------------------------------ status */

const STATUS_STYLE: Record<
  PrototypeStatus,
  { label: string; dot: string; text: string; bg: string }
> = {
  completed: {
    label: "Completed",
    dot: "bg-status-success",
    text: "text-status-success",
    bg: "bg-status-success/10",
  },
  failed: {
    label: "Failed",
    dot: "bg-status-error",
    text: "text-status-error",
    bg: "bg-status-error/10",
  },
  running: {
    label: "Running",
    dot: "bg-status-active",
    text: "text-status-active",
    bg: "bg-status-active/10",
  },
  waiting: {
    label: "Waiting",
    dot: "bg-status-warning",
    text: "text-status-warning",
    bg: "bg-status-warning/10",
  },
  canceled: {
    label: "Canceled",
    dot: "bg-muted-foreground",
    text: "text-muted-foreground",
    bg: "bg-muted-foreground/10",
  },
  pending: {
    label: "Pending",
    dot: "bg-status-pending",
    text: "text-status-pending",
    bg: "bg-status-pending/10",
  },
};

export function statusStyle(status: PrototypeStatus) {
  return STATUS_STYLE[status];
}

export function StatusChip({
  status,
  live,
  className,
}: {
  status: PrototypeStatus;
  live?: boolean;
  className?: string;
}) {
  const s = STATUS_STYLE[status];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-medium",
        s.bg,
        className
      )}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full", s.dot, live === true && "animate-pulse")} />
      <span className={s.text}>{s.label}</span>
    </span>
  );
}

export function StatusDot({
  status,
  live,
  className,
}: {
  status: PrototypeStatus;
  live?: boolean;
  className?: string;
}) {
  const s = STATUS_STYLE[status];
  return (
    <span className={cn("relative inline-flex h-2 w-2 shrink-0", className)}>
      {live === true && (
        <span className={cn("absolute inset-0 animate-ping rounded-full opacity-75", s.dot)} />
      )}
      <span className={cn("relative h-2 w-2 rounded-full", s.dot)} />
    </span>
  );
}

export function KindIcon({ kind, className }: { kind: TaskKind; className?: string }) {
  return kind === "schedule" ? (
    <CalendarClock className={cn("h-3.5 w-3.5 text-status-warning", className)} />
  ) : (
    <Play className={cn("h-3.5 w-3.5 text-muted-foreground", className)} />
  );
}

export function Kbd({ children, className }: { children: React.ReactNode; className?: string }) {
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

/* ------------------------------------------------------------ span visuals */

/** Fill classes and hatching for one waterfall bar. */
export function spanVisual(span: Span): { className: string; style?: React.CSSProperties } {
  if (span.kind === "wait") {
    return {
      className: "border border-status-warning/40",
      style: {
        backgroundImage:
          "repeating-linear-gradient(45deg, hsl(var(--status-warning) / 0.45) 0 3px, transparent 3px 7px)",
      },
    };
  }
  if (span.kind === "gap") {
    return {
      className: "border border-dashed border-muted-foreground/40",
      style: {
        backgroundImage:
          "repeating-linear-gradient(45deg, hsl(var(--muted-foreground) / 0.3) 0 3px, transparent 3px 7px)",
      },
    };
  }
  if (span.kind === "queue") {
    return { className: "bg-muted-foreground/25 border border-muted-foreground/30" };
  }
  if (span.status === "failed") return { className: "bg-status-error/70" };
  if (span.status === "running") return { className: "bg-status-active/70" };
  if (span.status === "waiting") return { className: "bg-status-warning/60" };
  if (span.kind === "child") return { className: "bg-status-active/40 border border-status-active/60" };
  if (span.kind === "attempt") return { className: "bg-foreground/25" };
  return { className: "bg-status-success/60" };
}

export const SPAN_LEGEND: {
  label: string;
  swatch?: string;
  hatch?: "warning" | "muted";
}[] = [
  { label: "queue time", swatch: "bg-muted-foreground/25" },
  { label: "step.do", swatch: "bg-status-success/60" },
  { label: "child run", swatch: "bg-status-active/40" },
  { label: "failed", swatch: "bg-status-error/70" },
  { label: "parked wait (billed 0s)", hatch: "warning" },
  { label: "retry backoff", hatch: "muted" },
];

export function LegendSwatch({
  swatch,
  hatch,
}: {
  swatch?: string;
  hatch?: "warning" | "muted";
}) {
  if (hatch !== undefined) {
    const color = hatch === "warning" ? "--status-warning" : "--muted-foreground";
    return (
      <span
        className="inline-block h-2.5 w-4 border border-border"
        style={{
          backgroundImage: `repeating-linear-gradient(45deg, hsl(var(${color}) / 0.45) 0 3px, transparent 3px 7px)`,
        }}
      />
    );
  }
  return <span className={cn("inline-block h-2.5 w-4", swatch)} />;
}

/* --------------------------------------------------------------- json card */

export function JsonPanel({
  title,
  data,
  className,
  /** Fill the parent flex column instead of capping at a fixed height. */
  grow = false,
}: {
  title: string;
  data: unknown;
  className?: string;
  grow?: boolean;
}) {
  const [copied, setCopied] = React.useState(false);
  const [tall, setTall] = React.useState(false);

  return (
    <div
      className={cn(
        "border border-border bg-card",
        grow && "flex min-h-0 flex-1 flex-col",
        className
      )}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
        <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
          {title}
        </span>
        <span className="ml-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            title="Copy JSON"
            onClick={() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? (
              <Check className="h-3 w-3 text-status-success" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            title={tall ? "Collapse" : "Expand"}
            onClick={() => setTall((t) => !t)}
          >
            <Maximize2 className="h-3 w-3" />
          </Button>
        </span>
      </div>
      <div
        className={cn(
          "overflow-auto",
          grow ? "min-h-0 flex-1" : tall ? "max-h-[26rem]" : "max-h-44"
        )}
      >
        <JsonViewer data={data} className="[&>div]:p-3 [&>div]:text-xs [&>div]:max-h-none" />
      </div>
    </div>
  );
}

export function ErrorCard({
  error,
  className,
}: {
  error: { name: string; message: string; stack: string };
  className?: string;
}) {
  const [open, setOpen] = React.useState(false);
  return (
    <div className={cn("border border-status-error/40 bg-status-error/5", className)}>
      <div className="px-3 py-2">
        <div className="font-mono text-[11px] uppercase tracking-wider text-status-error">
          {error.name}
        </div>
        <p className="mt-1 bg-status-error/15 px-1.5 py-1 font-mono text-xs text-foreground">
          {error.message}
        </p>
      </div>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full border-t border-status-error/30 px-3 py-1 text-left text-[11px] text-muted-foreground hover:bg-status-error/10"
      >
        {open ? "Hide stack" : "Show stack"} ({error.stack.split("\n").length - 1} frames)
      </button>
      {open && (
        <pre className="max-h-48 overflow-auto border-t border-status-error/30 px-3 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground">
          {error.stack}
        </pre>
      )}
    </div>
  );
}

export function logLevelClass(level: string): string {
  if (level === "error") return "text-status-error";
  if (level === "warn") return "text-status-warning";
  if (level === "debug") return "text-muted-foreground/70";
  return "text-status-active";
}

/* ------------------------------------------------------------------ charts */

/**
 * Series order runs bottom to top. Failures sit on the baseline so their
 * magnitude reads without comparing two floating edges.
 */
export const RUN_SERIES = [
  { key: "failed" as const, label: "failed", color: "hsl(var(--status-error))", swatch: "bg-status-error" },
  { key: "canceled" as const, label: "canceled", color: "hsl(var(--muted-foreground))", swatch: "bg-muted-foreground" },
  { key: "waiting" as const, label: "waiting", color: "hsl(var(--status-warning))", swatch: "bg-status-warning" },
  { key: "completed" as const, label: "completed", color: "hsl(var(--status-success))", swatch: "bg-status-success" },
];

type Bucket = { label: string; completed: number; failed: number; canceled: number; waiting: number };

function niceMax(value: number): number {
  const pow = 10 ** Math.floor(Math.log10(value));
  return Math.ceil(value / pow) * pow;
}

export function ChartLegend({ className }: { className?: string }) {
  return (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-1", className)}>
      {[...RUN_SERIES].reverse().map((s) => (
        <span key={s.key} className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span className={cn("h-2 w-2", s.swatch)} />
          {s.label}
        </span>
      ))}
    </div>
  );
}

/** Stacked columns, one per hour. Labels live in HTML so they stay legible. */
export function StackedBars({
  data,
  height = 150,
  className,
}: {
  data: Bucket[];
  height?: number;
  className?: string;
}) {
  const totals = data.map((d) => d.completed + d.failed + d.canceled + d.waiting);
  const max = niceMax(Math.max(...totals));
  const gap = 2;
  const step = 100 / data.length;

  return (
    <div className={className}>
      <div className="relative" style={{ height }}>
        <div className="absolute inset-0 flex flex-col justify-between">
          {[0, 1, 2].map((i) => (
            <div key={i.toString()} className="border-t border-border/60" />
          ))}
        </div>
        <svg
          viewBox={`0 0 100 ${height}`}
          preserveAspectRatio="none"
          className="relative h-full w-full"
          role="img"
          aria-label="Runs by status over the last 24 hours"
        >
          {data.map((d, i) => {
            let y = height;
            return (
              <g key={d.label}>
                {RUN_SERIES.map((s) => {
                  const value = d[s.key];
                  const h = (value / max) * height;
                  y -= h;
                  return (
                    <rect
                      key={s.key}
                      x={i * step + gap / 2}
                      y={y}
                      width={step - gap}
                      height={Math.max(h, value > 0 ? 0.7 : 0)}
                      fill={s.color}
                    />
                  );
                })}
              </g>
            );
          })}
        </svg>
        <span className="absolute right-0 top-0 bg-background/80 px-1 font-mono text-[10px] tabular-nums text-muted-foreground">
          {max.toLocaleString()}
        </span>
      </div>
      <div className="mt-1 flex justify-between font-mono text-[10px] tabular-nums text-muted-foreground">
        <span>{data[0]?.label}</span>
        <span>{data[Math.floor(data.length / 2)]?.label}</span>
        <span>now</span>
      </div>
    </div>
  );
}

/** Stacked area over the same buckets, for variants that want a softer read. */
export function StackedArea({
  data,
  height = 180,
  className,
}: {
  data: Bucket[];
  height?: number;
  className?: string;
}) {
  const totals = data.map((d) => d.completed + d.failed + d.canceled + d.waiting);
  const max = niceMax(Math.max(...totals));
  const w = 100;
  const x = (i: number) => (i / (data.length - 1)) * w;

  let running = data.map(() => 0);
  const layers = RUN_SERIES.map((s) => {
    const lower = running;
    const upper = data.map((d, i) => (lower[i] ?? 0) + d[s.key]);
    running = upper;
    const top = upper.map((v, i) => `${x(i)},${height - (v / max) * height}`).join(" L ");
    const bottom = lower
      .map((v, i) => `${x(i)},${height - (v / max) * height}`)
      .reverse()
      .join(" L ");
    return { key: s.key, color: s.color, d: `M ${top} L ${bottom} Z` };
  });

  return (
    <div className={className}>
      <div className="relative" style={{ height }}>
        <div className="absolute inset-0 flex flex-col justify-between">
          {[0, 1, 2, 3].map((i) => (
            <div key={i.toString()} className="border-t border-border/60" />
          ))}
        </div>
        <svg
          viewBox={`0 0 ${w} ${height}`}
          preserveAspectRatio="none"
          className="relative h-full w-full"
          role="img"
          aria-label="Runs by status over the last 24 hours"
        >
          {layers.map((l) => (
            <path key={l.key} d={l.d} fill={l.color} fillOpacity={0.75} />
          ))}
        </svg>
        <span className="absolute right-0 top-0 bg-background/80 px-1 font-mono text-[10px] tabular-nums text-muted-foreground">
          {max.toLocaleString()} runs/h
        </span>
      </div>
      <div className="mt-1 flex justify-between font-mono text-[10px] tabular-nums text-muted-foreground">
        {data
          .filter((_, i) => i % 4 === 0)
          .map((d) => (
            <span key={d.label}>{d.label}</span>
          ))}
        <span>now</span>
      </div>
    </div>
  );
}

export function Sparkline({
  series,
  className,
  tone = "active",
}: {
  series: number[];
  className?: string;
  tone?: "active" | "error" | "success" | "muted";
}) {
  const max = Math.max(...series, 1);
  const points = series
    .map((v, i) => `${(i / (series.length - 1)) * 100},${24 - (v / max) * 22}`)
    .join(" ");
  const stroke = {
    active: "hsl(var(--status-active))",
    error: "hsl(var(--status-error))",
    success: "hsl(var(--status-success))",
    muted: "hsl(var(--muted-foreground))",
  }[tone];

  return (
    <svg
      viewBox="0 0 100 24"
      preserveAspectRatio="none"
      className={cn("h-6 w-full", className)}
      role="img"
      aria-label="Queue depth trend"
    >
      <polyline
        points={points}
        fill="none"
        stroke={stroke}
        strokeWidth={1.5}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/** Paired p50 and p95 bar for one task. */
export function LatencyBars({
  p50,
  p95,
  max,
}: {
  p50: number;
  p95: number;
  max: number;
}) {
  return (
    <div className="space-y-0.5">
      <div className="h-1.5 w-full bg-muted">
        <div className="h-full bg-status-active" style={{ width: `${(p50 / max) * 100}%` }} />
      </div>
      <div className="h-1.5 w-full bg-muted">
        <div className="h-full bg-status-warning" style={{ width: `${(p95 / max) * 100}%` }} />
      </div>
    </div>
  );
}

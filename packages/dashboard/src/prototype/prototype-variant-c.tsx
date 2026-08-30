/**
 * THROWAWAY PROTOTYPE, variant C: "timeline-first".
 *
 * Minimal chrome and a command bar as the primary affordance. Runs arrive as a
 * grouped feed rather than a table, and the run detail hangs step cards off a
 * vertical lifecycle spine whose segments are proportional to elapsed time.
 * The inspector expands inline underneath instead of living in tabs.
 */
import {
  ArrowLeft,
  Ban,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  ALERT_FEED,
  COLUMNS,
  COMMAND_PALETTE_ITEMS,
  ENVIRONMENTS,
  getRunDetail,
  HOURLY,
  KEY_HINTS,
  METRIC_TILES,
  MORE_FILTERS,
  NAV,
  NOW,
  QUEUE_DEPTHS,
  RUNS,
  STATUS_ORDER,
  STUB_COPY,
  TASK_LATENCY,
  TIME_RANGES,
  type FakeRun,
  type FakeRunDetail,
  type NavId,
  type PrototypeStatus,
  type Span,
} from "./fake-data";
import {
  ago,
  ChartLegend,
  clock,
  ErrorCard,
  JsonPanel,
  Kbd,
  KindIcon,
  logLevelClass,
  ms,
  Sparkline,
  SPAN_LEGEND,
  spanVisual,
  StackedArea,
  StatusChip,
  StatusDot,
  statusStyle,
} from "./prototype-ui";

export function PrototypeVariantC() {
  const [nav, setNav] = useState<NavId>("runs");
  const [env, setEnv] = useState(ENVIRONMENTS[0]?.id ?? "production");
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  const [palette, setPalette] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const envLabel = ENVIRONMENTS.find((e) => e.id === env)?.label ?? env;

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {/* Minimal chrome: monogram, command bar, environment */}
      <header className="flex h-12 shrink-0 items-center gap-4 px-6">
        <button
          type="button"
          onClick={() => {
            setNav("runs");
            setOpenRunId(null);
          }}
          className="flex items-center gap-2"
        >
          <span className="flex h-5 w-5 items-center justify-center bg-foreground font-mono text-[11px] font-bold text-background">
            R
          </span>
        </button>

        <button
          type="button"
          onClick={() => setPalette(true)}
          className="mx-auto flex h-8 w-full max-w-lg items-center gap-2 border border-border bg-muted/30 px-3 text-left text-xs text-muted-foreground hover:border-foreground/30"
        >
          <Search className="h-3.5 w-3.5" />
          Search runs, tasks, queues, or run a command
          <Kbd className="ml-auto">cmd K</Kbd>
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              const i = ENVIRONMENTS.findIndex((e) => e.id === env);
              setEnv(ENVIRONMENTS[(i + 1) % ENVIRONMENTS.length]?.id ?? env);
            }}
            className="flex items-center gap-1.5 border border-border px-2 py-1 font-mono text-[11px] hover:border-foreground/30"
            title="Cycle environment"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-status-success" />
            {envLabel}
            <ChevronDown className="h-3 w-3 text-muted-foreground" />
          </button>
          <HintsPopoverC />
        </div>
      </header>

      {/* Quiet nav line, everything reachable without a sidebar */}
      <nav className="flex shrink-0 items-center gap-4 px-6 pb-2">
        {NAV.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => {
              setNav(item.id);
              setOpenRunId(null);
            }}
            className={cn(
              "text-xs",
              nav === item.id
                ? "font-medium text-foreground underline underline-offset-4"
                : "text-muted-foreground/70 hover:text-foreground"
            )}
          >
            {item.label}
          </button>
        ))}
      </nav>

      <main className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto w-full max-w-4xl px-6 pb-24 pt-4">
          {nav === "runs" && openRunId === null && <RunsFeedC onOpen={setOpenRunId} />}
          {nav === "runs" && openRunId !== null && (
            <RunTimelineC
              runId={openRunId}
              onClose={() => setOpenRunId(null)}
              onOpen={setOpenRunId}
            />
          )}
          {nav === "metrics" && <MetricsC />}
          {nav !== "runs" && nav !== "metrics" && (
            <div className="pt-10 text-center">
              <h2 className="text-lg font-medium">{NAV.find((n) => n.id === nav)?.label}</h2>
              <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">
                {STUB_COPY[nav]}
              </p>
            </div>
          )}
        </div>
      </main>

      {palette && <PaletteC onClose={() => setPalette(false)} />}
    </div>
  );
}

function HintsPopoverC() {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex h-6 w-6 items-center justify-center border border-border font-mono text-[11px] text-muted-foreground hover:border-foreground/30"
        title="Keyboard shortcuts"
      >
        ?
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-1 w-56 border border-border bg-popover p-2 shadow-lg">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-muted-foreground">
            Keyboard
          </div>
          {KEY_HINTS.map((h) => (
            <div key={h.keys} className="flex items-center gap-2 py-0.5 text-[11px]">
              <Kbd>{h.keys}</Kbd>
              <span className="text-muted-foreground">{h.label}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------- feed */

function RunsFeedC({ onOpen }: { onOpen: (id: string) => void }) {
  const [groupBy, setGroupBy] = useState<"task" | "status">("task");
  const [status, setStatus] = useState<string>("all");
  const [range, setRange] = useState("24h");
  const [rootOnly, setRootOnly] = useState(false);
  const [more, setMore] = useState(false);
  const [fields, setFields] = useState(false);
  const [tagQuery, setTagQuery] = useState("");
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [visible, setVisible] = useState<Record<string, boolean>>(
    Object.fromEntries(COLUMNS.map((c) => [c.id, c.off !== true]))
  );

  const rows = RUNS.filter(
    (r) =>
      (status === "all" || r.status === status) &&
      (tagQuery === "" || r.tags.some((t) => t.includes(tagQuery))) &&
      (!rootOnly || r.parentRunId === undefined)
  );

  const groups = new Map<string, FakeRun[]>();
  for (const run of rows) {
    const key = groupBy === "task" ? run.taskId : run.status;
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [run]);
    else list.push(run);
  }
  const ordered = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
  const selectedCount = Object.values(selected).filter(Boolean).length;

  return (
    <>
      <div className="mb-4 flex items-baseline gap-3">
        <h2 className="text-lg font-medium">Runs</h2>
        <span className="text-xs text-muted-foreground">
          {rows.length} in the last {range}
        </span>
        <span className="ml-auto flex items-center gap-1 text-[11px] text-muted-foreground">
          group by
          {(["task", "status"] as const).map((g) => (
            <button
              key={g}
              type="button"
              onClick={() => setGroupBy(g)}
              className={cn(
                "px-1.5 py-0.5",
                groupBy === g ? "bg-secondary font-medium text-foreground" : "hover:text-foreground"
              )}
            >
              {g}
            </button>
          ))}
        </span>
      </div>

      {/* Filters as chips rather than a filter bar */}
      <div className="mb-4 flex flex-wrap items-center gap-1.5">
        <ChipToggle active={status === "all"} onClick={() => setStatus("all")}>
          all
        </ChipToggle>
        {STATUS_ORDER.map((s) => (
          <ChipToggle key={s} active={status === s} onClick={() => setStatus(s)}>
            <span className={cn("h-1.5 w-1.5 rounded-full", statusStyle(s).dot)} />
            {s}
          </ChipToggle>
        ))}
        <span className="mx-1 h-4 w-px bg-border" />
        {TIME_RANGES.map((r) => (
          <ChipToggle key={r} active={range === r} onClick={() => setRange(r)}>
            {r}
          </ChipToggle>
        ))}
        <ChipToggle active={rootOnly} onClick={() => setRootOnly((v) => !v)}>
          root only
        </ChipToggle>
        <input
          value={tagQuery}
          onChange={(e) => setTagQuery(e.target.value)}
          placeholder="tag"
          className="h-6 w-24 border border-border bg-transparent px-2 font-mono text-[11px] outline-none placeholder:text-muted-foreground/60"
        />
        <ChipToggle active={more} onClick={() => setMore((v) => !v)}>
          <Plus className="h-3 w-3" />
          filter
        </ChipToggle>
        <ChipToggle active={fields} onClick={() => setFields((v) => !v)}>
          <SlidersHorizontal className="h-3 w-3" />
          fields
        </ChipToggle>
      </div>

      {more && (
        <div className="mb-4 grid grid-cols-2 gap-2 border border-border p-3">
          {MORE_FILTERS.map((f) => (
            <label key={f.id} className="block">
              <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
                {f.label}
              </span>
              <Input className="h-7 font-mono text-xs" placeholder={f.placeholder} />
            </label>
          ))}
        </div>
      )}

      {fields && (
        <div className="mb-4 flex flex-wrap gap-3 border border-border p-3">
          {COLUMNS.map((c) => (
            <label
              key={c.id}
              className={cn("flex items-center gap-1.5 text-xs", c.locked === true && "opacity-50")}
            >
              <input
                type="checkbox"
                checked={visible[c.id] === true}
                disabled={c.locked === true}
                onChange={() => setVisible((v) => ({ ...v, [c.id]: v[c.id] !== true }))}
              />
              {c.label}
            </label>
          ))}
        </div>
      )}

      <div className="space-y-6">
        {ordered.map(([key, list]) => (
          <section key={key}>
            <div className="mb-1.5 flex items-center gap-2 border-b border-border pb-1">
              {groupBy === "task" ? (
                <KindIcon kind={list[0]?.kind ?? "task"} />
              ) : (
                <span className={cn("h-2 w-2 rounded-full", statusStyle(key as PrototypeStatus).dot)} />
              )}
              <h3 className="font-mono text-xs font-medium">{key}</h3>
              <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                {list.length}
              </span>
              <span className="ml-auto flex items-center gap-2">
                <StatusMix list={list} />
                <Sparkline
                  series={list.map((r) => Math.max(1, r.durationMs / 1000))}
                  className="w-16"
                  tone="muted"
                />
              </span>
            </div>

            <div className="divide-y divide-border/50">
              {list.map((run) => (
                <div
                  key={run.id}
                  className="group flex cursor-pointer items-start gap-3 py-2 hover:bg-muted/40"
                  onClick={() => onOpen(run.id)}
                >
                  <span className="pt-1" onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      checked={selected[run.id] === true}
                      onChange={() => setSelected((s) => ({ ...s, [run.id]: s[run.id] !== true }))}
                      className={cn(
                        "opacity-0 group-hover:opacity-100",
                        selected[run.id] === true && "opacity-100"
                      )}
                    />
                  </span>
                  <StatusDot status={run.status} live={run.live} className="mt-1.5" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      <span className="font-mono text-xs font-medium">{run.shortId}</span>
                      {groupBy === "status" && (
                        <span className="flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
                          <KindIcon kind={run.kind} className="h-3 w-3" />
                          {run.taskId}
                        </span>
                      )}
                      {run.isRoot && (
                        <Badge variant="outline" className="h-4 px-1 text-[9px] uppercase">
                          Root
                        </Badge>
                      )}
                      {run.errorName !== undefined && (
                        <span className="font-mono text-[11px] text-status-error">
                          {run.errorName}
                        </span>
                      )}
                      <StatusChip
                        status={run.status}
                        live={run.live}
                        className="ml-auto px-1 py-0 text-[10px]"
                      />
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10px] text-muted-foreground">
                      {visible.created && <span>{ago(run.createdAt, NOW)}</span>}
                      {visible.queueTime && <span>queued {ms(run.queueMs)}</span>}
                      {visible.duration && run.durationMs > 0 && <span>ran {ms(run.durationMs)}</span>}
                      {visible.attempts && (
                        <span className={run.attempts > 1 ? "text-status-warning" : undefined}>
                          {run.attempts} att
                        </span>
                      )}
                      {visible.queue && (
                        <span>
                          {run.queue}
                          {run.concurrencyKey !== undefined && `/${run.concurrencyKey}`}
                        </span>
                      )}
                      {visible.tags && run.tags.map((t) => <span key={t}>#{t}</span>)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>

      {selectedCount > 0 && (
        <div className="fixed inset-x-0 bottom-20 z-40 flex justify-center">
          <div className="flex items-center gap-2 border border-border bg-popover px-3 py-1.5 shadow-lg">
            <span className="text-xs font-medium tabular-nums">{selectedCount} selected</span>
            <Button variant="outline" size="sm" className="h-6 px-2 text-[11px]">
              Bulk actions
              <ChevronDown className="h-3 w-3" />
            </Button>
            <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]">
              <Ban className="h-3 w-3" />
              Cancel
            </Button>
            <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]">
              <RotateCcw className="h-3 w-3" />
              Replay
            </Button>
            <button
              type="button"
              className="text-[11px] text-muted-foreground hover:text-foreground"
              onClick={() => setSelected({})}
            >
              clear
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function ChipToggle({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]",
        active
          ? "border-foreground bg-foreground text-background"
          : "border-border text-muted-foreground hover:border-foreground/40 hover:text-foreground"
      )}
    >
      {children}
    </button>
  );
}

function StatusMix({ list }: { list: FakeRun[] }) {
  const counts = STATUS_ORDER.map((s) => ({
    status: s,
    n: list.filter((r) => r.status === s).length,
  })).filter((c) => c.n > 0);
  return (
    <span className="flex h-1.5 w-20 overflow-hidden">
      {counts.map((c) => (
        <span
          key={c.status}
          className={statusStyle(c.status).dot}
          style={{ width: `${(c.n / list.length) * 100}%` }}
        />
      ))}
    </span>
  );
}

/* -------------------------------------------------------------- timeline */

const SECTIONS = [
  { id: "overview", label: "Overview", key: "o" },
  { id: "detail", label: "Detail", key: "d" },
  { id: "context", label: "Context", key: "c" },
  { id: "logs", label: "Logs", key: "l" },
];

/** Vertical space each top level span gets, proportional but never illegible. */
function spineHeight(span: Span, total: number): number {
  const raw = ((span.end - span.start) / total) * 420;
  return Math.min(240, Math.max(34, raw));
}

function RunTimelineC({
  runId,
  onClose,
  onOpen,
}: {
  runId: string;
  onClose: () => void;
  onOpen: (id: string) => void;
}) {
  const detail = getRunDetail(runId);
  const [open, setOpen] = useState<Record<string, boolean>>({ overview: true });
  const [expandedChildren, setExpandedChildren] = useState<Record<string, boolean>>({});
  const [replayOpen, setReplayOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = document.activeElement?.tagName.toLowerCase();
      if (tag === "input" || tag === "textarea") return;
      const hit = SECTIONS.find((s) => s.key === e.key.toLowerCase());
      if (hit !== undefined) setOpen((o) => ({ ...o, [hit.id]: o[hit.id] !== true }));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const index = RUNS.findIndex((r) => r.id === runId);
  const prev = index > 0 ? RUNS[index - 1] : undefined;
  const next = index >= 0 && index < RUNS.length - 1 ? RUNS[index + 1] : undefined;

  const end = detail.finishedOffset ?? detail.traceEnd;
  let parked = 0;
  const countParked = (spans: Span[]) => {
    for (const s of spans) {
      if (s.kind === "wait" || s.kind === "gap") parked += s.end - s.start;
      if (s.children !== undefined && s.kind !== "child") countParked(s.children);
    }
  };
  countParked(detail.spans);

  return (
    <>
      <div className="mb-4 flex items-center gap-2">
        <button
          type="button"
          onClick={onClose}
          className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          runs
        </button>
        <span className="ml-auto flex items-center gap-1">
          <button
            type="button"
            disabled={prev === undefined}
            onClick={() => prev !== undefined && onOpen(prev.id)}
            className="flex h-6 w-6 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-30"
            title="Previous run"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            disabled={next === undefined}
            onClick={() => next !== undefined && onOpen(next.id)}
            className="flex h-6 w-6 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-30"
            title="Next run"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => setCancelOpen(true)}
          >
            <Ban className="h-3.5 w-3.5" />
            Cancel
          </Button>
          <Button size="sm" className="h-7 px-2 text-xs" onClick={() => setReplayOpen(true)}>
            <RotateCcw className="h-3.5 w-3.5" />
            Replay
          </Button>
        </span>
      </div>

      <div className="mb-6 flex items-center gap-3">
        <KindIcon kind={detail.kind} className="h-4 w-4" />
        <div className="min-w-0">
          <h2 className="truncate text-lg font-medium">{detail.taskId}</h2>
          <p className="font-mono text-[11px] text-muted-foreground">{detail.id}</p>
        </div>
        <StatusChip status={detail.status} className="ml-auto" />
      </div>

      {/* Lifecycle deltas, read as a caption above the spine */}
      <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-1 border-y border-border py-2 font-mono text-[11px]">
        <span className="text-muted-foreground">
          Triggered <span className="text-foreground">{clock(detail.triggeredAt)}</span>
        </span>
        <span className="text-muted-foreground">
          Dequeued{" "}
          <span className="text-foreground">
            {clock(detail.triggeredAt + detail.dequeuedOffset)}
          </span>{" "}
          <span className="text-status-warning">+{ms(detail.dequeuedOffset)}</span>
        </span>
        <span className="text-muted-foreground">
          Started{" "}
          <span className="text-foreground">{clock(detail.triggeredAt + detail.startedOffset)}</span>{" "}
          <span className="text-status-warning">
            +{ms(detail.startedOffset - detail.dequeuedOffset)}
          </span>
        </span>
        <span className="text-muted-foreground">
          {detail.finishedOffset === undefined ? "Running" : "Finished"}{" "}
          <span className="text-foreground">
            {detail.finishedOffset === undefined
              ? "in flight"
              : clock(detail.triggeredAt + detail.finishedOffset)}
          </span>{" "}
          <span className="text-status-warning">+{ms(end - detail.startedOffset)}</span>
        </span>
        <span className="ml-auto text-muted-foreground">
          {ms(detail.traceEnd)} wall,{" "}
          <span className="text-status-success">{ms(detail.traceEnd - parked)} billed</span>
        </span>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1">
        {SPAN_LEGEND.map((l) => (
          <span key={l.label} className="inline-flex items-center gap-1.5 text-[10px] text-muted-foreground">
            <LegendSwatchC swatch={l.swatch} hatch={l.hatch} />
            {l.label}
          </span>
        ))}
      </div>

      {/* The spine */}
      <div className="relative pl-4">
        {detail.spans.map((span) => (
          <SpineNodeC
            key={span.id}
            span={span}
            total={detail.traceEnd}
            expandedChildren={expandedChildren}
            onToggleChild={(id) =>
              setExpandedChildren((s) => ({ ...s, [id]: s[id] !== true }))
            }
          />
        ))}
        <div className="flex items-center gap-3 pt-1">
          <span
            className={cn(
              "-ml-[7px] h-3.5 w-3.5 rounded-full border-2 border-background",
              detail.status === "failed" ? "bg-status-error" : "bg-status-success"
            )}
          />
          <span className="font-mono text-xs">
            {detail.finishedOffset === undefined ? "still running" : "finished"}
            <span className="ml-2 text-muted-foreground">{ms(detail.traceEnd)} total</span>
          </span>
        </div>
      </div>

      {/* Inspector expands inline */}
      <div className="mt-8 space-y-2">
        {SECTIONS.map((s) => (
          <div key={s.id} className="border border-border">
            <button
              type="button"
              onClick={() => setOpen((o) => ({ ...o, [s.id]: o[s.id] !== true }))}
              className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-muted/40"
            >
              <ChevronRight
                className={cn(
                  "h-3.5 w-3.5 text-muted-foreground transition-transform",
                  open[s.id] === true && "rotate-90"
                )}
              />
              <span className="text-xs font-medium">{s.label}</span>
              <Kbd className="ml-auto">{s.key}</Kbd>
            </button>
            {open[s.id] === true && (
              <div className="space-y-3 border-t border-border p-3">
                {s.id === "overview" && <OverviewC detail={detail} />}
                {s.id === "detail" && <DetailC detail={detail} onOpen={onOpen} />}
                {s.id === "context" && <JsonPanel title="Run context" data={detail.context} />}
                {s.id === "logs" && <LogsC detail={detail} />}
              </div>
            )}
          </div>
        ))}
      </div>

      <ReplayDialogC open={replayOpen} onOpenChange={setReplayOpen} detail={detail} />
      <CancelDialogC open={cancelOpen} onOpenChange={setCancelOpen} />
    </>
  );
}

function LegendSwatchC({ swatch, hatch }: { swatch?: string; hatch?: "warning" | "muted" }) {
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

function SpineNodeC({
  span,
  total,
  expandedChildren,
  onToggleChild,
  depth = 0,
}: {
  span: Span;
  total: number;
  expandedChildren: Record<string, boolean>;
  onToggleChild: (id: string) => void;
  depth?: number;
}) {
  const visual = spanVisual(span);
  const height = spineHeight(span, total);
  const barLeft = (span.start / total) * 100;
  const barWidth = Math.max(((span.end - span.start) / total) * 100, 0.6);
  const parked = span.kind === "wait" || span.kind === "gap";
  const isChild = span.kind === "child";
  const childOpen = expandedChildren[span.id] === true;

  return (
    <div className="relative" style={{ marginLeft: depth * 16 }}>
      {/* Spine segment, proportional to elapsed time */}
      <div
        className={cn("absolute left-0 top-0 w-0.5", parked ? "" : "bg-border")}
        style={{
          height,
          ...(parked
            ? {
                backgroundImage:
                  "repeating-linear-gradient(180deg, hsl(var(--status-warning) / 0.7) 0 3px, transparent 3px 7px)",
              }
            : {}),
        }}
      />
      <div className="flex gap-3 pb-3" style={{ minHeight: height }}>
        <span
          className={cn(
            "-ml-[5px] mt-2 h-2.5 w-2.5 shrink-0 rounded-full border-2 border-background",
            span.status === "failed"
              ? "bg-status-error"
              : span.status === "running"
                ? "bg-status-active"
                : parked
                  ? "bg-status-warning"
                  : "bg-muted-foreground"
          )}
        />
        <div
          className={cn(
            "min-w-0 flex-1 border bg-card px-3 py-2",
            span.status === "failed" ? "border-status-error/40" : "border-border",
            parked && "border-dashed bg-transparent"
          )}
        >
          <div className="flex items-baseline gap-2">
            {isChild && (
              <button
                type="button"
                onClick={() => onToggleChild(span.id)}
                className="text-muted-foreground"
              >
                <ChevronRight
                  className={cn("h-3 w-3 transition-transform", childOpen && "rotate-90")}
                />
              </button>
            )}
            <span
              className={cn(
                "font-mono text-xs",
                span.status === "failed" && "text-status-error",
                parked && "text-muted-foreground"
              )}
            >
              {span.label}
            </span>
            {span.note !== undefined && (
              <span className="font-mono text-[10px] text-muted-foreground">{span.note}</span>
            )}
            <span className="ml-auto font-mono text-[11px] tabular-nums text-muted-foreground">
              {ms(span.end - span.start)}
            </span>
          </div>

          {/* Same shared time axis as every other card */}
          <div className="relative mt-1.5 h-1.5 w-full bg-muted/60">
            <span
              className={cn("absolute top-0 h-1.5", visual.className)}
              style={{ left: `${barLeft}%`, width: `${barWidth}%`, ...visual.style }}
            />
          </div>

          {isChild && childOpen && span.children !== undefined && (
            <div className="mt-2 space-y-1 border-l border-border pl-3">
              {span.children.map((c) => (
                <div key={c.id} className="flex items-baseline gap-2">
                  <span
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full",
                      c.status === "failed" ? "bg-status-error" : "bg-status-success"
                    )}
                  />
                  <span className="font-mono text-[11px]">{c.label}</span>
                  <span className="ml-auto font-mono text-[10px] tabular-nums text-muted-foreground">
                    {ms(c.end - c.start)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {!isChild &&
        span.children?.map((c) => (
          <SpineNodeC
            key={c.id}
            span={c}
            total={total}
            expandedChildren={expandedChildren}
            onToggleChild={onToggleChild}
            depth={depth + 1}
          />
        ))}
    </div>
  );
}

function OverviewC({ detail }: { detail: FakeRunDetail }) {
  return (
    <>
      {detail.error !== undefined && <ErrorCard error={detail.error} />}
      {detail.attemptErrors !== undefined && (
        <div className="border border-border">
          {detail.attemptErrors.map((a) => (
            <div
              key={a.attempt}
              className="flex items-baseline gap-2 border-b border-border/50 px-3 py-1.5 text-[11px] last:border-b-0"
            >
              <span className="font-mono text-muted-foreground">attempt {a.attempt}</span>
              <span className="font-mono text-status-error">{a.name}</span>
              <span className="truncate text-muted-foreground">{a.message}</span>
              <span className="ml-auto font-mono text-[10px] tabular-nums text-muted-foreground">
                {ms(a.atOffset)}
              </span>
            </div>
          ))}
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <JsonPanel title="Payload" data={detail.payload} />
        <JsonPanel title="Output" data={detail.output ?? { pending: true }} />
      </div>
    </>
  );
}

function DetailC({ detail, onOpen }: { detail: FakeRunDetail; onOpen: (id: string) => void }) {
  const link = (value: string | undefined) =>
    value === undefined ? (
      <span className="text-muted-foreground">none</span>
    ) : (
      <button
        type="button"
        onClick={() => onOpen(value)}
        className="text-status-active hover:underline"
      >
        {value}
      </button>
    );

  const entries: [string, ReactNode][] = [
    ["Run ID", detail.id],
    ["Task", <span className="text-status-active hover:underline">{detail.taskId}</span>],
    [
      "Queue",
      `${detail.queue}${detail.concurrencyKey !== undefined ? ` / ${detail.concurrencyKey}` : ""}`,
    ],
    ["Idempotency key", detail.idempotencyKey ?? "none"],
    [
      "Tags",
      <span className="flex flex-wrap gap-1">
        {detail.tags.map((t) => (
          <Badge key={t} variant="secondary" className="h-4 px-1 text-[9px]">
            {t}
          </Badge>
        ))}
      </span>,
    ],
    ["Retry policy", detail.retryPolicy],
    ["Attempts", `${detail.attemptCount} of ${detail.maxAttempts}`],
    ["Parent run", link(detail.parentRunId)],
    ["Root run", link(detail.rootRunId)],
    ["Child run", link(detail.childRunId)],
    ["Replay of", link(detail.replayOf)],
    ["Environment", detail.environment],
    ["Schedule origin", detail.scheduleId ?? "none"],
    ["Version", detail.version],
  ];

  return (
    <dl className="grid grid-cols-2 gap-x-6">
      {entries.map(([label, value]) => (
        <div key={label} className="flex gap-2 border-b border-border/40 py-1.5 text-[11px]">
          <dt className="w-32 shrink-0 text-muted-foreground">{label}</dt>
          <dd className="min-w-0 break-all font-mono">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function LogsC({ detail }: { detail: FakeRunDetail }) {
  return (
    <div className="font-mono text-[11px] leading-relaxed">
      {detail.logs.map((l) => (
        <div key={l.seq} className="flex items-baseline gap-2 py-0.5">
          <span className="w-14 shrink-0 tabular-nums text-muted-foreground/60">
            {ms(l.atOffset)}
          </span>
          <span className={cn("w-9 shrink-0 uppercase", logLevelClass(l.level))}>{l.level}</span>
          {l.pass > 1 && (
            <Badge variant="outline" className="h-4 shrink-0 px-1 text-[9px]" title="Replay pass">
              pass {l.pass}
            </Badge>
          )}
          <span className="break-all">{l.message}</span>
        </div>
      ))}
    </div>
  );
}

function ReplayDialogC({
  open,
  onOpenChange,
  detail,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  detail: FakeRunDetail;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Replay {detail.shortId}</DialogTitle>
          <DialogDescription>
            The payload is editable. A fresh run starts and links back to this one.
          </DialogDescription>
        </DialogHeader>
        <textarea
          defaultValue={JSON.stringify(detail.payload, null, 2)}
          spellCheck={false}
          className="min-h-40 w-full border border-input bg-transparent px-3 py-2 font-mono text-xs focus-visible:outline-none"
        />
        <p className="text-[11px] text-muted-foreground">
          Validates against the task schema before the run is queued.
        </p>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => onOpenChange(false)}>Replay</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CancelDialogC({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Cancel this run?</DialogTitle>
          <DialogDescription>
            The executing step finishes and its result is discarded. Afterwards the run can only be
            replayed.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Keep running
          </Button>
          <Button variant="destructive" onClick={() => onOpenChange(false)}>
            Cancel run
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ metrics */

function MetricsC() {
  const maxLatency = Math.max(...TASK_LATENCY.map((t) => t.p95));
  return (
    <div className="space-y-8">
      <div>
        <h2 className="text-lg font-medium">Metrics</h2>
        <p className="text-xs text-muted-foreground">Last 24 hours, production</p>
      </div>

      <section>
        <div className="mb-2 flex items-baseline">
          <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            Runs by status
          </h3>
          <ChartLegend className="ml-auto" />
        </div>
        <StackedArea data={HOURLY} height={200} />
      </section>

      <section className="grid grid-cols-3 gap-4">
        {METRIC_TILES.map((t) => (
          <div key={t.label} className="border-l-2 border-border pl-3">
            <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
              {t.label}
            </div>
            <div className="text-2xl font-semibold tabular-nums">{t.value}</div>
            <div
              className={cn(
                "font-mono text-[11px]",
                t.tone === "bad" && "text-status-error",
                t.tone === "good" && "text-status-success",
                t.tone === "neutral" && "text-muted-foreground"
              )}
            >
              {t.delta}
            </div>
          </div>
        ))}
      </section>

      <section>
        <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Duration per task, p50 and p95
        </h3>
        <div className="space-y-2.5">
          {TASK_LATENCY.map((t) => (
            <div key={t.task}>
              <div className="flex items-baseline gap-2 font-mono text-[11px]">
                <span>{t.task}</span>
                <span className="text-muted-foreground">{t.runs.toLocaleString()} runs</span>
                <span
                  className={cn(
                    "ml-auto tabular-nums",
                    t.failRate > 5 ? "text-status-error" : "text-muted-foreground"
                  )}
                >
                  {t.failRate.toFixed(1)}% failed
                </span>
              </div>
              <div className="mt-1 flex items-center gap-2">
                <div className="h-1.5 flex-1 bg-muted">
                  <div
                    className="h-full bg-status-active"
                    style={{ width: `${(t.p50 / maxLatency) * 100}%` }}
                  />
                </div>
                <span className="w-12 shrink-0 text-right font-mono text-[10px] tabular-nums text-status-active">
                  {ms(t.p50)}
                </span>
              </div>
              <div className="mt-0.5 flex items-center gap-2">
                <div className="h-1.5 flex-1 bg-muted">
                  <div
                    className="h-full bg-status-warning"
                    style={{ width: `${(t.p95 / maxLatency) * 100}%` }}
                  />
                </div>
                <span className="w-12 shrink-0 text-right font-mono text-[10px] tabular-nums text-status-warning">
                  {ms(t.p95)}
                </span>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section>
        <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Queue depth
        </h3>
        <div className="grid grid-cols-2 gap-x-6 gap-y-2">
          {QUEUE_DEPTHS.map((q) => (
            <div key={q.queue} className="flex items-center gap-3">
              <span className="w-20 shrink-0 font-mono text-[11px]">{q.queue}</span>
              <Sparkline
                series={q.series}
                tone={q.current > q.concurrency * 3 ? "error" : "active"}
                className="flex-1"
              />
              <span
                className={cn(
                  "w-14 shrink-0 text-right font-mono text-[11px] tabular-nums",
                  q.current > q.concurrency * 3 ? "text-status-error" : "text-muted-foreground"
                )}
              >
                {q.current}/{q.concurrency}
              </span>
            </div>
          ))}
        </div>
      </section>

      <section>
        <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Alert activity
        </h3>
        <div className="relative space-y-3 border-l border-border pl-4">
          {ALERT_FEED.map((a) => (
            <div key={a.id} className="relative">
              <span
                className={cn(
                  "absolute -left-[21px] top-1.5 h-2 w-2 rounded-full border-2 border-background",
                  a.severity === "critical" && "bg-status-error",
                  a.severity === "warning" && "bg-status-warning",
                  a.severity === "resolved" && "bg-status-success"
                )}
              />
              <div className="text-sm">{a.title}</div>
              <div className="text-xs text-muted-foreground">{a.detail}</div>
              <div className="font-mono text-[10px] text-muted-foreground/70">
                {ago(NOW - a.atOffset, NOW)}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

function PaletteC({ onClose }: { onClose: () => void }) {
  const groups = [...new Set(COMMAND_PALETTE_ITEMS.map((i) => i.group))];
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-background/80 pt-28 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="w-[600px] border border-border bg-popover shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-4 py-3">
          <Search className="h-4 w-4 text-muted-foreground" />
          <input
            autoFocus
            placeholder="What do you want to do?"
            className="flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground"
          />
          <Kbd>esc</Kbd>
        </div>
        <div className="max-h-80 overflow-auto border-t border-border py-1">
          {groups.map((g) => (
            <div key={g}>
              <div className="px-4 py-1 text-[10px] uppercase tracking-wider text-muted-foreground">
                {g}
              </div>
              {COMMAND_PALETTE_ITEMS.filter((i) => i.group === g).map((i) => (
                <div
                  key={i.label}
                  className="flex items-center gap-2 px-4 py-2 text-sm hover:bg-accent"
                >
                  {i.label}
                  {i.hint !== undefined && <Kbd className="ml-auto">{i.hint}</Kbd>}
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

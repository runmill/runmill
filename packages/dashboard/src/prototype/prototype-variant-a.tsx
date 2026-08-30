/**
 * THROWAWAY PROTOTYPE, variant A: "trace-first split". This is the winning
 * direction, refined.
 *
 * Persistent left nav rail with the environment switcher, runs as a dense
 * table, and a run detail that splits into a trace waterfall on the left and a
 * keyboard tabbed inspector on the right. Logs are interleaved into the trace
 * rather than sitting in a tab, selecting a span drives the inspector, the
 * metrics screen leads with variant B's area chart and live strip, replay opens
 * in a right side sheet, and every meaningful piece of view state lives in the
 * URL through nuqs.
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  ArrowLeft,
  Ban,
  Bell,
  Boxes,
  CalendarClock,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns3,
  Command,
  KeyRound,
  Layers,
  LayoutDashboard,
  ListFilter,
  Play,
  RotateCcw,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  parseAsArrayOf,
  parseAsBoolean,
  parseAsString,
  parseAsStringLiteral,
  useQueryState,
} from "nuqs";
import { type ReactNode, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  ALERT_FEED,
  COLUMNS,
  COMMAND_PALETTE_ITEMS,
  ENVIRONMENTS,
  flattenSpans,
  getRunDetail,
  GLOBAL_STATS,
  HOURLY,
  KEY_HINTS,
  METRIC_TILES,
  MORE_FILTERS,
  NAV,
  NOW,
  QUEUE_DEPTHS,
  QUEUE_IDS,
  RUNS,
  STATUS_COUNTS,
  STUB_COPY,
  TAG_IDS,
  TASK_IDS,
  TASK_LATENCY,
  TIME_RANGES,
  type FakeRunDetail,
  type LogLine,
  type NavId,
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
  LatencyBars,
  LegendSwatch,
  logLevelClass,
  ms,
  Sparkline,
  SPAN_LEGEND,
  spanVisual,
  StackedArea,
  StatusChip,
  StatusDot,
} from "./prototype-ui";

const NAV_ICONS: Record<NavId, typeof Play> = {
  runs: Play,
  tasks: LayoutDashboard,
  queues: Layers,
  schedules: CalendarClock,
  batches: Boxes,
  tokens: KeyRound,
  alerts: Bell,
  metrics: SlidersHorizontal,
};

const NAV_IDS = [
  "runs",
  "tasks",
  "queues",
  "schedules",
  "batches",
  "tokens",
  "alerts",
  "metrics",
] as const;

const ENV_IDS = ["production", "staging", "preview:pr-42"] as const;
const TAB_IDS = ["overview", "detail", "context"] as const;
const LOG_MODES = ["all", "errors", "off"] as const;
const METRIC_RANGES = ["6h", "12h", "24h"] as const;

const LABEL_WIDTH = 260;
const ROOT_SPAN_ID = "__run";

/** Query state shared by the shell and the screens under it. */
function useNavState() {
  return useQueryState("nav", parseAsStringLiteral(NAV_IDS).withDefault("runs"));
}

function useRunState() {
  return useQueryState("run", parseAsString.withOptions({ history: "push" }));
}

/** True while a modal or sheet owns the keyboard. */
function dialogIsOpen(): boolean {
  return document.querySelector("[role='dialog']") !== null;
}

function typingInAField(): boolean {
  const tag = document.activeElement?.tagName.toLowerCase();
  return tag === "input" || tag === "textarea";
}

export function PrototypeVariantA() {
  const [nav, setNav] = useNavState();
  const [runId, setRunId] = useRunState();
  const [env, setEnv] = useQueryState(
    "env",
    parseAsStringLiteral(ENV_IDS).withDefault("production")
  );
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

  const goto = (id: NavId) => {
    void setNav(id);
    void setRunId(null);
  };

  return (
    <div className="flex h-full bg-background text-foreground">
      {/* Nav rail */}
      <aside className="flex w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar">
        <div className="flex h-12 items-center gap-2 border-b border-sidebar-border px-3">
          <div className="h-4 w-4 bg-foreground" />
          <span className="text-sm font-semibold">Runmill</span>
          <Badge variant="outline" className="ml-auto text-[10px]">
            v0.9
          </Badge>
        </div>

        <div className="border-b border-sidebar-border p-2">
          <div className="mb-1 px-1 text-[10px] uppercase tracking-wider text-muted-foreground">
            Environment
          </div>
          <Select
            value={env}
            onValueChange={(v) => void setEnv(v as (typeof ENV_IDS)[number])}
          >
            <SelectTrigger className="h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ENVIRONMENTS.map((e) => (
                <SelectItem key={e.id} value={e.id} className="text-xs">
                  {e.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <nav className="flex-1 space-y-0.5 overflow-auto p-2">
          {NAV.map((item) => {
            const Icon = NAV_ICONS[item.id];
            const active = nav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => goto(item.id)}
                className={cn(
                  "flex h-8 w-full items-center gap-2 px-2 text-sm",
                  active
                    ? "bg-secondary font-medium text-secondary-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground"
                )}
              >
                <Icon className="h-4 w-4" />
                {item.label}
                {item.badge !== undefined && (
                  <span className="ml-auto font-mono text-[10px] tabular-nums text-muted-foreground">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <button
          type="button"
          onClick={() => setPalette(true)}
          className="flex h-9 items-center gap-2 border-t border-sidebar-border px-3 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Command className="h-4 w-4" />
          Search
          <Kbd className="ml-auto">cmd K</Kbd>
        </button>

        <div className="grid grid-cols-2 gap-x-2 gap-y-1 border-t border-sidebar-border px-3 py-2">
          {KEY_HINTS.map((h) => (
            <div key={h.keys} className="flex items-center gap-1 text-[10px] text-muted-foreground">
              <Kbd>{h.keys}</Kbd>
              <span className="truncate">{h.label}</span>
            </div>
          ))}
        </div>
      </aside>

      {/* Content */}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {nav === "runs" && runId === null && <RunsTableA />}
        {nav === "runs" && runId !== null && <RunDetailA runId={runId} />}
        {nav === "metrics" && <MetricsA />}
        {nav !== "runs" && nav !== "metrics" && <StubA nav={nav} />}
      </main>

      {palette && <PaletteA onClose={() => setPalette(false)} />}
    </div>
  );
}

/* ---------------------------------------------------------------- runs list */

const DEFAULT_HIDDEN = ["version", "concurrencyKey"];

function RunsTableA() {
  const [, setRunId] = useRunState();

  const [status, setStatus] = useQueryState("status", parseAsString.withDefault("all"));
  const [task, setTask] = useQueryState("task", parseAsString.withDefault("all"));
  const [queue, setQueue] = useQueryState("queue", parseAsString.withDefault("all"));
  const [tag, setTag] = useQueryState("tag", parseAsString.withDefault("all"));
  const [range, setRange] = useQueryState("range", parseAsString.withDefault("24h"));
  const [rootOnly, setRootOnly] = useQueryState("root", parseAsBoolean.withDefault(false));
  const [more, setMore] = useQueryState("morefilters", parseAsBoolean.withDefault(false));
  const [colPicker, setColPicker] = useQueryState("colpicker", parseAsBoolean.withDefault(false));
  const [hidden, setHidden] = useQueryState(
    "hide",
    parseAsArrayOf(parseAsString).withDefault(DEFAULT_HIDDEN)
  );

  // Bulk selection is transient, so it stays out of the URL on purpose.
  const [selected, setSelected] = useState<Record<string, boolean>>({});

  const shows = (id: string) => !hidden.includes(id);
  const toggleColumn = (id: string) =>
    void setHidden(hidden.includes(id) ? hidden.filter((h) => h !== id) : [...hidden, id]);

  const rows = RUNS.filter(
    (r) =>
      (status === "all" || r.status === status) &&
      (task === "all" || r.taskId === task) &&
      (queue === "all" || r.queue === queue) &&
      (tag === "all" || r.tags.includes(tag)) &&
      (!rootOnly || r.parentRunId === undefined)
  );

  const selectedCount = Object.values(selected).filter(Boolean).length;
  const allChecked = rows.length > 0 && rows.every((r) => selected[r.id] === true);

  return (
    <>
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
        <h2 className="text-sm font-semibold">Runs</h2>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {rows.length} of {RUNS.length}
        </span>
        <span className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
          <StatusDot status="running" live />
          live
        </span>
      </header>

      <div className="shrink-0 border-b border-border px-4 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <Select value={status} onValueChange={(v) => void setStatus(v)}>
            <SelectTrigger className="h-7 w-[130px] text-xs">
              <SelectValue placeholder="Status" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all" className="text-xs">
                All statuses
              </SelectItem>
              {STATUS_COUNTS.map((s) => (
                <SelectItem key={s.status} value={s.status} className="text-xs">
                  {s.status} ({s.count})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={task} onValueChange={(v) => void setTask(v)}>
            <SelectTrigger className="h-7 w-[190px] text-xs">
              <SelectValue placeholder="Task" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all" className="text-xs">
                All tasks
              </SelectItem>
              {TASK_IDS.map((t) => (
                <SelectItem key={t} value={t} className="text-xs">
                  {t}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={queue} onValueChange={(v) => void setQueue(v)}>
            <SelectTrigger className="h-7 w-[120px] text-xs">
              <SelectValue placeholder="Queue" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all" className="text-xs">
                All queues
              </SelectItem>
              {QUEUE_IDS.map((q) => (
                <SelectItem key={q} value={q} className="text-xs">
                  {q}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={tag} onValueChange={(v) => void setTag(v)}>
            <SelectTrigger className="h-7 w-[130px] text-xs">
              <SelectValue placeholder="Tags" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all" className="text-xs">
                All tags
              </SelectItem>
              {TAG_IDS.map((t) => (
                <SelectItem key={t} value={t} className="text-xs">
                  {t}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={range} onValueChange={(v) => void setRange(v)}>
            <SelectTrigger className="h-7 w-[80px] text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TIME_RANGES.map((r) => (
                <SelectItem key={r} value={r} className="text-xs">
                  {r}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Button
            variant={rootOnly ? "secondary" : "outline"}
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => void setRootOnly(!rootOnly)}
          >
            Root runs only
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => void setMore(!more)}
          >
            <ListFilter className="h-3.5 w-3.5" />
            More filters
            <ChevronDown className={cn("h-3 w-3 transition-transform", more && "rotate-180")} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto h-7 px-2 text-xs"
            onClick={() => void setColPicker(!colPicker)}
          >
            <Columns3 className="h-3.5 w-3.5" />
            Columns
          </Button>
        </div>

        {more && (
          <div className="mt-2 grid grid-cols-5 gap-2 border border-border bg-muted/30 p-2">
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

        {colPicker && (
          <div className="mt-2 flex flex-wrap gap-3 border border-border bg-muted/30 p-2">
            {COLUMNS.map((c) => (
              <label
                key={c.id}
                className={cn(
                  "flex items-center gap-1.5 text-xs",
                  c.locked === true && "opacity-50"
                )}
              >
                <input
                  type="checkbox"
                  checked={c.locked === true ? true : shows(c.id)}
                  disabled={c.locked === true}
                  onChange={() => toggleColumn(c.id)}
                />
                {c.label}
              </label>
            ))}
          </div>
        )}
      </div>

      {selectedCount > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-secondary px-4 py-1.5">
          <span className="text-xs font-medium tabular-nums">{selectedCount} selected</span>
          <Button variant="outline" size="sm" className="h-7 px-2 text-xs">
            Bulk actions
            <ChevronDown className="h-3 w-3" />
          </Button>
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs">
            <Ban className="h-3.5 w-3.5" />
            Cancel
          </Button>
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs">
            <RotateCcw className="h-3.5 w-3.5" />
            Replay
          </Button>
          <button
            type="button"
            className="ml-auto text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setSelected({})}
          >
            Clear
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full text-sm">
          <thead className="sticky top-0 z-10 bg-background">
            <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
              <th className="w-8 px-3 py-2">
                <input
                  type="checkbox"
                  checked={allChecked}
                  onChange={() =>
                    setSelected(
                      allChecked ? {} : Object.fromEntries(rows.map((r) => [r.id, true]))
                    )
                  }
                />
              </th>
              <th className="py-2 pr-4 font-medium">Run</th>
              <th className="py-2 pr-4 font-medium">Task</th>
              <th className="py-2 pr-4 font-medium">Status</th>
              {shows("created") && <th className="py-2 pr-4 font-medium">Created</th>}
              {shows("queueTime") && <th className="py-2 pr-4 text-right font-medium">Queue</th>}
              {shows("duration") && <th className="py-2 pr-4 text-right font-medium">Duration</th>}
              {shows("attempts") && <th className="py-2 pr-4 text-right font-medium">Att</th>}
              {shows("queue") && <th className="py-2 pr-4 font-medium">Queue name</th>}
              {shows("concurrencyKey") && (
                <th className="py-2 pr-4 font-medium">Concurrency key</th>
              )}
              {shows("version") && <th className="py-2 pr-4 font-medium">Version</th>}
              {shows("tags") && <th className="py-2 pr-4 font-medium">Tags</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((run) => (
              <tr
                key={run.id}
                onClick={() => void setRunId(run.id)}
                className="cursor-pointer border-b border-border/60 hover:bg-muted/50"
              >
                <td className="px-3 py-1.5" onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox"
                    checked={selected[run.id] === true}
                    onChange={() =>
                      setSelected((s) => ({ ...s, [run.id]: s[run.id] !== true }))
                    }
                  />
                </td>
                <td className="py-1.5 pr-4 font-mono text-xs">{run.shortId}</td>
                <td className="py-1.5 pr-4">
                  <span className="flex items-center gap-1.5">
                    <KindIcon kind={run.kind} />
                    <span className="text-xs font-medium">{run.taskId}</span>
                    {run.isRoot && (
                      <Badge variant="outline" className="h-4 px-1 text-[9px] uppercase">
                        Root
                      </Badge>
                    )}
                  </span>
                </td>
                <td className="py-1.5 pr-4">
                  <StatusChip status={run.status} live={run.live} />
                </td>
                {shows("created") && (
                  <td className="py-1.5 pr-4 text-xs text-muted-foreground">
                    {ago(run.createdAt, NOW)}
                  </td>
                )}
                {shows("queueTime") && (
                  <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums text-muted-foreground">
                    {ms(run.queueMs)}
                  </td>
                )}
                {shows("duration") && (
                  <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums">
                    {run.durationMs === 0 ? "" : ms(run.durationMs)}
                  </td>
                )}
                {shows("attempts") && (
                  <td
                    className={cn(
                      "py-1.5 pr-4 text-right font-mono text-xs tabular-nums",
                      run.attempts > 1 ? "text-status-warning" : "text-muted-foreground"
                    )}
                  >
                    {run.attempts}
                  </td>
                )}
                {shows("queue") && (
                  <td className="py-1.5 pr-4 font-mono text-xs text-muted-foreground">
                    {run.queue}
                  </td>
                )}
                {shows("concurrencyKey") && (
                  <td className="py-1.5 pr-4 font-mono text-xs text-muted-foreground">
                    {run.concurrencyKey ?? ""}
                  </td>
                )}
                {shows("version") && (
                  <td className="py-1.5 pr-4 font-mono text-xs text-muted-foreground">
                    20260828.3
                  </td>
                )}
                {shows("tags") && (
                  <td className="py-1.5 pr-4">
                    <span className="flex flex-wrap gap-1">
                      {run.tags.map((t) => (
                        <Badge
                          key={t}
                          variant="secondary"
                          className="h-4 px-1 font-mono text-[9px]"
                        >
                          {t}
                        </Badge>
                      ))}
                    </span>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

/* -------------------------------------------------------------- run detail */

const TABS = [
  { id: "overview", label: "Overview", key: "1" },
  { id: "detail", label: "Detail", key: "2" },
  { id: "context", label: "Context", key: "3" },
];

/** One row of the waterfall: a span, an interleaved log line, or the run root. */
type TraceRow =
  | { type: "root" }
  | { type: "span"; span: Span; depth: number }
  | { type: "log"; log: LogLine; depth: number };

function RunDetailA({ runId }: { runId: string }) {
  const [, setRunId] = useRunState();
  const [tab, setTab] = useQueryState(
    "tab",
    parseAsStringLiteral(TAB_IDS).withDefault("overview")
  );
  const [spanId, setSpanId] = useQueryState("span", parseAsString);
  const [logMode, setLogMode] = useQueryState(
    "logs",
    parseAsStringLiteral(LOG_MODES).withDefault("all")
  );
  const [expanded, setExpanded] = useQueryState(
    "expand",
    parseAsArrayOf(parseAsString).withDefault([])
  );
  const [replayOpen, setReplayOpen] = useQueryState(
    "replay",
    parseAsBoolean.withDefault(false)
  );
  const [cancelOpen, setCancelOpen] = useState(false);

  const detail = getRunDetail(runId);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typingInAField() || dialogIsOpen()) return;
      const hit = TABS.find((t) => t.key === e.key);
      if (hit !== undefined) void setTab(hit.id as (typeof TAB_IDS)[number]);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setTab]);

  const index = RUNS.findIndex((r) => r.id === runId);
  const prev = index > 0 ? RUNS[index - 1] : undefined;
  const next = index >= 0 && index < RUNS.length - 1 ? RUNS[index + 1] : undefined;

  const expandedMap: Record<string, boolean> = Object.fromEntries(
    expanded.map((id) => [id, true])
  );
  const spanRows = flattenSpans(detail.spans, expandedMap);
  const rows = interleaveLogs(spanRows, detail.logs, logMode);

  const selectedSpan =
    spanId === null || spanId === ROOT_SPAN_ID ? undefined : findSpan(detail.spans, spanId);
  const attemptBySpan = attemptIndex(detail.spans);

  const openSpan = (id: string) => {
    void setSpanId(id === ROOT_SPAN_ID ? null : id);
    void setTab("overview");
  };

  const goRun = (id: string) => {
    void setRunId(id);
    void setSpanId(null);
    void setExpanded([]);
  };

  return (
    <>
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          onClick={() => void setRunId(null)}
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <KindIcon kind={detail.kind} />
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold">{detail.taskId}</div>
          <div className="font-mono text-[10px] text-muted-foreground">{detail.id}</div>
        </div>
        <StatusChip status={detail.status} />
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            disabled={prev === undefined}
            title="Previous run"
            onClick={() => prev !== undefined && goRun(prev.id)}
          >
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            disabled={next === undefined}
            title="Next run"
            onClick={() => next !== undefined && goRun(next.id)}
          >
            <ChevronRight className="h-4 w-4" />
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => setCancelOpen(true)}
          >
            <Ban className="h-3.5 w-3.5" />
            Cancel
          </Button>
          <Button
            variant="default"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => void setReplayOpen(true)}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Replay
          </Button>
        </div>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_440px] overflow-hidden">
        {/* Trace */}
        <section className="flex min-h-0 flex-col overflow-hidden border-r border-border">
          <LifecycleStrip detail={detail} className="border-b border-border px-4 py-2.5" />

          <div className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-1.5">
            <span className="text-[10px] uppercase tracking-wider text-muted-foreground">
              Trace
            </span>
            <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
              {ms(detail.traceEnd)} wall, {ms(billedMs(detail))} billed
            </span>

            {/* Logs live in the trace, so their control lives in the trace toolbar. */}
            <span className="flex items-center border border-border">
              {LOG_MODES.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => void setLogMode(mode)}
                  className={cn(
                    "px-1.5 py-0.5 font-mono text-[10px]",
                    logMode === mode
                      ? "bg-foreground text-background"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                  title={
                    mode === "all"
                      ? "Show every log line in the trace"
                      : mode === "errors"
                        ? "Only error lines"
                        : "Hide log lines"
                  }
                >
                  {mode === "all" ? "logs" : mode}
                </button>
              ))}
            </span>

            <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1">
              {SPAN_LEGEND.map((l) => (
                <span
                  key={l.label}
                  className="inline-flex items-center gap-1.5 text-[10px] text-muted-foreground"
                >
                  <LegendSwatch swatch={l.swatch} hatch={l.hatch} />
                  {l.label}
                </span>
              ))}
            </div>
          </div>

          <TimeAxis total={detail.traceEnd} />

          <div className="min-h-0 flex-1 overflow-auto">
            <RootRow
              detail={detail}
              selected={spanId === null || spanId === ROOT_SPAN_ID}
              onSelect={() => openSpan(ROOT_SPAN_ID)}
            />
            {rows.map((row) =>
              row.type === "log" ? (
                <LogRow
                  key={`log-${row.log.seq}`}
                  log={row.log}
                  depth={row.depth}
                  total={detail.traceEnd}
                />
              ) : row.type === "span" ? (
                <WaterfallRow
                  key={row.span.id}
                  span={row.span}
                  depth={row.depth}
                  total={detail.traceEnd}
                  selected={spanId === row.span.id}
                  expanded={expanded.includes(row.span.id)}
                  onSelect={() => openSpan(row.span.id)}
                  onToggle={() =>
                    void setExpanded(
                      expanded.includes(row.span.id)
                        ? expanded.filter((id) => id !== row.span.id)
                        : [...expanded, row.span.id]
                    )
                  }
                />
              ) : null
            )}
          </div>
        </section>

        {/* Inspector */}
        <aside className="flex min-h-0 flex-col overflow-hidden">
          <div className="flex shrink-0 items-center gap-0.5 border-b border-border px-2 py-1.5">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => void setTab(t.id as (typeof TAB_IDS)[number])}
                className={cn(
                  "flex items-center gap-1.5 px-2 py-1 text-xs",
                  tab === t.id
                    ? "bg-secondary font-medium text-secondary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {t.label}
                <Kbd>{t.key}</Kbd>
              </button>
            ))}
            {selectedSpan !== undefined && (
              <button
                type="button"
                onClick={() => void setSpanId(null)}
                className="ml-auto flex items-center gap-1 px-1.5 text-[10px] text-muted-foreground hover:text-foreground"
                title="Back to the run"
              >
                <X className="h-3 w-3" />
                clear span
              </button>
            )}
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {tab === "overview" &&
              (selectedSpan === undefined ? (
                <RunOverview detail={detail} />
              ) : (
                <SpanInspector
                  span={selectedSpan}
                  detail={detail}
                  attempt={attemptBySpan.get(selectedSpan.id)}
                  onClear={() => void setSpanId(null)}
                />
              ))}
            {tab === "detail" && (
              <div className="min-h-0 flex-1 overflow-auto p-3">
                <InspectorDetail detail={detail} onOpen={goRun} />
              </div>
            )}
            {tab === "context" && (
              <div className="flex min-h-0 flex-1 flex-col p-3">
                <JsonPanel title="Run context" data={detail.context} grow />
              </div>
            )}
          </div>
        </aside>
      </div>

      <ReplaySheetA
        open={replayOpen}
        onOpenChange={(v) => void setReplayOpen(v)}
        detail={detail}
      />
      <CancelDialog open={cancelOpen} onOpenChange={setCancelOpen} />
    </>
  );
}

/* ------------------------------------------------------- trace composition */

function findSpan(spans: Span[], id: string): Span | undefined {
  for (const span of spans) {
    if (span.id === id) return span;
    if (span.children !== undefined) {
      const hit = findSpan(span.children, id);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/** Maps every span to the attempt number it executed under. */
function attemptIndex(spans: Span[], inherited?: number, into = new Map<string, number>()) {
  for (const span of spans) {
    const attempt = span.attempt ?? inherited;
    if (attempt !== undefined) into.set(span.id, attempt);
    if (span.children !== undefined) attemptIndex(span.children, attempt, into);
  }
  return into;
}

/**
 * Drops each log line under the deepest visible span that covers its timestamp,
 * which is how a log reads as belonging to the step that emitted it.
 */
function interleaveLogs(
  spanRows: { span: Span; depth: number }[],
  logs: LogLine[],
  mode: (typeof LOG_MODES)[number]
): TraceRow[] {
  const rows: TraceRow[] = spanRows.map((r) => ({ type: "span", span: r.span, depth: r.depth }));
  if (mode === "off") return rows;

  const visible = logs.filter((l) => (mode === "errors" ? l.level === "error" : true));
  const byOwner = new Map<number, LogLine[]>();

  for (const log of visible) {
    let owner = -1;
    let ownerDepth = -1;
    spanRows.forEach((r, i) => {
      const covers = log.atOffset >= r.span.start && log.atOffset <= r.span.end;
      if (covers && r.depth >= ownerDepth) {
        owner = i;
        ownerDepth = r.depth;
      }
    });
    if (owner === -1) owner = spanRows.length - 1;
    const list = byOwner.get(owner);
    if (list === undefined) byOwner.set(owner, [log]);
    else list.push(log);
  }

  const out: TraceRow[] = [];
  rows.forEach((row, i) => {
    out.push(row);
    const attached = byOwner.get(i);
    if (attached === undefined) return;
    const depth = row.type === "span" ? row.depth + 1 : 1;
    for (const log of [...attached].sort((a, b) => a.atOffset - b.atOffset)) {
      out.push({ type: "log", log, depth });
    }
  });
  return out;
}

function billedMs(detail: FakeRunDetail): number {
  let parked = 0;
  const walk = (spans: Span[]) => {
    for (const s of spans) {
      if (s.kind === "wait" || s.kind === "gap") parked += s.end - s.start;
      if (s.children !== undefined && s.kind !== "child") walk(s.children);
    }
  };
  walk(detail.spans);
  return Math.max(0, detail.traceEnd - parked);
}

function TimeAxis({ total }: { total: number }) {
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  return (
    <div className="flex shrink-0 border-b border-border">
      <div style={{ width: LABEL_WIDTH }} className="shrink-0" />
      <div className="relative h-5 flex-1">
        {ticks.map((t) => (
          <span
            key={t}
            className="absolute top-0 -translate-x-1/2 font-mono text-[10px] tabular-nums text-muted-foreground"
            style={{ left: `${t * 100}%` }}
          >
            {ms(total * t)}
          </span>
        ))}
      </div>
      <div className="w-20 shrink-0" />
    </div>
  );
}

function RootRow({
  detail,
  selected,
  onSelect,
}: {
  detail: FakeRunDetail;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "flex w-full items-center border-b border-border py-1 text-left hover:bg-muted/40",
        selected && "bg-secondary"
      )}
    >
      <span
        className="flex shrink-0 items-center gap-1.5 pr-2 pl-2"
        style={{ width: LABEL_WIDTH }}
      >
        <KindIcon kind={detail.kind} className="h-3 w-3" />
        <span className="truncate font-mono text-[11px] font-medium">{detail.taskId}</span>
        <Badge variant="outline" className="h-4 shrink-0 px-1 text-[9px] uppercase">
          run
        </Badge>
      </span>
      <span className="relative h-4 flex-1">
        <span
          className={cn(
            "absolute top-0 h-4 w-full",
            detail.status === "failed"
              ? "bg-status-error/30"
              : detail.status === "running"
                ? "bg-status-active/30"
                : "bg-foreground/15"
          )}
        />
      </span>
      <span className="w-20 shrink-0 pr-3 text-right font-mono text-[10px] tabular-nums text-muted-foreground">
        {ms(detail.traceEnd)}
      </span>
    </button>
  );
}

function WaterfallRow({
  span,
  depth,
  total,
  selected,
  expanded,
  onSelect,
  onToggle,
}: {
  span: Span;
  depth: number;
  total: number;
  selected: boolean;
  expanded: boolean;
  onSelect: () => void;
  onToggle: () => void;
}) {
  const visual = spanVisual(span);
  const left = (span.start / total) * 100;
  const width = Math.max(((span.end - span.start) / total) * 100, 0.4);

  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "flex w-full items-center border-b border-border/40 py-1 text-left hover:bg-muted/40",
        selected && "bg-secondary ring-1 ring-inset ring-foreground/20"
      )}
    >
      <span
        className="flex shrink-0 items-center gap-1 pr-2 pl-2"
        style={{ width: LABEL_WIDTH, paddingLeft: 8 + (depth + 1) * 12 }}
      >
        {span.kind === "child" && (
          <span
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
            className="text-muted-foreground"
          >
            <ChevronRight
              className={cn("h-3 w-3 transition-transform", expanded && "rotate-90")}
            />
          </span>
        )}
        <span
          className={cn(
            "truncate font-mono text-[11px]",
            span.status === "failed" ? "text-status-error" : "text-foreground",
            (span.kind === "wait" || span.kind === "gap" || span.kind === "queue") &&
              "text-muted-foreground"
          )}
          title={span.label}
        >
          {span.label}
        </span>
      </span>
      <span className="relative h-4 flex-1">
        <span
          className={cn("absolute top-0 h-4", visual.className)}
          style={{ left: `${left}%`, width: `${width}%`, ...visual.style }}
        />
      </span>
      <span className="w-20 shrink-0 pr-3 text-right font-mono text-[10px] tabular-nums text-muted-foreground">
        {ms(span.end - span.start)}
      </span>
    </button>
  );
}

function LogRow({ log, depth, total }: { log: LogLine; depth: number; total: number }) {
  const left = (log.atOffset / total) * 100;
  return (
    <div className="flex w-full items-center border-b border-border/20 py-[1px] hover:bg-muted/30">
      <span
        className="flex shrink-0 items-center gap-1.5 pr-2"
        style={{ width: LABEL_WIDTH, paddingLeft: 8 + (depth + 1) * 12 }}
      >
        <span
          className={cn(
            "h-1 w-1 shrink-0 rounded-full",
            log.level === "error"
              ? "bg-status-error"
              : log.level === "warn"
                ? "bg-status-warning"
                : log.level === "debug"
                  ? "bg-muted-foreground/50"
                  : "bg-status-active"
          )}
        />
        <span
          className={cn("truncate font-mono text-[10px]", logLevelClass(log.level))}
          title={log.message}
        >
          {log.message}
        </span>
        {log.pass > 1 && (
          <span
            className="shrink-0 border border-border px-1 font-mono text-[8px] text-muted-foreground"
            title="Emitted during a replay pass"
          >
            p{log.pass}
          </span>
        )}
      </span>
      <span className="relative h-3 flex-1">
        <span
          className={cn(
            "absolute top-0.5 h-2 w-px",
            log.level === "error"
              ? "bg-status-error"
              : log.level === "warn"
                ? "bg-status-warning"
                : "bg-muted-foreground/60"
          )}
          style={{ left: `${left}%` }}
        />
      </span>
      <span className="w-20 shrink-0 pr-3 text-right font-mono text-[9px] tabular-nums text-muted-foreground/60">
        {ms(log.atOffset)}
      </span>
    </div>
  );
}

function LifecycleStrip({
  detail,
  className,
}: {
  detail: FakeRunDetail;
  className?: string;
}) {
  const stages: { label: string; at: number | undefined; delta: string | undefined }[] = [
    { label: "Triggered", at: detail.triggeredAt, delta: undefined },
    {
      label: "Dequeued",
      at: detail.triggeredAt + detail.dequeuedOffset,
      delta: ms(detail.dequeuedOffset),
    },
    {
      label: "Started",
      at: detail.triggeredAt + detail.startedOffset,
      delta: ms(detail.startedOffset - detail.dequeuedOffset),
    },
    {
      label: "Finished",
      at:
        detail.finishedOffset === undefined
          ? undefined
          : detail.triggeredAt + detail.finishedOffset,
      delta:
        detail.finishedOffset === undefined
          ? "running"
          : ms(detail.finishedOffset - detail.startedOffset),
    },
  ];

  return (
    <div className={cn("flex items-stretch gap-0", className)}>
      {stages.map((s, i) => (
        <div key={s.label} className="flex flex-1 items-center gap-3">
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
              {s.label}
            </div>
            <div className="font-mono text-xs tabular-nums">
              {s.at === undefined ? "pending" : clock(s.at)}
            </div>
          </div>
          {i < stages.length - 1 && (
            <div className="flex flex-1 items-center gap-1">
              <div className="h-px flex-1 bg-border" />
              <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                +{stages[i + 1]?.delta}
              </span>
              <div className="h-px flex-1 bg-border" />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------- inspector */

function RunOverview({ detail }: { detail: FakeRunDetail }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3">
      <div className="shrink-0 border border-border">
        <Row label="Status">
          <StatusChip status={detail.status} />
        </Row>
        <Row label="Attempts">
          <span className="font-mono text-xs tabular-nums">
            {detail.attemptCount} of {detail.maxAttempts}
          </span>
        </Row>
        <Row label="Wall clock">
          <span className="font-mono text-xs tabular-nums">{ms(detail.traceEnd)}</span>
        </Row>
        <Row label="Billed compute">
          <span className="font-mono text-xs tabular-nums text-status-success">
            {ms(billedMs(detail))}
          </span>
        </Row>
      </div>

      {detail.error !== undefined && (
        <div className="shrink-0">
          <ErrorCard error={detail.error} />
        </div>
      )}

      {detail.attemptErrors !== undefined && (
        <div className="shrink-0 border border-border">
          <div className="border-b border-border px-3 py-1.5 text-[11px] uppercase tracking-wider text-muted-foreground">
            Per attempt
          </div>
          {detail.attemptErrors.map((a) => (
            <div
              key={a.attempt}
              className="flex items-baseline gap-2 border-b border-border/60 px-3 py-1.5 last:border-b-0"
            >
              <span className="font-mono text-[10px] text-muted-foreground">#{a.attempt}</span>
              <span className="font-mono text-[11px] text-status-error">{a.name}</span>
              <span className="truncate text-[11px] text-muted-foreground">{a.message}</span>
              <span className="ml-auto font-mono text-[10px] tabular-nums text-muted-foreground">
                {ms(a.atOffset)}
              </span>
            </div>
          ))}
        </div>
      )}

      <JsonPanel title="Payload" data={detail.payload} grow className="min-h-48" />
      {detail.output !== undefined && (
        <JsonPanel title="Output" data={detail.output} grow className="min-h-48" />
      )}
    </div>
  );
}

const SPAN_KIND_LABEL: Record<Span["kind"], string> = {
  queue: "queue time",
  attempt: "attempt",
  step: "step.do",
  wait: "wait",
  gap: "retry backoff",
  child: "child run",
};

function SpanInspector({
  span,
  detail,
  attempt,
  onClear,
}: {
  span: Span;
  detail: FakeRunDetail;
  attempt: number | undefined;
  onClear: () => void;
}) {
  const startedAt = detail.triggeredAt + span.start;
  const finishedAt = detail.triggeredAt + span.end;
  const running = span.status === "running";

  // A failed attempt without its own error falls back to the run's per attempt
  // record, so the inspector always explains why that attempt died.
  const perAttempt =
    attempt === undefined ? undefined : detail.attemptErrors?.find((a) => a.attempt === attempt);
  const error =
    span.error ??
    (span.status === "failed" && perAttempt !== undefined
      ? {
          name: perAttempt.name,
          message: perAttempt.message,
          stack: detail.error?.stack ?? `${perAttempt.name}: ${perAttempt.message}`,
        }
      : undefined);

  const properties = span.properties ?? {
    kind: span.kind,
    status: span.status,
    startOffsetMs: span.start,
    endOffsetMs: span.end,
    durationMs: span.end - span.start,
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3">
      <div className="flex shrink-0 items-start gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Badge variant="outline" className="h-4 px-1 text-[9px] uppercase">
              {SPAN_KIND_LABEL[span.kind]}
            </Badge>
            <StatusChip status={span.status} className="px-1 py-0 text-[10px]" />
          </div>
          <div className="mt-1 break-all font-mono text-xs font-medium">{span.label}</div>
        </div>
        <button
          type="button"
          onClick={onClear}
          className="ml-auto shrink-0 text-[10px] text-muted-foreground hover:text-foreground"
        >
          back to run
        </button>
      </div>

      <div className="shrink-0 border border-border">
        <Row label="Started">
          <span className="font-mono text-xs tabular-nums">
            {clock(startedAt)}
            <span className="ml-2 text-muted-foreground">+{ms(span.start)}</span>
          </span>
        </Row>
        <Row label="Finished">
          <span className="font-mono text-xs tabular-nums">
            {running ? "in flight" : clock(finishedAt)}
            {!running && <span className="ml-2 text-muted-foreground">+{ms(span.end)}</span>}
          </span>
        </Row>
        <Row label="Duration">
          <span className="font-mono text-xs tabular-nums">{ms(span.end - span.start)}</span>
        </Row>
        <Row label="Attempt">
          <span className="font-mono text-xs tabular-nums">
            {attempt === undefined ? "n/a" : `${attempt} of ${detail.maxAttempts}`}
          </span>
        </Row>
        {(span.kind === "wait" || span.kind === "gap") && (
          <Row label="Billed">
            <span className="font-mono text-xs tabular-nums text-status-success">
              0ms parked
            </span>
          </Row>
        )}
        {span.note !== undefined && (
          <Row label="Note">
            <span className="font-mono text-xs">{span.note}</span>
          </Row>
        )}
      </div>

      {error !== undefined && (
        <div className="shrink-0">
          <ErrorCard error={error} />
        </div>
      )}

      {span.result !== undefined && (
        <JsonPanel title="Result" data={span.result} grow className="min-h-40" />
      )}
      <JsonPanel title="Properties" data={properties} grow className="min-h-40" />
    </div>
  );
}

function InspectorDetail({
  detail,
  onOpen,
}: {
  detail: FakeRunDetail;
  onOpen: (id: string) => void;
}) {
  return (
    <div className="border border-border">
      <Row label="Run ID">
        <span className="font-mono text-xs">{detail.id}</span>
      </Row>
      <Row label="Task">
        <span className="cursor-pointer font-mono text-xs text-status-active hover:underline">
          {detail.taskId}
        </span>
      </Row>
      <Row label="Queue">
        <span className="font-mono text-xs">
          {detail.queue}
          {detail.concurrencyKey !== undefined && (
            <span className="text-muted-foreground"> / {detail.concurrencyKey}</span>
          )}
        </span>
      </Row>
      <Row label="Idempotency key">
        <span className="font-mono text-xs">{detail.idempotencyKey ?? "none"}</span>
      </Row>
      <Row label="Tags">
        <span className="flex flex-wrap gap-1">
          {detail.tags.map((t) => (
            <Badge key={t} variant="secondary" className="h-4 px-1 font-mono text-[9px]">
              {t}
            </Badge>
          ))}
        </span>
      </Row>
      <Row label="Retry policy">
        <span className="text-xs">{detail.retryPolicy}</span>
      </Row>
      <Row label="Attempts">
        <span className="font-mono text-xs tabular-nums">
          {detail.attemptCount} of {detail.maxAttempts}
        </span>
      </Row>
      <Row label="Parent run">
        <LinkOrNone value={detail.parentRunId} onOpen={onOpen} />
      </Row>
      <Row label="Root run">
        <LinkOrNone value={detail.rootRunId} onOpen={onOpen} />
      </Row>
      <Row label="Child run">
        <LinkOrNone value={detail.childRunId} onOpen={onOpen} />
      </Row>
      <Row label="Replay of">
        <LinkOrNone value={detail.replayOf} onOpen={onOpen} />
      </Row>
      <Row label="Environment">
        <span className="font-mono text-xs">{detail.environment}</span>
      </Row>
      <Row label="Schedule origin">
        <span className="font-mono text-xs">{detail.scheduleId ?? "none"}</span>
      </Row>
      <Row label="Version">
        <span className="font-mono text-xs">{detail.version}</span>
      </Row>
    </div>
  );
}

function LinkOrNone({
  value,
  onOpen,
}: {
  value: string | undefined;
  onOpen: (id: string) => void;
}) {
  if (value === undefined) return <span className="text-xs text-muted-foreground">none</span>;
  return (
    <button
      type="button"
      onClick={() => onOpen(value)}
      className="font-mono text-xs text-status-active hover:underline"
    >
      {value}
    </button>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[130px_minmax(0,1fr)] items-center gap-2 border-b border-border/60 px-3 py-1.5 last:border-b-0">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="min-w-0 break-all">{children}</span>
    </div>
  );
}

/* ------------------------------------------------------------ replay sheet */

function ReplaySheetA({
  open,
  onOpenChange,
  detail,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  detail: FakeRunDetail;
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay />
        <DialogPrimitive.Content className="fixed inset-y-0 right-0 z-50 flex w-[560px] max-w-[92vw] flex-col border-l border-border bg-background shadow-2xl focus:outline-none">
          <div className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-3">
            <RotateCcw className="h-4 w-4" />
            <div className="min-w-0">
              <DialogTitle className="text-sm font-semibold">Replay run</DialogTitle>
              <DialogDescription className="font-mono text-[11px]">
                {detail.taskId} / {detail.shortId}
              </DialogDescription>
            </div>
            <DialogPrimitive.Close className="ml-auto text-muted-foreground hover:text-foreground">
              <X className="h-4 w-4" />
              <span className="sr-only">Close</span>
            </DialogPrimitive.Close>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">
            <div className="border border-border">
              <Row label="Task">
                <span className="font-mono text-xs">{detail.taskId}</span>
              </Row>
              <Row label="Queue">
                <span className="font-mono text-xs">
                  {detail.queue}
                  {detail.concurrencyKey !== undefined && ` / ${detail.concurrencyKey}`}
                </span>
              </Row>
              <Row label="Version">
                <span className="font-mono text-xs">{detail.version}</span>
              </Row>
              <Row label="Replay of">
                <span className="font-mono text-xs">{detail.id}</span>
              </Row>
            </div>

            <div className="flex min-h-0 flex-1 flex-col">
              <div className="mb-1 flex items-center gap-2">
                <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  Payload
                </span>
                <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                  json
                </span>
              </div>
              <textarea
                defaultValue={JSON.stringify(detail.payload, null, 2)}
                spellCheck={false}
                className="min-h-56 w-full flex-1 resize-none border border-input bg-transparent px-3 py-2 font-mono text-xs focus-visible:outline-none"
              />
              <p className="mt-1 text-[11px] text-muted-foreground">
                Validates against the task schema before the run is queued.
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3">
            <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button size="sm" onClick={() => onOpenChange(false)}>
              Replay run
            </Button>
          </div>
        </DialogPrimitive.Content>
      </DialogPortal>
    </DialogPrimitive.Root>
  );
}

function CancelDialog({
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
            A step already executing finishes and its result is discarded. The run cannot resume
            afterwards, only replay.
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

const RANGE_HOURS: Record<(typeof METRIC_RANGES)[number], number> = {
  "6h": 6,
  "12h": 12,
  "24h": 24,
};

function MetricsA() {
  const [range, setRange] = useQueryState(
    "mrange",
    parseAsStringLiteral(METRIC_RANGES).withDefault("24h")
  );
  const buckets = HOURLY.slice(HOURLY.length - RANGE_HOURS[range]);
  const maxLatency = Math.max(...TASK_LATENCY.map((t) => t.p95));

  return (
    <>
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
        <h2 className="text-sm font-semibold">Metrics</h2>
        <span className="text-xs text-muted-foreground">production</span>
        <span className="ml-auto flex items-center border border-border">
          {METRIC_RANGES.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => void setRange(r)}
              className={cn(
                "px-2 py-0.5 font-mono text-[10px]",
                range === r
                  ? "bg-foreground text-background"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {r}
            </button>
          ))}
        </span>
      </header>

      {/* Live strip carried over from variant B, pinned above the charts. */}
      <div className="flex h-11 shrink-0 items-stretch divide-x divide-border border-b border-border bg-muted/30">
        {GLOBAL_STATS.map((s) => (
          <div key={s.label} className="flex flex-col justify-center px-4">
            <span className="text-[9px] uppercase tracking-wider text-muted-foreground">
              {s.label}
            </span>
            <span
              className={cn(
                "font-mono text-sm font-medium tabular-nums",
                s.tone === "error" && "text-status-error",
                s.tone === "warning" && "text-status-warning",
                s.tone === "active" && "text-status-active"
              )}
            >
              {s.value}
            </span>
          </div>
        ))}
        <div className="flex flex-1 items-center justify-end gap-4 px-4">
          <Sparkline series={[3, 5, 4, 8, 12, 9, 14, 11, 18, 15, 12, 12]} className="w-40" />
          <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <StatusDot status="running" live />
            streaming
          </span>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4">
        {/* Hero chart, variant B's stacked area treatment. */}
        <div className="border border-border p-3">
          <div className="mb-2 flex items-baseline gap-3">
            <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              Runs by status, last {range}
            </h3>
            <ChartLegend className="ml-auto" />
          </div>
          <StackedArea data={buckets} height={210} />
        </div>

        <div className="grid grid-cols-3 gap-px bg-border lg:grid-cols-6">
          {METRIC_TILES.map((t) => (
            <div key={t.label} className="bg-background p-3">
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                {t.label}
              </div>
              <div className="mt-1 text-xl font-semibold tabular-nums">{t.value}</div>
              <div
                className={cn(
                  "font-mono text-[10px]",
                  t.tone === "bad" && "text-status-error",
                  t.tone === "good" && "text-status-success",
                  t.tone === "neutral" && "text-muted-foreground"
                )}
              >
                {t.delta}
              </div>
            </div>
          ))}
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div className="border border-border p-3">
            <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              Duration per task
            </h3>
            <div className="mb-2 flex gap-3 text-[10px] text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-3 bg-status-active" /> p50
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-3 bg-status-warning" /> p95
              </span>
            </div>
            <table className="w-full text-xs">
              <tbody>
                {TASK_LATENCY.map((t) => (
                  <tr key={t.task} className="border-b border-border/50 last:border-b-0">
                    <td className="w-48 truncate py-1.5 pr-3 font-mono text-[11px]">{t.task}</td>
                    <td className="py-1.5 pr-3">
                      <LatencyBars p50={t.p50} p95={t.p95} max={maxLatency} />
                    </td>
                    <td className="w-28 py-1.5 text-right font-mono tabular-nums text-muted-foreground">
                      {ms(t.p50)} / {ms(t.p95)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="space-y-4">
            <div className="border border-border p-3">
              <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Queue depth
              </h3>
              <div className="space-y-1.5">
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
                        "w-16 shrink-0 text-right font-mono text-[11px] tabular-nums",
                        q.current > q.concurrency * 3
                          ? "text-status-error"
                          : "text-muted-foreground"
                      )}
                    >
                      {q.current} / {q.concurrency}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="border border-border p-3">
              <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Alert activity
              </h3>
              <div className="space-y-2">
                {ALERT_FEED.map((a) => (
                  <div key={a.id} className="flex gap-2">
                    <span
                      className={cn(
                        "mt-1 h-1.5 w-1.5 shrink-0 rounded-full",
                        a.severity === "critical" && "bg-status-error",
                        a.severity === "warning" && "bg-status-warning",
                        a.severity === "resolved" && "bg-status-success"
                      )}
                    />
                    <div className="min-w-0">
                      <div className="text-xs">{a.title}</div>
                      <div className="text-[11px] text-muted-foreground">{a.detail}</div>
                    </div>
                    <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">
                      {ago(NOW - a.atOffset, NOW)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

/* -------------------------------------------------------------------- stubs */

function StubA({ nav }: { nav: NavId }) {
  const item = NAV.find((n) => n.id === nav);
  return (
    <>
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
        <h2 className="text-sm font-semibold">{item?.label}</h2>
      </header>
      <div className="p-4">
        <div className="border border-dashed border-border p-6 text-sm text-muted-foreground">
          {STUB_COPY[nav]}
        </div>
      </div>
    </>
  );
}

function PaletteA({ onClose }: { onClose: () => void }) {
  const groups = [...new Set(COMMAND_PALETTE_ITEMS.map((i) => i.group))];
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-background/70 pt-32"
      onClick={onClose}
    >
      <div
        className="w-[560px] border border-border bg-popover shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <Command className="h-4 w-4 text-muted-foreground" />
          <input
            autoFocus
            placeholder="Search runs, tasks, queues, or paste a run id"
            className="flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
          <Kbd>esc</Kbd>
        </div>
        <div className="max-h-80 overflow-auto py-1">
          {groups.map((g) => (
            <div key={g}>
              <div className="px-3 py-1 text-[10px] uppercase tracking-wider text-muted-foreground">
                {g}
              </div>
              {COMMAND_PALETTE_ITEMS.filter((i) => i.group === g).map((i) => (
                <div
                  key={i.label}
                  className="flex items-center gap-2 px-3 py-1.5 text-sm hover:bg-accent"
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

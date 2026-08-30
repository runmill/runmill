/**
 * THROWAWAY PROTOTYPE, variant B: "ops console".
 *
 * No sidebar. A compact top bar carries nav and the environment switcher, a
 * global stats strip stays pinned under it on every screen, and the run detail
 * gives the whole width to the waterfall with the inspector as a bottom drawer.
 */
import {
  Ban,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns3,
  Command,
  ListFilter,
  RotateCcw,
  X,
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
  STATUS_ORDER,
  STUB_COPY,
  TAG_IDS,
  TASK_IDS,
  TASK_LATENCY,
  TIME_RANGES,
  type FakeRunDetail,
  type NavId,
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
} from "./prototype-ui";

export function PrototypeVariantB() {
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

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {/* Top bar */}
      <header className="flex h-10 shrink-0 items-center gap-1 border-b border-border px-3">
        <div className="mr-3 flex items-center gap-2">
          <div className="h-3.5 w-3.5 bg-foreground" />
          <span className="text-xs font-semibold tracking-tight">RUNMILL</span>
        </div>
        <nav className="flex items-center">
          {NAV.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setNav(item.id);
                setOpenRunId(null);
              }}
              className={cn(
                "relative h-10 px-2.5 text-xs",
                nav === item.id
                  ? "font-medium text-foreground after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:bg-foreground"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {item.label}
              {item.badge !== undefined && (
                <span className="ml-1 font-mono text-[9px] tabular-nums text-muted-foreground">
                  {item.badge}
                </span>
              )}
            </button>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-1">
          <div className="flex items-center border border-border">
            {ENVIRONMENTS.map((e) => (
              <button
                key={e.id}
                type="button"
                onClick={() => setEnv(e.id)}
                className={cn(
                  "px-2 py-1 font-mono text-[10px]",
                  env === e.id
                    ? "bg-foreground text-background"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {e.short}
              </button>
            ))}
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-6 gap-1.5 px-2 text-[11px]"
            onClick={() => setPalette(true)}
          >
            <Command className="h-3 w-3" />
            Command
            <Kbd>cmd K</Kbd>
          </Button>
        </div>
      </header>

      {/* Global stats strip, always visible */}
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

      {/* Body */}
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {nav === "runs" && openRunId === null && <RunsTableB onOpen={setOpenRunId} />}
        {nav === "runs" && openRunId !== null && (
          <RunDetailB runId={openRunId} onClose={() => setOpenRunId(null)} onOpen={setOpenRunId} />
        )}
        {nav === "metrics" && <MetricsB />}
        {nav !== "runs" && nav !== "metrics" && (
          <div className="p-4">
            <div className="border border-dashed border-border p-5 text-xs text-muted-foreground">
              <span className="mr-2 font-medium text-foreground">
                {NAV.find((n) => n.id === nav)?.label}
              </span>
              {STUB_COPY[nav]}
            </div>
          </div>
        )}
      </main>

      {/* Keyboard hint footer, split around the floating switcher */}
      <footer className="flex h-6 shrink-0 items-center justify-between border-t border-border px-3 text-[10px] text-muted-foreground">
        <span className="flex items-center gap-3">
          {KEY_HINTS.slice(0, 3).map((h) => (
            <span key={h.keys} className="flex items-center gap-1">
              <Kbd>{h.keys}</Kbd>
              {h.label}
            </span>
          ))}
        </span>
        <span className="flex items-center gap-3">
          {KEY_HINTS.slice(3).map((h) => (
            <span key={h.keys} className="flex items-center gap-1">
              <Kbd>{h.keys}</Kbd>
              {h.label}
            </span>
          ))}
        </span>
      </footer>

      {palette && <PaletteB onClose={() => setPalette(false)} />}
    </div>
  );
}

/* ---------------------------------------------------------------- runs list */

function RunsTableB({ onOpen }: { onOpen: (id: string) => void }) {
  const [status, setStatus] = useState("all");
  const [task, setTask] = useState("");
  const [queue, setQueue] = useState("");
  const [tag, setTag] = useState("");
  const [range, setRange] = useState("24h");
  const [rootOnly, setRootOnly] = useState(false);
  const [more, setMore] = useState(false);
  const [columns, setColumns] = useState(false);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [bulkOpen, setBulkOpen] = useState(false);
  const [visible, setVisible] = useState<Record<string, boolean>>(
    Object.fromEntries(COLUMNS.map((c) => [c.id, c.off !== true]))
  );

  const rows = RUNS.filter(
    (r) =>
      (status === "all" || r.status === status) &&
      (task === "" || r.taskId.includes(task)) &&
      (queue === "" || r.queue.includes(queue)) &&
      (tag === "" || r.tags.some((t) => t.includes(tag))) &&
      (!rootOnly || r.parentRunId === undefined)
  );
  const selectedCount = Object.values(selected).filter(Boolean).length;
  const allChecked = rows.length > 0 && rows.every((r) => selected[r.id] === true);

  return (
    <>
      {/* Toolbar: status segments plus affordances */}
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border px-3">
        <button
          type="button"
          onClick={() => setStatus("all")}
          className={cn(
            "px-2 py-0.5 text-[11px]",
            status === "all" ? "bg-secondary font-medium" : "text-muted-foreground"
          )}
        >
          all
        </button>
        {STATUS_ORDER.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => setStatus(s)}
            className={cn(
              "px-2 py-0.5 text-[11px]",
              status === s ? "bg-secondary font-medium" : "text-muted-foreground"
            )}
          >
            {s}
          </button>
        ))}
        <span className="mx-2 h-4 w-px bg-border" />
        <div className="flex items-center border border-border">
          {TIME_RANGES.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setRange(r)}
              className={cn(
                "px-1.5 py-0.5 font-mono text-[10px]",
                range === r ? "bg-foreground text-background" : "text-muted-foreground"
              )}
            >
              {r}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setRootOnly((v) => !v)}
          className={cn(
            "ml-1 px-2 py-0.5 text-[11px]",
            rootOnly ? "bg-secondary font-medium" : "text-muted-foreground"
          )}
        >
          root only
        </button>
        <button
          type="button"
          onClick={() => setMore((v) => !v)}
          className="ml-1 flex items-center gap-1 px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
        >
          <ListFilter className="h-3 w-3" />
          more filters
        </button>
        <span className="ml-auto flex items-center gap-3">
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
            {rows.length} rows
          </span>
          <button
            type="button"
            onClick={() => setColumns((v) => !v)}
            className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
          >
            <Columns3 className="h-3 w-3" />
            columns
          </button>
        </span>
      </div>

      {more && (
        <div className="flex shrink-0 flex-wrap items-end gap-2 border-b border-border bg-muted/30 px-3 py-2">
          {MORE_FILTERS.map((f) => (
            <label key={f.id} className="block">
              <span className="mb-0.5 block text-[9px] uppercase tracking-wider text-muted-foreground">
                {f.label}
              </span>
              <Input className="h-6 w-44 font-mono text-[11px]" placeholder={f.placeholder} />
            </label>
          ))}
          <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" onClick={() => setMore(false)}>
            <X className="h-3 w-3" />
          </Button>
        </div>
      )}

      {columns && (
        <div className="flex shrink-0 flex-wrap gap-3 border-b border-border bg-muted/30 px-3 py-1.5">
          {COLUMNS.map((c) => (
            <label
              key={c.id}
              className={cn("flex items-center gap-1 text-[11px]", c.locked === true && "opacity-50")}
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

      {selectedCount > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-foreground px-3 py-1 text-background">
          <span className="font-mono text-[11px] tabular-nums">{selectedCount} selected</span>
          <div className="relative">
            <button
              type="button"
              onClick={() => setBulkOpen((v) => !v)}
              className="flex items-center gap-1 border border-background/40 px-2 py-0.5 text-[11px]"
            >
              Bulk actions
              <ChevronDown className="h-3 w-3" />
            </button>
            {bulkOpen && (
              <div className="absolute left-0 top-full z-20 mt-1 w-40 border border-border bg-popover text-foreground shadow-lg">
                <button
                  type="button"
                  className="flex w-full items-center gap-2 px-2 py-1.5 text-[11px] hover:bg-accent"
                  onClick={() => setBulkOpen(false)}
                >
                  <Ban className="h-3 w-3" />
                  Cancel {selectedCount} runs
                </button>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 px-2 py-1.5 text-[11px] hover:bg-accent"
                  onClick={() => setBulkOpen(false)}
                >
                  <RotateCcw className="h-3 w-3" />
                  Replay {selectedCount} runs
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            className="ml-auto text-[11px] underline"
            onClick={() => setSelected({})}
          >
            clear
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse text-[11px]">
          <thead className="sticky top-0 z-10 bg-background">
            <tr className="border-b border-border text-left uppercase tracking-wider text-muted-foreground">
              <th className="w-7 px-2 py-1">
                <input
                  type="checkbox"
                  checked={allChecked}
                  onChange={() =>
                    setSelected(allChecked ? {} : Object.fromEntries(rows.map((r) => [r.id, true])))
                  }
                />
              </th>
              <th className="py-1 pr-3 font-medium">run</th>
              <th className="py-1 pr-3 font-medium">task</th>
              <th className="py-1 pr-3 font-medium">status</th>
              {visible.created && <th className="py-1 pr-3 font-medium">created</th>}
              {visible.queueTime && <th className="py-1 pr-3 text-right font-medium">queue t</th>}
              {visible.duration && <th className="py-1 pr-3 text-right font-medium">dur</th>}
              {visible.attempts && <th className="py-1 pr-3 text-right font-medium">att</th>}
              {visible.queue && <th className="py-1 pr-3 font-medium">queue</th>}
              {visible.tags && <th className="py-1 pr-3 font-medium">tags</th>}
            </tr>
            {/* Filters live inside the header, console style. */}
            <tr className="border-b border-border bg-muted/20">
              <th className="px-2 py-1" />
              <th className="py-1 pr-3">
                <Input className="h-5 w-24 border-0 bg-transparent px-1 font-mono text-[10px]" placeholder="run_" />
              </th>
              <th className="py-1 pr-3">
                <input
                  list="prototype-b-tasks"
                  value={task}
                  onChange={(e) => setTask(e.target.value)}
                  placeholder="task filter"
                  className="h-5 w-44 bg-transparent px-1 font-mono text-[10px] outline-none placeholder:text-muted-foreground/60"
                />
                <datalist id="prototype-b-tasks">
                  {TASK_IDS.map((t) => (
                    <option key={t} value={t} />
                  ))}
                </datalist>
              </th>
              <th className="py-1 pr-3 font-normal text-muted-foreground">{status}</th>
              {visible.created && <th className="py-1 pr-3 font-normal text-muted-foreground">{range}</th>}
              {visible.queueTime && <th className="py-1 pr-3" />}
              {visible.duration && <th className="py-1 pr-3" />}
              {visible.attempts && <th className="py-1 pr-3" />}
              {visible.queue && (
                <th className="py-1 pr-3">
                  <input
                    list="prototype-b-queues"
                    value={queue}
                    onChange={(e) => setQueue(e.target.value)}
                    placeholder="queue"
                    className="h-5 w-20 bg-transparent px-1 font-mono text-[10px] outline-none placeholder:text-muted-foreground/60"
                  />
                  <datalist id="prototype-b-queues">
                    {QUEUE_IDS.map((q) => (
                      <option key={q} value={q} />
                    ))}
                  </datalist>
                </th>
              )}
              {visible.tags && (
                <th className="py-1 pr-3">
                  <input
                    list="prototype-b-tags"
                    value={tag}
                    onChange={(e) => setTag(e.target.value)}
                    placeholder="tag"
                    className="h-5 w-24 bg-transparent px-1 font-mono text-[10px] outline-none placeholder:text-muted-foreground/60"
                  />
                  <datalist id="prototype-b-tags">
                    {TAG_IDS.map((t) => (
                      <option key={t} value={t} />
                    ))}
                  </datalist>
                </th>
              )}
            </tr>
          </thead>
          <tbody className="font-mono">
            {rows.map((run) => (
              <tr
                key={run.id}
                onClick={() => onOpen(run.id)}
                className="cursor-pointer border-b border-border/40 odd:bg-muted/10 hover:bg-muted/60"
              >
                <td className="px-2 py-[3px]" onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox"
                    checked={selected[run.id] === true}
                    onChange={() => setSelected((s) => ({ ...s, [run.id]: s[run.id] !== true }))}
                  />
                </td>
                <td className="py-[3px] pr-3">{run.shortId}</td>
                <td className="py-[3px] pr-3">
                  <span className="flex items-center gap-1">
                    <KindIcon kind={run.kind} className="h-3 w-3" />
                    {run.taskId}
                    {run.isRoot && (
                      <span className="border border-border px-1 text-[8px] uppercase text-muted-foreground">
                        root
                      </span>
                    )}
                  </span>
                </td>
                <td className="py-[3px] pr-3">
                  <StatusChip status={run.status} live={run.live} className="px-1 py-0 text-[10px]" />
                </td>
                {visible.created && (
                  <td className="py-[3px] pr-3 text-muted-foreground">{ago(run.createdAt, NOW)}</td>
                )}
                {visible.queueTime && (
                  <td className="py-[3px] pr-3 text-right tabular-nums text-muted-foreground">
                    {ms(run.queueMs)}
                  </td>
                )}
                {visible.duration && (
                  <td className="py-[3px] pr-3 text-right tabular-nums">
                    {run.durationMs === 0 ? "" : ms(run.durationMs)}
                  </td>
                )}
                {visible.attempts && (
                  <td
                    className={cn(
                      "py-[3px] pr-3 text-right tabular-nums",
                      run.attempts > 1 ? "text-status-warning" : "text-muted-foreground"
                    )}
                  >
                    {run.attempts}
                  </td>
                )}
                {visible.queue && (
                  <td className="py-[3px] pr-3 text-muted-foreground">
                    {run.queue}
                    {run.concurrencyKey !== undefined && (
                      <span className="text-muted-foreground/50">/{run.concurrencyKey}</span>
                    )}
                  </td>
                )}
                {visible.tags && (
                  <td className="py-[3px] pr-3 text-muted-foreground">{run.tags.join(" ")}</td>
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

const DRAWER_TABS = [
  { id: "overview", label: "Overview", key: "1" },
  { id: "detail", label: "Detail", key: "2" },
  { id: "context", label: "Context", key: "3" },
  { id: "logs", label: "Logs", key: "4" },
];

function RunDetailB({
  runId,
  onClose,
  onOpen,
}: {
  runId: string;
  onClose: () => void;
  onOpen: (id: string) => void;
}) {
  const detail = getRunDetail(runId);
  const [tab, setTab] = useState("overview");
  const [drawer, setDrawer] = useState<"peek" | "half" | "full">("half");
  const [expandedChildren, setExpandedChildren] = useState<Record<string, boolean>>({});
  const [replayOpen, setReplayOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = document.activeElement?.tagName.toLowerCase();
      if (tag === "input" || tag === "textarea") return;
      const hit = DRAWER_TABS.find((t) => t.key === e.key);
      if (hit !== undefined) {
        setTab(hit.id);
        setDrawer((d) => (d === "peek" ? "half" : d));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const index = RUNS.findIndex((r) => r.id === runId);
  const prev = index > 0 ? RUNS[index - 1] : undefined;
  const next = index >= 0 && index < RUNS.length - 1 ? RUNS[index + 1] : undefined;
  const rows = flattenSpans(detail.spans, expandedChildren);

  const drawerHeight = drawer === "peek" ? "h-8" : drawer === "half" ? "h-72" : "h-[65%]";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Run header line */}
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
        <button
          type="button"
          onClick={onClose}
          className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
          close
        </button>
        <span className="mx-1 h-4 w-px bg-border" />
        <KindIcon kind={detail.kind} className="h-3 w-3" />
        <span className="font-mono text-[11px] font-medium">{detail.taskId}</span>
        <span className="font-mono text-[11px] text-muted-foreground">{detail.id}</span>
        <StatusChip status={detail.status} className="px-1 py-0 text-[10px]" />
        {detail.attemptCount > 1 && (
          <span className="font-mono text-[10px] text-status-warning">
            {detail.attemptCount} attempts
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            disabled={prev === undefined}
            onClick={() => prev !== undefined && onOpen(prev.id)}
            className="flex h-6 w-6 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-30"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={next === undefined}
            onClick={() => next !== undefined && onOpen(next.id)}
            className="flex h-6 w-6 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-30"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
          <Button
            variant="outline"
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={() => setCancelOpen(true)}
          >
            <Ban className="h-3 w-3" />
            Cancel
          </Button>
          <Button
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={() => setReplayOpen(true)}
          >
            <RotateCcw className="h-3 w-3" />
            Replay
          </Button>
        </div>
      </div>

      {/* Lifecycle as one proportional bar */}
      <LifecycleBarB detail={detail} />

      {/* Waterfall takes the full width */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex h-6 shrink-0 items-center gap-3 border-b border-border px-3">
          <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
            0ms to {ms(detail.traceEnd)}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-x-3">
            {SPAN_LEGEND.map((l) => (
              <span
                key={l.label}
                className="inline-flex items-center gap-1 text-[10px] text-muted-foreground"
              >
                <LegendSwatchB swatch={l.swatch} hatch={l.hatch} />
                {l.label}
              </span>
            ))}
          </div>
        </div>

        <div className="relative min-h-0 flex-1 overflow-auto">
          {/* Gridlines behind the bars, on the shared axis */}
          <div className="pointer-events-none absolute inset-y-0 left-64 right-16 flex justify-between">
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i.toString()} className="w-px bg-border/60" />
            ))}
          </div>
          <div className="sticky top-0 z-10 flex bg-background">
            <span className="w-64 shrink-0" />
            <span className="relative h-5 flex-1">
              {[0, 0.25, 0.5, 0.75, 1].map((t) => (
                <span
                  key={t}
                  className="absolute -translate-x-1/2 font-mono text-[10px] tabular-nums text-muted-foreground"
                  style={{ left: `${t * 100}%` }}
                >
                  {ms(detail.traceEnd * t)}
                </span>
              ))}
            </span>
            <span className="w-16 shrink-0" />
          </div>
          {rows.map(({ span, depth }) => {
            const visual = spanVisual(span);
            const left = (span.start / detail.traceEnd) * 100;
            const width = Math.max(((span.end - span.start) / detail.traceEnd) * 100, 0.4);
            return (
              <div key={span.id} className="flex items-center py-[3px] hover:bg-muted/40">
                <span
                  className="flex w-64 shrink-0 items-center gap-1 pr-2"
                  style={{ paddingLeft: 12 + depth * 12 }}
                >
                  {span.kind === "child" && (
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedChildren((s) => ({ ...s, [span.id]: s[span.id] !== true }))
                      }
                      className="text-muted-foreground"
                    >
                      <ChevronRight
                        className={cn(
                          "h-3 w-3 transition-transform",
                          expandedChildren[span.id] === true && "rotate-90"
                        )}
                      />
                    </button>
                  )}
                  <span
                    className={cn(
                      "truncate font-mono text-[11px]",
                      span.status === "failed" && "text-status-error",
                      (span.kind === "wait" || span.kind === "gap" || span.kind === "queue") &&
                        "text-muted-foreground"
                    )}
                  >
                    {span.label}
                  </span>
                </span>
                <span className="relative h-3.5 flex-1">
                  <span
                    className={cn("absolute top-0 h-3.5", visual.className)}
                    style={{ left: `${left}%`, width: `${width}%`, ...visual.style }}
                  />
                  {span.note !== undefined && (
                    <span
                      className="absolute top-0 whitespace-nowrap pl-1 text-[9px] leading-[14px] text-muted-foreground"
                      style={{ left: `${left + width}%` }}
                    >
                      {span.note}
                    </span>
                  )}
                </span>
                <span className="w-16 shrink-0 pr-3 text-right font-mono text-[10px] tabular-nums text-muted-foreground">
                  {ms(span.end - span.start)}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Inspector drawer */}
      <div className={cn("flex shrink-0 flex-col border-t-2 border-foreground/20", drawerHeight)}>
        <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border bg-muted/40 px-2">
          <div className="mr-2 h-1 w-8 bg-border" />
          {DRAWER_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setTab(t.id);
                if (drawer === "peek") setDrawer("half");
              }}
              className={cn(
                "flex items-center gap-1 px-2 py-0.5 text-[11px]",
                tab === t.id && drawer !== "peek"
                  ? "bg-background font-medium"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {t.label}
              <Kbd>{t.key}</Kbd>
            </button>
          ))}
          <span className="ml-auto flex items-center gap-1">
            <button
              type="button"
              title="Collapse"
              onClick={() => setDrawer("peek")}
              className="p-1 text-muted-foreground hover:text-foreground"
            >
              <ChevronsDownUp className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="Expand"
              onClick={() => setDrawer(drawer === "full" ? "half" : "full")}
              className="p-1 text-muted-foreground hover:text-foreground"
            >
              <ChevronsUpDown className="h-3.5 w-3.5" />
            </button>
          </span>
        </div>
        {drawer !== "peek" && (
          <div className="min-h-0 flex-1 overflow-auto p-3">
            {tab === "overview" && <OverviewB detail={detail} />}
            {tab === "detail" && <DetailB detail={detail} onOpen={onOpen} />}
            {tab === "context" && <JsonPanel title="Run context" data={detail.context} />}
            {tab === "logs" && <LogsB detail={detail} />}
          </div>
        )}
      </div>

      <ReplayDialogB open={replayOpen} onOpenChange={setReplayOpen} detail={detail} />
      <CancelDialogB open={cancelOpen} onOpenChange={setCancelOpen} />
    </div>
  );
}

function LegendSwatchB({ swatch, hatch }: { swatch?: string; hatch?: "warning" | "muted" }) {
  if (hatch !== undefined) {
    const color = hatch === "warning" ? "--status-warning" : "--muted-foreground";
    return (
      <span
        className="inline-block h-2 w-3.5 border border-border"
        style={{
          backgroundImage: `repeating-linear-gradient(45deg, hsl(var(${color}) / 0.45) 0 3px, transparent 3px 7px)`,
        }}
      />
    );
  }
  return <span className={cn("inline-block h-2 w-3.5", swatch)} />;
}

function LifecycleBarB({ detail }: { detail: FakeRunDetail }) {
  const end = detail.finishedOffset ?? detail.traceEnd;
  const queuePct = (detail.dequeuedOffset / end) * 100;
  const stages = [
    { label: "Triggered", at: detail.triggeredAt, delta: "" },
    {
      label: "Dequeued",
      at: detail.triggeredAt + detail.dequeuedOffset,
      delta: `+${ms(detail.dequeuedOffset)} queued`,
    },
    {
      label: "Started",
      at: detail.triggeredAt + detail.startedOffset,
      delta: `+${ms(detail.startedOffset - detail.dequeuedOffset)} to first step`,
    },
    {
      label: detail.finishedOffset === undefined ? "Running" : "Finished",
      at: detail.finishedOffset === undefined ? undefined : detail.triggeredAt + end,
      delta: `+${ms(end - detail.startedOffset)} executing`,
    },
  ];

  return (
    <div className="shrink-0 border-b border-border px-3 py-2">
      <div className="flex h-2 w-full">
        <div className="h-full bg-muted-foreground/30" style={{ width: `${queuePct}%` }} />
        <div
          className={cn(
            "h-full",
            detail.status === "failed" ? "bg-status-error/60" : "bg-status-success/50"
          )}
          style={{ width: `${100 - queuePct}%` }}
        />
      </div>
      <div className="mt-1 flex justify-between">
        {stages.map((s) => (
          <div key={s.label} className="text-left">
            <div className="text-[9px] uppercase tracking-wider text-muted-foreground">
              {s.label}
            </div>
            <div className="font-mono text-[11px] tabular-nums">
              {s.at === undefined ? "in flight" : clock(s.at)}
            </div>
            <div className="font-mono text-[9px] text-muted-foreground">{s.delta}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function OverviewB({ detail }: { detail: FakeRunDetail }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)] gap-3">
      <div className="space-y-3">
        <div className="border border-border">
          <FieldB label="Status">
            <StatusChip status={detail.status} className="px-1 py-0 text-[10px]" />
          </FieldB>
          <FieldB label="Attempts">
            {detail.attemptCount} of {detail.maxAttempts}
          </FieldB>
          <FieldB label="Queued">{ms(detail.dequeuedOffset)}</FieldB>
          <FieldB label="Wall clock">{ms(detail.traceEnd)}</FieldB>
        </div>
        {detail.attemptErrors !== undefined && (
          <div className="border border-border">
            {detail.attemptErrors.map((a) => (
              <div
                key={a.attempt}
                className="flex items-baseline gap-2 border-b border-border/50 px-2 py-1 font-mono text-[10px] last:border-b-0"
              >
                <span className="text-muted-foreground">#{a.attempt}</span>
                <span className="text-status-error">{a.name}</span>
                <span className="truncate text-muted-foreground">{a.message}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="space-y-3">
        {detail.error !== undefined ? (
          <ErrorCard error={detail.error} />
        ) : (
          <JsonPanel title="Output" data={detail.output ?? { pending: true }} />
        )}
      </div>
      <JsonPanel title="Payload" data={detail.payload} />
    </div>
  );
}

function FieldB({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2 border-b border-border/50 px-2 py-1 text-[11px] last:border-b-0">
      <span className="w-24 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 break-all font-mono">{children}</span>
    </div>
  );
}

function DetailB({ detail, onOpen }: { detail: FakeRunDetail; onOpen: (id: string) => void }) {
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

  return (
    <div className="grid grid-cols-2 gap-3">
      <div className="border border-border">
        <FieldB label="Run ID">{detail.id}</FieldB>
        <FieldB label="Task">
          <span className="text-status-active hover:underline">{detail.taskId}</span>
        </FieldB>
        <FieldB label="Queue">
          {detail.queue}
          {detail.concurrencyKey !== undefined && ` / ${detail.concurrencyKey}`}
        </FieldB>
        <FieldB label="Idempotency">{detail.idempotencyKey ?? "none"}</FieldB>
        <FieldB label="Tags">
          <span className="flex flex-wrap gap-1">
            {detail.tags.map((t) => (
              <Badge key={t} variant="secondary" className="h-4 px-1 text-[9px]">
                {t}
              </Badge>
            ))}
          </span>
        </FieldB>
        <FieldB label="Retry policy">{detail.retryPolicy}</FieldB>
        <FieldB label="Attempts">
          {detail.attemptCount} of {detail.maxAttempts}
        </FieldB>
      </div>
      <div className="border border-border">
        <FieldB label="Parent run">{link(detail.parentRunId)}</FieldB>
        <FieldB label="Root run">{link(detail.rootRunId)}</FieldB>
        <FieldB label="Child run">{link(detail.childRunId)}</FieldB>
        <FieldB label="Replay of">{link(detail.replayOf)}</FieldB>
        <FieldB label="Environment">{detail.environment}</FieldB>
        <FieldB label="Schedule">{detail.scheduleId ?? "none"}</FieldB>
        <FieldB label="Version">{detail.version}</FieldB>
      </div>
    </div>
  );
}

function LogsB({ detail }: { detail: FakeRunDetail }) {
  return (
    <div className="font-mono text-[11px] leading-relaxed">
      {detail.logs.map((l) => (
        <div key={l.seq} className="flex items-baseline gap-2 px-1 hover:bg-muted/40">
          <span className="w-14 shrink-0 tabular-nums text-muted-foreground/60">
            {ms(l.atOffset)}
          </span>
          <span className={cn("w-9 shrink-0 uppercase", logLevelClass(l.level))}>{l.level}</span>
          {l.pass > 1 && (
            <span
              className="shrink-0 border border-border px-1 text-[9px] text-muted-foreground"
              title="Emitted during a replay pass"
            >
              p{l.pass}
            </span>
          )}
          <span className="break-all">{l.message}</span>
        </div>
      ))}
    </div>
  );
}

function ReplayDialogB({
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
          <DialogTitle>Replay run</DialogTitle>
          <DialogDescription>
            Edit the payload before it is queued. The replay links back to {detail.shortId}.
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

function CancelDialogB({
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
            The executing step finishes and its result is discarded. The run cannot resume, only
            replay.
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

function MetricsB() {
  const maxLatency = Math.max(...TASK_LATENCY.map((t) => t.p95));
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <div className="grid grid-cols-12 gap-px bg-border">
        <section className="col-span-9 bg-background p-3">
          <div className="mb-2 flex items-baseline gap-3">
            <h3 className="text-[11px] font-medium uppercase tracking-wider">Runs by status, 24h</h3>
            <ChartLegend className="ml-auto" />
          </div>
          <StackedArea data={HOURLY} height={190} />
        </section>
        <section className="col-span-3 grid grid-cols-2 gap-px bg-border">
          {METRIC_TILES.map((t) => (
            <div key={t.label} className="flex flex-col justify-center bg-background p-2">
              <span className="text-[9px] uppercase tracking-wider text-muted-foreground">
                {t.label}
              </span>
              <span className="font-mono text-base font-medium tabular-nums">{t.value}</span>
              <span
                className={cn(
                  "font-mono text-[10px]",
                  t.tone === "bad" && "text-status-error",
                  t.tone === "good" && "text-status-success",
                  t.tone === "neutral" && "text-muted-foreground"
                )}
              >
                {t.delta}
              </span>
            </div>
          ))}
        </section>

        <section className="col-span-5 bg-background p-3">
          <h3 className="mb-2 text-[11px] font-medium uppercase tracking-wider">
            Duration per task
          </h3>
          <table className="w-full font-mono text-[11px]">
            <thead>
              <tr className="border-b border-border text-left uppercase text-muted-foreground">
                <th className="py-1 pr-2 font-medium">task</th>
                <th className="py-1 pr-2 text-right font-medium">runs</th>
                <th className="py-1 pr-2 text-right font-medium">p50</th>
                <th className="py-1 pr-2 text-right font-medium">p95</th>
                <th className="w-24 py-1 font-medium" />
              </tr>
            </thead>
            <tbody>
              {TASK_LATENCY.map((t) => (
                <tr key={t.task} className="border-b border-border/40">
                  <td className="py-1 pr-2">{t.task}</td>
                  <td className="py-1 pr-2 text-right tabular-nums text-muted-foreground">
                    {t.runs.toLocaleString()}
                  </td>
                  <td className="py-1 pr-2 text-right tabular-nums">{ms(t.p50)}</td>
                  <td className="py-1 pr-2 text-right tabular-nums text-status-warning">
                    {ms(t.p95)}
                  </td>
                  <td className="py-1">
                    <span className="flex h-1.5 w-full bg-muted">
                      <span
                        className="h-full bg-status-active"
                        style={{ width: `${(t.p50 / maxLatency) * 100}%` }}
                      />
                      <span
                        className="h-full bg-status-warning"
                        style={{ width: `${((t.p95 - t.p50) / maxLatency) * 100}%` }}
                      />
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className="col-span-4 bg-background p-3">
          <h3 className="mb-2 text-[11px] font-medium uppercase tracking-wider">Queue depth</h3>
          <table className="w-full font-mono text-[11px]">
            <tbody>
              {QUEUE_DEPTHS.map((q) => (
                <tr key={q.queue} className="border-b border-border/40">
                  <td className="w-20 py-1 pr-2">{q.queue}</td>
                  <td className="py-1 pr-2">
                    <Sparkline
                      series={q.series}
                      tone={q.current > q.concurrency * 3 ? "error" : "active"}
                    />
                  </td>
                  <td
                    className={cn(
                      "w-16 py-1 text-right tabular-nums",
                      q.current > q.concurrency * 3 ? "text-status-error" : "text-muted-foreground"
                    )}
                  >
                    {q.current}/{q.concurrency}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className="col-span-3 bg-background p-3">
          <h3 className="mb-2 text-[11px] font-medium uppercase tracking-wider">Alert activity</h3>
          <div className="space-y-2">
            {ALERT_FEED.map((a) => (
              <div key={a.id}>
                <div className="flex items-baseline gap-1.5">
                  <span
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full",
                      a.severity === "critical" && "bg-status-error",
                      a.severity === "warning" && "bg-status-warning",
                      a.severity === "resolved" && "bg-status-success"
                    )}
                  />
                  <span className="text-[11px] leading-tight">{a.title}</span>
                </div>
                <div className="pl-3 font-mono text-[10px] text-muted-foreground">{a.detail}</div>
                <div className="pl-3 font-mono text-[9px] text-muted-foreground/70">
                  {ago(NOW - a.atOffset, NOW)}
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

function PaletteB({ onClose }: { onClose: () => void }) {
  const groups = [...new Set(COMMAND_PALETTE_ITEMS.map((i) => i.group))];
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-background/70 pt-24" onClick={onClose}>
      <div
        className="w-[620px] border-2 border-foreground bg-popover"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <span className="font-mono text-xs text-muted-foreground">&gt;</span>
          <input
            autoFocus
            placeholder="run id, task, queue, or a command"
            className="flex-1 bg-transparent font-mono text-sm outline-none placeholder:text-muted-foreground"
          />
          <Kbd>esc</Kbd>
        </div>
        <div className="grid max-h-72 grid-cols-3 divide-x divide-border overflow-auto">
          {groups.map((g) => (
            <div key={g} className="py-1">
              <div className="px-3 py-1 text-[10px] uppercase tracking-wider text-muted-foreground">
                {g}
              </div>
              {COMMAND_PALETTE_ITEMS.filter((i) => i.group === g).map((i) => (
                <div
                  key={i.label}
                  className="flex items-center gap-2 px-3 py-1 font-mono text-[11px] hover:bg-accent"
                >
                  <span className="truncate">{i.label}</span>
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

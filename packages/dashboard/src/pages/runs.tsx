/**
 * The runs list: a dense table over one page of index-plane rows.
 *
 * Every filter lives in the query string (see `lib/url-state.ts`) so a link
 * reproduces the view. Filters the run index can answer are pushed into the
 * request; the rest run over the fetched page and say so, because a filter
 * that quietly means something narrower than it looks is worse than one that
 * admits its scope. Parentage, the concurrency key, and the schedule origin
 * are index columns as of engine storage v11, so those three filters are
 * server side and only runs recorded since then can match them. The
 * idempotency key is still not indexed and stays disabled.
 *
 * Storage v12 puts the run's tags and attempt count on the row, so those two
 * columns read straight off the listing. A tag chip sets the single-tag
 * filter, which is answered by the tag object rather than by the index.
 *
 * Storage v14 adds the batch key to the row, so the batch filter is server
 * side like the other three, and the batches page links here with it set.
 *
 * Cancel and Replay over a selection, and over everything the current filter
 * matches, both post one `POST /api/bulk` and hand off to that action's page.
 * The dashboard runs no loop of its own: an action of any size is one object
 * with an alarm, and a filter action counts its true matched total and waits
 * for a human before it touches anything.
 */
import {
  Ban,
  CalendarClock,
  ChevronDown,
  Columns3,
  FileText,
  ListFilter,
  Play,
  RefreshCw,
  RotateCcw,
  Wand2,
} from "lucide-react";
import { useQueryStates } from "nuqs";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { isBatchId, isRunId } from "runmill/client";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { EmptyState } from "@/components/shared/empty-state";
import { CardList, RecordCard, type CardField } from "@/components/shared/record-card";
import { SideSheet } from "@/components/shared/side-sheet";
import { StatusChip, StatusDot, statusStyle } from "@/components/shared/status-chip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  api,
  type BulkFilter,
  type BulkKind,
  type RunListRow,
  type RunStatus,
} from "@/lib/api";
import { usePoll } from "@/lib/use-poll";
import { useKeyboardShortcut } from "@/lib/use-keyboard-shortcut";
import {
  ANY,
  RUN_STATUSES,
  TIME_RANGES,
  type TimeRange,
  runsListParsers,
} from "@/lib/url-state";
import { cn, formatAbsoluteTime, formatDuration, formatRelativeTime } from "@/lib/utils";

/** Rows fetched per request. "Load more" grows the window by another page. */
const PAGE_SIZE = 100;

/** Ceiling on the window, so a held-down "load more" cannot ask for the world. */
const MAX_ROWS = 1000;

/** Foreground refresh cadence. A hidden tab polls nothing (see `usePoll`). */
const POLL_MS = 12_000;

/** A run in one of these statuses is still moving, so its dot pulses. */
const LIVE_STATUSES: readonly RunStatus[] = ["running", "waiting"];

/**
 * Optional columns, in table order. The three identity columns are locked on.
 *
 * `DEFAULT_HIDDEN_COLUMNS` names `version`, `concurrencyKey`, and `batch`. The
 * lane is on the index row as of engine storage v11 and has a column here;
 * tags and the attempt count arrived with v12; the batch key with v14, hidden
 * because most runs carry none; `version` still sits inertly in `hide` until a
 * row can fill it.
 */
const COLUMNS: { id: string; label: string; locked?: boolean }[] = [
  { id: "id", label: "Run", locked: true },
  { id: "task", label: "Task", locked: true },
  { id: "status", label: "Status", locked: true },
  { id: "created", label: "Created" },
  { id: "queueTime", label: "Queue time" },
  { id: "duration", label: "Duration" },
  { id: "attempts", label: "Attempts" },
  { id: "queue", label: "Queue" },
  { id: "concurrencyKey", label: "Lane" },
  { id: "batch", label: "Batch" },
  { id: "tags", label: "Tags" },
  { id: "error", label: "Error" },
  { id: "updated", label: "Updated" },
];

const TERMINAL: readonly RunStatus[] = ["completed", "failed", "canceled"];

/** Milliseconds each range on this page covers, for turning it into a `since`. */
const RANGE_MS: Record<TimeRange, number> = {
  "15m": 900_000,
  "1h": 3_600_000,
  "6h": 21_600_000,
  "24h": 86_400_000,
  "7d": 604_800_000,
};

/** The filter state of this page, as the URL parsers produce it. */
interface RunsFilters {
  status: RunStatus[];
  task: string;
  queue: string;
  tag: string;
  range: string;
  root: boolean;
  runid: string;
  schedule: string;
  batch: string;
  ckey: string;
  ikey: string;
}

/** What "apply to everything matching this filter" would actually sweep. */
interface FilterPlan {
  /** True when anything at all narrows the list. */
  active: boolean;
  /** The `filter` body `POST /api/bulk` accepts. */
  filter: BulkFilter;
  /**
   * Controls that narrow this page but cannot be sent. A bulk action resolves
   * its targets by walking the run index, so it answers exactly the filters the
   * index is keyed by. Anything else here would silently widen the action to
   * everything the rest of the filter matches, which is the one mistake a bulk
   * action must not make quietly, so the affordance is refused instead.
   */
  unsupported: string[];
}

/**
 * Translate this page's URL filter state into the ingress filter shape.
 *
 * The names differ on purpose and the ingress rejects unknown fields, so the
 * mapping is spelled out rather than spread: `task` becomes `taskId`, `ckey`
 * becomes `concurrencyKey`, `schedule` becomes `scheduleKey`, `batch` becomes
 * `batchKey`, `root` becomes `rootOnly`, and the range becomes a `since`
 * timestamp. `until` is left off, so the action sweeps up to a little past now,
 * which is where a run on a virtual clock ahead of ours writes its index row.
 */
function buildBulkFilter(filters: RunsFilters): FilterPlan {
  const filter: BulkFilter = {
    since: Date.now() - (RANGE_MS[filters.range as TimeRange] ?? RANGE_MS["24h"]),
  };
  const unsupported: string[] = [];
  let active = false;

  // The index filters by one status. Two or more are matched over the fetched
  // page here, and there is no way to say "either of these" to the resolver.
  if (filters.status.length === 1) {
    filter.status = filters.status[0];
    active = true;
  } else if (filters.status.length > 1) {
    unsupported.push("more than one status");
    active = true;
  }
  if (filters.task !== ANY) {
    filter.taskId = filters.task;
    active = true;
  }
  if (filters.root) {
    filter.rootOnly = true;
    active = true;
  }
  const ckey = filters.ckey.trim();
  if (ckey !== "") {
    filter.concurrencyKey = ckey;
    active = true;
  }
  if (filters.schedule !== "") {
    filter.scheduleKey = filters.schedule;
    active = true;
  }
  const batch = filters.batch.trim();
  if (batch !== "") {
    active = true;
    if (isBatchId(batch)) filter.batchKey = batch;
    else unsupported.push("a malformed batch id");
  }

  // The queue name is on the index row but is not one of its keys, the tag
  // filter is answered by the tag object rather than the index, the run id
  // filter is an exact match over the fetched page, and the idempotency key is
  // not indexed at all.
  if (filters.queue !== ANY) {
    unsupported.push("queue");
    active = true;
  }
  if (filters.tag !== ANY && filters.tag !== "") {
    unsupported.push("tag");
    active = true;
  }
  if (filters.runid.trim() !== "") {
    unsupported.push("run id");
    active = true;
  }
  if (filters.ikey.trim() !== "") {
    unsupported.push("idempotency key");
    active = true;
  }

  return { active, filter, unsupported };
}

/** Head and tail of a run id. Run ids are time ordered, so the tail carries the difference. */
function shortRunId(runId: string): string {
  return runId.length <= 16 ? runId : `${runId.slice(0, 4)}…${runId.slice(-8)}`;
}

/** The same head and tail treatment for a batch id, whose prefix is longer. */
function shortBatchId(batchId: string): string {
  return batchId.length <= 18 ? batchId : `${batchId.slice(0, 6)}…${batchId.slice(-8)}`;
}

/** Trigger to first execution. Undefined until the run has started. */
function queueTimeOf(run: RunListRow): number | undefined {
  if (run.startedAt === undefined) return undefined;
  return Math.max(0, run.startedAt - run.createdAt);
}

/** Execution wall time. A live run measures against now, a finished one against its end. */
function durationOf(run: RunListRow, now: number): number | undefined {
  if (run.startedAt === undefined) return undefined;
  const end =
    run.finishedAt ?? (TERMINAL.includes(run.status) ? run.updatedAt : now);
  return Math.max(0, end - run.startedAt);
}

/** Marks a control whose filtering happens here rather than in the query. */
function ClientFilterHint({ reason }: { reason: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="cursor-default border border-dashed border-border px-1 text-[9px] uppercase tracking-wider text-muted-foreground">
          client
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <span className="text-xs">{reason}</span>
      </TooltipContent>
    </Tooltip>
  );
}

/** Schedule-triggered tasks get the calendar mark, everything else the play mark. */
function KindIcon({ kind }: { kind: "task" | "schedule" | undefined }) {
  return kind === "schedule" ? (
    <CalendarClock className="h-3.5 w-3.5 shrink-0 text-status-warning" />
  ) : (
    <Play className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
  );
}

export function RunsPage() {
  const navigate = useNavigate();
  const [filters, setFilters] = useQueryStates(runsListParsers);
  const [limit, setLimit] = useState(PAGE_SIZE);
  // Bulk selection is transient and per person, so it stays out of the URL.
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [bulk, setBulk] = useState<BulkIntent | undefined>(undefined);

  const tasksState = usePoll(() => api.tasks.list(), [], 60_000);
  const queuesState = usePoll(() => api.queues.list(), [], 60_000);
  const schedulesState = usePoll(() => api.schedules.list(), [], 60_000);

  // Pushed into the request: the index buckets by time and filters by task id,
  // a single status, parentage, lane, schedule origin, and batch key, and the
  // tag object answers tag queries directly.
  const serverStatus = filters.status.length === 1 ? filters.status[0] : undefined;
  const serverTask = filters.task !== ANY ? filters.task : undefined;
  const serverTag = filters.tag !== ANY && filters.tag !== "" ? filters.tag : undefined;
  const serverCkey = filters.ckey.trim() === "" ? undefined : filters.ckey.trim();
  const serverSchedule = filters.schedule === "" ? undefined : filters.schedule;
  // A malformed batch id is answered with a 400, so only a well-formed one
  // reaches the request and the panel explains the rest.
  const serverBatch = isBatchId(filters.batch.trim()) ? filters.batch.trim() : undefined;

  const runsState = usePoll(
    () =>
      api.runs.list({
        status: serverStatus,
        task: serverTask,
        tag: serverTag,
        root: filters.root ? true : undefined,
        concurrencyKey: serverCkey,
        scheduleKey: serverSchedule,
        batch: serverBatch,
        since: filters.range,
        limit,
      }),
    [
      serverStatus,
      serverTask,
      serverTag,
      filters.root,
      serverCkey,
      serverSchedule,
      serverBatch,
      filters.range,
      limit,
    ],
    POLL_MS
  );

  // A narrower or wider query starts a fresh window.
  // biome-ignore lint: the server query is the cache key
  useEffect(() => {
    setLimit(PAGE_SIZE);
  }, [
    serverStatus,
    serverTask,
    serverTag,
    filters.root,
    serverCkey,
    serverSchedule,
    serverBatch,
    filters.range,
  ]);

  const fetched = runsState.data;
  const now = Date.now();

  // Left over for this page: two or more statuses (the index takes one) and
  // the queue name, which is on the row but is not an index key.
  const rows = useMemo(() => {
    if (fetched === undefined) return undefined;
    return fetched.filter(
      (run) =>
        (filters.status.length < 2 || filters.status.includes(run.status)) &&
        (filters.queue === ANY || run.queue === filters.queue)
    );
  }, [fetched, filters.status, filters.queue]);

  const taskKind = useMemo(() => {
    const map = new Map<string, "task" | "schedule">();
    for (const task of tasksState.data ?? []) map.set(task.id, task.kind);
    return map;
  }, [tasksState.data]);

  // What "apply to everything matching this filter" would sweep, and whether
  // this page's filter can be expressed as one at all.
  const plan = useMemo(() => buildBulkFilter(filters), [filters]);

  const selectedIds = (rows ?? []).filter((r) => selected[r.runId] === true).map((r) => r.runId);
  const allChecked = rows !== undefined && rows.length > 0 && selectedIds.length === rows.length;
  const shows = (id: string) => !filters.hide.includes(id);
  const clientFiltered = rows !== undefined && fetched !== undefined && rows.length < fetched.length;

  useKeyboardShortcut("escape", () => setSelected({}), { enabled: selectedIds.length > 0 });

  const toggleColumn = (id: string) =>
    void setFilters({
      hide: filters.hide.includes(id)
        ? filters.hide.filter((h) => h !== id)
        : [...filters.hide, id],
    });

  return (
    <>
      <PageHeader>
        <PageTitle title="Runs" />
        {fetched !== undefined && rows !== undefined && (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {clientFiltered ? `${rows.length} of ${fetched.length}` : `${rows.length}`}
          </span>
        )}
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <StatusDot status="running" live />
          live
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2"
          onClick={runsState.refresh}
          title="Refresh"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </PageHeader>

      <div className="shrink-0 border-b border-border px-3 py-2 sm:px-6">
        <div className="flex flex-wrap items-center gap-2">
          <StatusFilter
            value={filters.status}
            onChange={(status) => void setFilters({ status })}
          />
          {filters.status.length > 1 && (
            <ClientFilterHint reason="The run index filters by one status. Two or more are matched over the fetched page." />
          )}

          <Select
            value={filters.task}
            onValueChange={(task) => void setFilters({ task })}
          >
            <SelectTrigger className="h-7 w-[150px] text-xs sm:w-[190px]">
              <SelectValue placeholder="Task" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY} className="text-xs">
                All tasks
              </SelectItem>
              {(tasksState.data ?? []).map((task) => (
                <SelectItem key={task.id} value={task.id} className="text-xs">
                  {task.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={filters.queue}
            onValueChange={(queue) => void setFilters({ queue })}
          >
            <SelectTrigger className="h-7 w-[120px] text-xs sm:w-[140px]">
              <SelectValue placeholder="Queue" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY} className="text-xs">
                All queues
              </SelectItem>
              {(queuesState.data ?? []).map((queue) => (
                <SelectItem key={queue.name} value={queue.name} className="text-xs">
                  {queue.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {filters.queue !== ANY && (
            <ClientFilterHint reason="The queue name is on the row but is not an index key, so it is matched over the fetched page." />
          )}

          <TagFilter value={filters.tag} onChange={(tag) => void setFilters({ tag })} />

          <Select
            value={filters.range}
            onValueChange={(range) =>
              void setFilters({ range: range as (typeof TIME_RANGES)[number] })
            }
          >
            <SelectTrigger
              className={cn("h-7 w-[84px] text-xs", serverTag !== undefined && "opacity-60")}
              title={
                serverTag !== undefined
                  ? "A tag query reads the tag object, which is not bucketed by time, so the range does not narrow it."
                  : undefined
              }
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TIME_RANGES.map((range) => (
                <SelectItem key={range} value={range} className="text-xs">
                  {range}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Tooltip>
            <TooltipTrigger asChild>
              <span>
                <Button
                  variant={filters.root ? "secondary" : "outline"}
                  size="sm"
                  className="h-7 px-2 text-xs"
                  aria-pressed={filters.root}
                  onClick={() => void setFilters({ root: !filters.root })}
                >
                  Root runs only
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent>
              <span className="text-xs">
                Hides runs another run triggered. Parentage reached the index row in engine
                storage v11, so runs recorded before it never match.
              </span>
            </TooltipContent>
          </Tooltip>

          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => void setFilters({ morefilters: !filters.morefilters })}
          >
            <ListFilter className="h-3.5 w-3.5" />
            More filters
            <ChevronDown
              className={cn("h-3 w-3 transition-transform", filters.morefilters && "rotate-180")}
            />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto h-7 px-2 text-xs"
            onClick={() => void setFilters({ colpicker: !filters.colpicker })}
          >
            <Columns3 className="h-3.5 w-3.5" />
            Columns
          </Button>
        </div>

        {filters.morefilters && (
          <MoreFilters
            runId={filters.runid}
            schedule={filters.schedule}
            batch={filters.batch}
            concurrencyKey={filters.ckey}
            idempotencyKey={filters.ikey}
            schedules={schedulesState.data ?? []}
            onRunIdChange={(runid) => void setFilters({ runid })}
            onScheduleChange={(schedule) => void setFilters({ schedule })}
            onBatchChange={(batch) => void setFilters({ batch })}
            onConcurrencyKeyChange={(ckey) => void setFilters({ ckey })}
            onJump={(id) => navigate(`/runs/${id}`)}
          />
        )}

        {filters.colpicker && (
          <div className="mt-2 flex flex-wrap gap-3 border border-border bg-muted/30 p-2">
            {COLUMNS.map((column) => (
              <label
                key={column.id}
                className={cn(
                  "flex items-center gap-1.5 text-xs",
                  column.locked === true && "opacity-50"
                )}
              >
                <input
                  type="checkbox"
                  checked={column.locked === true ? true : shows(column.id)}
                  disabled={column.locked === true}
                  onChange={() => toggleColumn(column.id)}
                />
                {column.label}
              </label>
            ))}
          </div>
        )}
      </div>

      {/* On a phone this is the last child of the page column, which parks it on
          the bottom edge over the home indicator, where a thumb already is. On a
          wide screen it goes back to sitting under the filters it describes. */}
      {(selectedIds.length > 0 || plan.active) && (
        <div className="safe-bottom order-last flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-secondary px-3 py-1.5 md:order-none md:border-b md:border-t-0 md:px-6">
          {selectedIds.length > 0 && (
            <>
              <span className="text-xs font-medium tabular-nums">
                {selectedIds.length} selected
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setBulk({ kind: "cancel", scope: "selection" })}
              >
                <Ban className="h-3.5 w-3.5" />
                Cancel
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setBulk({ kind: "replay", scope: "selection" })}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Replay
              </Button>
              <button
                type="button"
                className="text-xs text-muted-foreground hover:text-foreground"
                onClick={() => setSelected({})}
              >
                Clear
              </button>
            </>
          )}

          {plan.active && (
            <div className="ml-auto flex items-center gap-2">
              <span className="text-[11px] text-muted-foreground">
                Or apply to every run matching this filter
              </span>
              {plan.unsupported.length > 0 ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="cursor-default border border-dashed border-border px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                      unavailable
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>
                    <span className="text-xs">
                      A bulk action resolves its targets from the run index, which cannot answer{" "}
                      {plan.unsupported.join(", ")}. Narrow with filters the index is keyed by, or
                      select the runs by hand.
                    </span>
                  </TooltipContent>
                </Tooltip>
              ) : (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => setBulk({ kind: "cancel", scope: "filter" })}
                  >
                    <Ban className="h-3.5 w-3.5" />
                    Cancel all matching
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => setBulk({ kind: "replay", scope: "filter" })}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Replay all matching
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {runsState.error !== undefined && (
        <div className="mx-3 mt-4 border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive sm:mx-6">
          {runsState.error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto px-3 sm:px-6">
        {rows === undefined ? (
          <div className="divide-y divide-border/50 border-t border-border">
            {[...Array(10)].map((_, i) => (
              <div key={i.toString()} className="flex items-center gap-4 py-2.5">
                <Skeleton className="h-4 w-28" />
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-5 w-20" />
                <Skeleton className="ml-auto h-4 w-16" />
                <Skeleton className="h-4 w-16" />
              </div>
            ))}
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={FileText}
            title="No runs found"
            description={
              (fetched?.length ?? 0) > 0
                ? "The filters applied on this page matched none of the runs in the window."
                : `No runs in the last ${filters.range}.`
            }
          />
        ) : (
          <>
            {/* Select-all lives in the table head on a wide screen. The card
                list has no head, so it gets the same control as a row of its
                own rather than losing bulk selection on a phone. */}
            <div className="flex items-center gap-2 border-b border-border py-2 md:hidden">
              <input
                type="checkbox"
                aria-label="Select every run on this page"
                className="size-5"
                checked={allChecked}
                onChange={() =>
                  setSelected(
                    allChecked ? {} : Object.fromEntries(rows.map((r) => [r.runId, true]))
                  )
                }
              />
              <span className="text-xs text-muted-foreground">
                {selectedIds.length === 0
                  ? "Select all on this page"
                  : `${selectedIds.length} selected`}
              </span>
            </div>

            <CardList>
              {rows.map((run) => (
                <RunCard
                  key={run.runId}
                  run={run}
                  now={now}
                  kind={taskKind.get(run.taskId)}
                  shows={shows}
                  checked={selected[run.runId] === true}
                  onToggleSelect={() =>
                    setSelected((s) => ({ ...s, [run.runId]: s[run.runId] !== true }))
                  }
                  onTag={(tag) => void setFilters({ tag })}
                />
              ))}
            </CardList>

            <table className="hidden w-full text-sm md:table">
              <thead className="sticky top-0 z-10 bg-background">
                <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                  <th className="w-8 py-2">
                    <input
                      type="checkbox"
                      aria-label="Select every run on this page"
                      checked={allChecked}
                      onChange={() =>
                        setSelected(
                          allChecked
                            ? {}
                            : Object.fromEntries(rows.map((r) => [r.runId, true]))
                        )
                      }
                    />
                  </th>
                  <th className="py-2 pr-4 font-medium">Run</th>
                  <th className="py-2 pr-4 font-medium">Task</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  {shows("created") && <th className="py-2 pr-4 font-medium">Created</th>}
                  {shows("queueTime") && (
                    <th className="py-2 pr-4 text-right font-medium">Queue time</th>
                  )}
                  {shows("duration") && (
                    <th className="py-2 pr-4 text-right font-medium">Duration</th>
                  )}
                  {shows("attempts") && (
                    <th className="py-2 pr-4 text-right font-medium">Attempts</th>
                  )}
                  {shows("queue") && <th className="py-2 pr-4 font-medium">Queue</th>}
                  {shows("concurrencyKey") && <th className="py-2 pr-4 font-medium">Lane</th>}
                  {shows("batch") && <th className="py-2 pr-4 font-medium">Batch</th>}
                  {shows("tags") && <th className="py-2 pr-4 font-medium">Tags</th>}
                  {shows("error") && <th className="py-2 pr-4 font-medium">Error</th>}
                  {shows("updated") && (
                    <th className="py-2 text-right font-medium">Updated</th>
                  )}
                </tr>
              </thead>
              <tbody>
                {rows.map((run) => {
                  const live = LIVE_STATUSES.includes(run.status);
                  const queueMs = queueTimeOf(run);
                  const durationMs = durationOf(run, now);
                  return (
                    <tr
                      key={run.runId}
                      onClick={() => navigate(`/runs/${run.runId}`)}
                      className="cursor-pointer border-b border-border/60 hover:bg-muted/50"
                    >
                      <td className="py-1.5" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${run.runId}`}
                          checked={selected[run.runId] === true}
                          onChange={() =>
                            setSelected((s) => ({ ...s, [run.runId]: s[run.runId] !== true }))
                          }
                        />
                      </td>
                      <td className="py-1.5 pr-4">
                        <Link
                          to={`/runs/${run.runId}`}
                          title={run.runId}
                          onClick={(e) => e.stopPropagation()}
                          className="font-mono text-xs hover:underline"
                        >
                          {shortRunId(run.runId)}
                        </Link>
                      </td>
                      <td className="py-1.5 pr-4">
                        <span className="flex items-center gap-1.5">
                          <KindIcon kind={taskKind.get(run.taskId)} />
                          <span className="text-xs font-medium">{run.taskId}</span>
                          {run.parentRunId === undefined ? (
                            <Badge
                              variant="outline"
                              className="h-4 px-1 text-[9px] uppercase"
                              title="No run triggered this one. A run recorded before engine storage v11 carries no parentage and reads as a root."
                            >
                              Root
                            </Badge>
                          ) : (
                            <Link
                              to={`/runs/${run.parentRunId}`}
                              title={`Triggered by ${run.parentRunId}`}
                              onClick={(e) => e.stopPropagation()}
                              className="font-mono text-[10px] text-muted-foreground hover:underline"
                            >
                              child of {shortRunId(run.parentRunId)}
                            </Link>
                          )}
                        </span>
                      </td>
                      <td className="py-1.5 pr-4">
                        <StatusChip status={run.status} live={live} />
                      </td>
                      {shows("created") && (
                        <td
                          className="py-1.5 pr-4 text-xs text-muted-foreground"
                          title={formatAbsoluteTime(run.createdAt)}
                        >
                          {formatRelativeTime(run.createdAt)}
                        </td>
                      )}
                      {shows("queueTime") && (
                        <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums text-muted-foreground">
                          {queueMs === undefined ? "" : formatDuration(queueMs)}
                        </td>
                      )}
                      {shows("duration") && (
                        <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums">
                          {durationMs === undefined ? "" : formatDuration(durationMs)}
                        </td>
                      )}
                      {shows("attempts") && (
                        <td className="py-1.5 pr-4 text-right font-mono text-xs tabular-nums text-muted-foreground">
                          {run.attempts ?? ""}
                        </td>
                      )}
                      {shows("queue") && (
                        <td className="py-1.5 pr-4 font-mono text-xs text-muted-foreground">
                          {run.queue ?? ""}
                        </td>
                      )}
                      {shows("concurrencyKey") && (
                        <td className="py-1.5 pr-4 font-mono text-xs text-muted-foreground">
                          {run.concurrencyKey ?? ""}
                        </td>
                      )}
                      {shows("batch") && (
                        <td className="py-1.5 pr-4" onClick={(e) => e.stopPropagation()}>
                          {run.batchKey === undefined ? (
                            ""
                          ) : (
                            <Link
                              to={`/runs?batch=${encodeURIComponent(run.batchKey)}`}
                              title={`Every run in ${run.batchKey}`}
                              className="border border-border px-1 font-mono text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              {shortBatchId(run.batchKey)}
                            </Link>
                          )}
                        </td>
                      )}
                      {shows("tags") && (
                        <td className="py-1.5 pr-4" onClick={(e) => e.stopPropagation()}>
                          <span className="flex flex-wrap items-center gap-1">
                            {(run.tags ?? []).map((tag) => (
                              <button
                                key={tag}
                                type="button"
                                title={`Filter the list by ${tag}`}
                                onClick={() => void setFilters({ tag })}
                                className="border border-border px-1 font-mono text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground"
                              >
                                {tag}
                              </button>
                            ))}
                          </span>
                        </td>
                      )}
                      {shows("error") && (
                        <td className="py-1.5 pr-4 text-xs text-muted-foreground">
                          {run.status === "failed" ? (run.errorName ?? "") : ""}
                        </td>
                      )}
                      {shows("updated") && (
                        <td
                          className="py-1.5 text-right text-xs text-muted-foreground"
                          title={formatAbsoluteTime(run.updatedAt)}
                        >
                          {formatRelativeTime(run.updatedAt)}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>

            <div className="flex items-center justify-center gap-3 py-4">
              {fetched !== undefined && fetched.length >= limit && limit < MAX_ROWS ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-3 text-xs"
                  onClick={() => setLimit(Math.min(MAX_ROWS, limit + PAGE_SIZE))}
                >
                  Load more
                </Button>
              ) : (
                <span className="text-[11px] text-muted-foreground">
                  End of the {filters.range} window
                </span>
              )}
            </div>
          </>
        )}
      </div>

      <BulkSheet
        intent={bulk}
        runIds={selectedIds}
        filter={plan.filter}
        onClose={() => setBulk(undefined)}
        onStarted={(bulkId) => {
          setSelected({});
          setBulk(undefined);
          navigate(`/bulk/${encodeURIComponent(bulkId)}`);
        }}
      />
    </>
  );
}

/* ------------------------------------------------------------- narrow rows */

/**
 * One run as a card, for widths that cannot hold the table.
 *
 * It reads the same `shows` predicate the columns do, so hiding Duration in the
 * column picker hides it here too and the control keeps meaning something on a
 * phone. The identity line and the status are always present, because those are
 * the three locked columns.
 */
function RunCard({
  run,
  now,
  kind,
  shows,
  checked,
  onToggleSelect,
  onTag,
}: {
  run: RunListRow;
  now: number;
  kind: "task" | "schedule" | undefined;
  shows: (id: string) => boolean;
  checked: boolean;
  onToggleSelect: () => void;
  onTag: (tag: string) => void;
}) {
  const queueMs = queueTimeOf(run);
  const durationMs = durationOf(run, now);
  const fields: CardField[] = [];

  if (shows("created")) {
    fields.push({ label: "Created", value: formatRelativeTime(run.createdAt) });
  }
  if (shows("duration")) {
    fields.push({
      label: "Duration",
      value: durationMs === undefined ? "" : formatDuration(durationMs),
    });
  }
  if (shows("queueTime")) {
    fields.push({
      label: "Queue time",
      value: queueMs === undefined ? "" : formatDuration(queueMs),
    });
  }
  if (shows("attempts")) fields.push({ label: "Attempts", value: run.attempts ?? "" });
  if (shows("queue")) fields.push({ label: "Queue", value: run.queue ?? "" });
  if (shows("concurrencyKey")) fields.push({ label: "Lane", value: run.concurrencyKey ?? "" });
  if (shows("batch") && run.batchKey !== undefined) {
    fields.push({ label: "Batch", value: shortBatchId(run.batchKey) });
  }
  if (shows("updated")) {
    fields.push({ label: "Updated", value: formatRelativeTime(run.updatedAt) });
  }
  if (shows("error") && run.status === "failed" && run.errorName !== undefined) {
    fields.push({ label: "Error", value: run.errorName, wide: true });
  }

  const tags = shows("tags") ? (run.tags ?? []) : [];

  return (
    <RecordCard
      to={`/runs/${run.runId}`}
      leading={
        <input
          type="checkbox"
          aria-label={`Select ${run.runId}`}
          className="size-5"
          checked={checked}
          onChange={onToggleSelect}
        />
      }
      title={
        <span className="flex items-center gap-1.5">
          <KindIcon kind={kind} />
          <span className="truncate text-sm font-medium">{run.taskId}</span>
        </span>
      }
      trailing={<StatusChip status={run.status} live={LIVE_STATUSES.includes(run.status)} />}
      subtitle={
        <span className="flex flex-wrap items-center gap-x-2 font-mono text-[11px] text-muted-foreground">
          {shortRunId(run.runId)}
          {run.parentRunId !== undefined && <span>child of {shortRunId(run.parentRunId)}</span>}
        </span>
      }
      fields={fields}
      actions={
        tags.length === 0 ? undefined : (
          <>
            {tags.map((tag) => (
              <button
                key={tag}
                type="button"
                title={`Filter the list by ${tag}`}
                onClick={() => onTag(tag)}
                className="border border-border px-2 py-1 font-mono text-[10px] text-muted-foreground"
              >
                {tag}
              </button>
            ))}
          </>
        )
      }
    />
  );
}

/* --------------------------------------------------------------- filter bar */

function StatusFilter({
  value,
  onChange,
}: {
  value: RunStatus[];
  onChange: (next: RunStatus[]) => void;
}) {
  const label =
    value.length === 0
      ? "All statuses"
      : value.length === 1
        ? statusStyle(value[0] as RunStatus).label
        : `${value.length} statuses`;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="h-7 w-[130px] justify-between px-2 text-xs sm:w-[150px]"
        >
          {label}
          <ChevronDown className="h-3 w-3 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-[180px]">
        {RUN_STATUSES.map((status) => (
          <DropdownMenuCheckboxItem
            key={status}
            className="text-xs"
            checked={value.includes(status)}
            onSelect={(e) => e.preventDefault()}
            onCheckedChange={(checked) =>
              onChange(checked ? [...value, status] : value.filter((s) => s !== status))
            }
          >
            {statusStyle(status).label}
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem className="text-xs" onSelect={() => onChange([])}>
          Clear
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Free text, committed on Enter, because tags are open ended and unlisted. */
function TagFilter({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const applied = value === ANY ? "" : value;
  const [draft, setDraft] = useState(applied);
  useEffect(() => setDraft(applied), [applied]);

  return (
    <Input
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") onChange(draft.trim() === "" ? ANY : draft.trim());
      }}
      onBlur={() => onChange(draft.trim() === "" ? ANY : draft.trim())}
      placeholder="Tag"
      aria-label="Filter by tag"
      className="h-7 w-[104px] text-xs sm:w-[140px]"
    />
  );
}

function MoreFilters({
  runId,
  schedule,
  batch,
  concurrencyKey,
  idempotencyKey,
  schedules,
  onRunIdChange,
  onScheduleChange,
  onBatchChange,
  onConcurrencyKeyChange,
  onJump,
}: {
  runId: string;
  schedule: string;
  batch: string;
  concurrencyKey: string;
  idempotencyKey: string;
  schedules: { id: string; taskId?: string }[];
  onRunIdChange: (next: string) => void;
  onScheduleChange: (next: string) => void;
  onBatchChange: (next: string) => void;
  onConcurrencyKeyChange: (next: string) => void;
  onJump: (runId: string) => void;
}) {
  const trimmed = runId.trim();
  const valid = trimmed !== "" && isRunId(trimmed);

  return (
    <div className="mt-2 grid gap-2 border border-border bg-muted/30 p-2 sm:grid-cols-2 lg:grid-cols-4">
      <label className="block">
        <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
          Run id
        </span>
        <div className="flex gap-1">
          <Input
            value={runId}
            onChange={(e) => onRunIdChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && valid) onJump(trimmed);
            }}
            placeholder="run_01k3..."
            className="h-7 font-mono text-xs"
          />
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={!valid}
            onClick={() => onJump(trimmed)}
          >
            Open
          </Button>
        </div>
        {trimmed !== "" && !valid && (
          <span className="mt-1 block text-[10px] text-destructive">Not a run id</span>
        )}
      </label>

      <label className="block">
        <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
          Schedule
        </span>
        <Select value={schedule === "" ? ANY : schedule} onValueChange={(v) => onScheduleChange(v === ANY ? "" : v)}>
          <SelectTrigger className="h-7 text-xs">
            <SelectValue placeholder="Any schedule" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY} className="text-xs">
              Any schedule
            </SelectItem>
            {schedules.map((s) => (
              <SelectItem key={s.id} value={s.id} className="text-xs">
                {s.id}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span className="mt-1 block text-[10px] text-muted-foreground">
          Matches the schedule that produced the run. Runs from before engine storage v11 carry
          no origin and never match.
        </span>
      </label>

      <BatchFilter value={batch} onChange={onBatchChange} />

      <KeyFilter
        label="Concurrency key"
        value={concurrencyKey}
        placeholder="acct_8812"
        caption="Exact lane, matched on the index row. Runs from before engine storage v11 carry no lane there."
        onChange={onConcurrencyKeyChange}
      />
      <UnavailableFilter
        label="Idempotency key"
        value={idempotencyKey}
        placeholder="inv-2026-08-8812"
      />
    </div>
  );
}

/**
 * The batch key, which is a TypeID rather than free text. A half-typed id would
 * be answered with a 400, so only a well-formed one is committed to the query
 * and anything else stays in the box under a note saying why.
 */
function BatchFilter({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);

  const trimmed = draft.trim();
  const commit = () => {
    if (trimmed === "" || isBatchId(trimmed)) onChange(trimmed);
  };

  return (
    <label className="block">
      <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
        Batch
      </span>
      <Input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
        onBlur={commit}
        placeholder="batch_01k3..."
        aria-label="Filter by batch"
        className="h-7 font-mono text-xs"
      />
      {trimmed !== "" && !isBatchId(trimmed) ? (
        <span className="mt-1 block text-[10px] text-destructive">Not a batch id</span>
      ) : (
        <span className="mt-1 block text-[10px] text-muted-foreground">
          Exact batch, matched on the index row. Runs from before engine storage v14 carry no
          batch there.
        </span>
      )}
    </label>
  );
}

/** An exact-match key filter, committed on Enter or blur like the tag box. */
function KeyFilter({
  label,
  value,
  placeholder,
  caption,
  onChange,
}: {
  label: string;
  value: string;
  placeholder: string;
  caption: string;
  onChange: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);

  return (
    <label className="block">
      <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      <Input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onChange(draft.trim());
        }}
        onBlur={() => onChange(draft.trim())}
        placeholder={placeholder}
        aria-label={`Filter by ${label.toLowerCase()}`}
        className="h-7 font-mono text-xs"
      />
      <span className="mt-1 block text-[10px] text-muted-foreground">{caption}</span>
    </label>
  );
}

/**
 * A filter whose field the run object keeps to itself. Shown rather than
 * dropped so the URL key stays meaningful and the gap is legible. The
 * idempotency key is the last one: it is stored on the run, not on the index
 * row, so a lookup by it needs the run id.
 */
function UnavailableFilter({
  label,
  value,
  placeholder,
}: {
  label: string;
  value: string;
  placeholder: string;
}) {
  return (
    <label className="block opacity-60">
      <span className="mb-1 block text-[10px] uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      <Input
        value={value}
        placeholder={placeholder}
        disabled
        readOnly
        className="h-7 font-mono text-xs"
      />
      <span className="mt-1 block text-[10px] text-muted-foreground">
        Stored on the run, not on the index row. Open the run by id to read it.
      </span>
    </label>
  );
}

/* ------------------------------------------------------------ bulk actions */

/** What the operator asked for, before it is posted. */
interface BulkIntent {
  kind: BulkKind;
  /**
   * `selection` acts on the checked rows and starts at once, because the
   * operator already chose the runs. `filter` posts the current filter instead,
   * and the action pauses holding its true matched count until it is confirmed
   * on its own page.
   */
  scope: "selection" | "filter";
}

const BULK_COPY: Record<BulkKind, { verb: string; description: string }> = {
  cancel: {
    verb: "Cancel",
    description:
      "Each target is stopped where it stands. A run that had already finished is skipped rather than failed: it was stopped, which is what was asked.",
  },
  replay: {
    verb: "Replay",
    description:
      "Each target starts a new run of the same task with the payload and tags it was triggered with. The originals are untouched.",
  },
};

/** The filter in words, so the sheet says what it is about to sweep. */
function describeFilter(filter: BulkFilter): string[] {
  const parts: string[] = [];
  if (filter.status !== undefined) parts.push(`status is ${filter.status}`);
  if (filter.taskId !== undefined) parts.push(`task is ${filter.taskId}`);
  if (filter.rootOnly === true) parts.push("no other run triggered it");
  if (filter.concurrencyKey !== undefined) parts.push(`lane is ${filter.concurrencyKey}`);
  if (filter.scheduleKey !== undefined) parts.push(`schedule is ${filter.scheduleKey}`);
  if (filter.batchKey !== undefined) parts.push(`batch is ${filter.batchKey}`);
  if (filter.since !== undefined) {
    parts.push(`last changed since ${formatAbsoluteTime(filter.since)}`);
  }
  return parts;
}

/**
 * Confirm, post one bulk action, and hand off to its page.
 *
 * There is no loop here and no result list. A selection of ten thousand ids and
 * a filter matching a million runs are the same request: the action is an object
 * with an alarm, and its own page is where progress, per-target outcomes, and
 * the confirmation gate live.
 */
function BulkSheet({
  intent,
  runIds,
  filter,
  onClose,
  onStarted,
}: {
  intent: BulkIntent | undefined;
  runIds: string[];
  filter: BulkFilter;
  onClose: () => void;
  onStarted: (bulkId: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [name, setName] = useState("");

  // Each opening starts from a clean sheet.
  useEffect(() => {
    if (intent !== undefined) {
      setBusy(false);
      setError(undefined);
      setName("");
    }
  }, [intent]);

  if (intent === undefined) return null;
  const copy = BULK_COPY[intent.kind];
  const selection = intent.scope === "selection";

  const start = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const label = name.trim() === "" ? undefined : name.trim();
      const { bulkId } = selection
        ? await api.bulk.start(intent.kind, runIds, label)
        : await api.bulk.startFilter(intent.kind, filter, label);
      onStarted(bulkId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <SideSheet
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={`${copy.verb} ${selection ? "selected runs" : "everything matching this filter"}`}
      description={
        selection
          ? `${runIds.length} selected`
          : "The count is resolved by the action, not guessed here"
      }
      icon={
        intent.kind === "cancel" ? (
          <Ban className="h-4 w-4 text-muted-foreground" />
        ) : (
          <RotateCcw className="h-4 w-4 text-muted-foreground" />
        )
      }
      footer={
        <>
          <Button
            variant="ghost"
            size="sm"
            className="h-8 text-xs"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            variant={intent.kind === "cancel" ? "destructive" : "default"}
            size="sm"
            className="h-8 text-xs"
            disabled={busy || (selection && runIds.length === 0)}
            onClick={() => void start()}
          >
            {busy ? "Starting..." : selection ? copy.verb : "Resolve targets"}
          </Button>
        </>
      }
    >
      <p className="text-xs text-muted-foreground">{copy.description}</p>

      {selection ? (
        <p className="text-xs text-muted-foreground">
          The action starts immediately: you picked the runs, so there is nothing left to
          confirm. Its page opens next, with live progress and one row per target.
        </p>
      ) : (
        <>
          <div className="flex items-start gap-2 border border-status-warning/40 bg-status-warning/10 px-3 py-2">
            <Wand2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-warning" />
            <p className="text-xs">
              Nothing is touched yet. The action walks the run index, counts every run this
              filter matches, and then waits. Its page shows the true total with a Confirm
              button, and Abort discards it.
            </p>
          </div>
          <div className="border border-border">
            <p className="border-b border-border px-2 py-1 text-[10px] uppercase tracking-wider text-muted-foreground">
              Runs where
            </p>
            <ul className="px-2 py-1">
              {describeFilter(filter).map((part) => (
                <li key={part} className="font-mono text-[11px]">
                  {part}
                </li>
              ))}
            </ul>
          </div>
        </>
      )}

      <label className="flex flex-col gap-1">
        <span className="text-[11px] text-muted-foreground">Name (optional)</span>
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={selection ? `${copy.verb} ${runIds.length} runs` : `${copy.verb} runs`}
          className="h-8 text-xs"
        />
      </label>

      {error !== undefined && <p className="text-xs text-status-error">{error}</p>}

      {selection && (
        <div className="min-h-0 flex-1 overflow-auto border border-border">
          {runIds.map((runId) => (
            <div
              key={runId}
              className="flex items-center gap-2 border-b border-border/60 px-2 py-1 last:border-b-0"
            >
              <span className="font-mono text-[11px]" title={runId}>
                {shortRunId(runId)}
              </span>
            </div>
          ))}
        </div>
      )}
    </SideSheet>
  );
}

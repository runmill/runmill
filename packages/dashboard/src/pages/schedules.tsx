/**
 * Schedules: what recurs in this environment, when it next fires, and what its
 * last firing produced.
 *
 * The schedules endpoint reports the specification and the armed state. It
 * does not report tick history, so the last run column is read from the run
 * index by schedule origin instead of being invented here: one lookup per
 * schedule, newest row first, over a seven day window.
 */
import { CalendarClock, RefreshCw, Zap } from "lucide-react";
import { useQueryState } from "nuqs";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { EmptyState } from "@/components/shared/empty-state";
import { CardList, RecordCard } from "@/components/shared/record-card";
import { StatusChip } from "@/components/shared/status-chip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, type RunListRow, type ScheduleInfo } from "@/lib/api";
import { usePoll } from "@/lib/use-poll";
import { searchParser } from "@/lib/url-state";
import { formatAbsoluteTime, formatDuration, formatRelativeTime } from "@/lib/utils";

const POLL_MS = 15_000;

/** How far back the last-run lookup reads. A daily schedule still lands in it. */
const LAST_RUN_WINDOW = "7d";

function cadence(schedule: ScheduleInfo): string {
  if (schedule.cron !== undefined && schedule.cron !== "") return schedule.cron;
  if (schedule.everyMs !== undefined) return `every ${formatDuration(schedule.everyMs)}`;
  return "";
}

/**
 * Kicking a schedule, held apart from how the schedule is drawn, so the table
 * row and the card share one request and one piece of state.
 */
function useScheduleKick(polled: ScheduleInfo, onKicked: () => void) {
  const [schedule, setSchedule] = useState(polled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  // A poll result supersedes the state a kick returned.
  useEffect(() => setSchedule(polled), [polled]);

  const kick = async () => {
    setBusy(true);
    setError(undefined);
    try {
      setSchedule(await api.schedules.kick(schedule.id));
      onKicked();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return { schedule, busy, error, kick };
}

function ArmedBadge({ active }: { active: boolean }) {
  return active ? (
    <Badge
      variant="outline"
      className="h-5 border-status-success/30 bg-status-success/10 px-1.5 text-[10px] uppercase text-status-success"
    >
      armed
    </Badge>
  ) : (
    <Badge variant="secondary" className="h-5 px-1.5 text-[10px] uppercase text-muted-foreground">
      inactive
    </Badge>
  );
}

function ScheduleCard({
  schedule: polled,
  lastRun,
  onKicked,
}: {
  schedule: ScheduleInfo;
  lastRun: RunListRow | undefined;
  onKicked: () => void;
}) {
  const { schedule, busy, error, kick } = useScheduleKick(polled, onKicked);
  const spec = cadence(schedule);

  return (
    <RecordCard
      to={`/runs?schedule=${encodeURIComponent(schedule.id)}`}
      title={<span className="truncate font-mono text-sm">{schedule.id}</span>}
      trailing={<ArmedBadge active={schedule.active} />}
      subtitle={
        <span className="truncate text-xs text-muted-foreground">
          {schedule.taskId ?? "task unknown"}
        </span>
      }
      fields={[
        { label: "Cadence", value: spec === "" ? "not recorded" : spec },
        { label: "Timezone", value: schedule.timezone ?? "UTC" },
        {
          label: "Next tick",
          value:
            schedule.active && schedule.nextTick !== undefined
              ? formatRelativeTime(schedule.nextTick)
              : "not scheduled",
        },
        {
          label: "Last run",
          value:
            lastRun === undefined ? (
              `none in ${LAST_RUN_WINDOW}`
            ) : (
              <span className="flex items-center gap-1.5">
                <StatusChip status={lastRun.status} />
                {formatRelativeTime(lastRun.createdAt)}
              </span>
            ),
        },
      ]}
      actions={
        <>
          <Button
            variant="outline"
            size="sm"
            className="tap h-9 px-3 text-xs"
            disabled={busy}
            onClick={() => void kick()}
          >
            <Zap className="h-3 w-3" />
            Kick
          </Button>
          {error !== undefined && <span className="text-[11px] text-destructive">{error}</span>}
        </>
      }
    />
  );
}

function ScheduleRow({
  schedule: polled,
  lastRun,
  onKicked,
}: {
  schedule: ScheduleInfo;
  lastRun: RunListRow | undefined;
  onKicked: () => void;
}) {
  const { schedule, busy, error, kick } = useScheduleKick(polled, onKicked);
  const spec = cadence(schedule);

  return (
    <tr className="border-b border-border/60">
      <td className="py-1.5 pr-4">
        <Link
          to={`/runs?schedule=${encodeURIComponent(schedule.id)}`}
          className="font-mono text-xs hover:underline"
          title={`Runs this schedule produced`}
        >
          {schedule.id}
        </Link>
      </td>
      <td className="py-1.5 pr-4 text-xs">
        {schedule.taskId === undefined ? (
          <span className="text-muted-foreground">unknown</span>
        ) : (
          <Link
            to={`/runs?task=${encodeURIComponent(schedule.taskId)}`}
            className="font-medium hover:underline"
          >
            {schedule.taskId}
          </Link>
        )}
      </td>
      <td className="py-1.5 pr-4 font-mono text-xs">
        {spec === "" ? <span className="text-muted-foreground">not recorded</span> : spec}
      </td>
      <td className="py-1.5 pr-4 text-xs text-muted-foreground">
        {schedule.timezone ?? "UTC"}
      </td>
      <td className="py-1.5 pr-4">
        <ArmedBadge active={schedule.active} />
      </td>
      <td className="py-1.5 pr-4 text-xs text-muted-foreground">
        {schedule.active && schedule.nextTick !== undefined ? (
          <span title={formatAbsoluteTime(schedule.nextTick)}>
            {formatRelativeTime(schedule.nextTick)}
          </span>
        ) : (
          "not scheduled"
        )}
      </td>
      <td className="py-1.5 pr-4 text-xs">
        {lastRun === undefined ? (
          <span className="text-muted-foreground">none in {LAST_RUN_WINDOW}</span>
        ) : (
          <span className="flex items-center gap-2">
            <StatusChip status={lastRun.status} />
            <Link
              to={`/runs/${lastRun.runId}`}
              className="text-muted-foreground hover:underline"
              title={formatAbsoluteTime(lastRun.createdAt)}
            >
              {formatRelativeTime(lastRun.createdAt)}
            </Link>
          </span>
        )}
      </td>
      <td className="py-1.5 text-right">
        <span className="flex items-center justify-end gap-2">
          {error !== undefined && (
            <span className="truncate text-[11px] text-destructive" title={error}>
              {error}
            </span>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <span>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={busy}
                  onClick={() => void kick()}
                >
                  <Zap className="h-3 w-3" />
                  Kick
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs">
              <span className="text-xs">
                Runs the tick now and re-arms the alarm, the same recovery the alert watchdog
                performs. A schedule whose next tick is still ahead re-arms without producing a
                run.
              </span>
            </TooltipContent>
          </Tooltip>
        </span>
      </td>
    </tr>
  );
}

export function SchedulesPage() {
  const [search, setSearch] = useQueryState("q", searchParser);
  const schedulesState = usePoll(() => api.schedules.list(), [], POLL_MS);

  const fetched = schedulesState.data;
  // The lookup fans out over the ids, so the join is the cache key rather than
  // the array identity a fresh poll always replaces.
  const ids = (fetched ?? []).map((s) => s.id).join(",");

  const lastRunsState = usePoll(
    async () => {
      const list = ids === "" ? [] : ids.split(",");
      const entries = await Promise.all(
        list.map(async (id) => {
          // One schedule's lookup failing must not blank the whole column.
          const rows = await api.runs
            .list({ scheduleKey: id, since: LAST_RUN_WINDOW, limit: 1 })
            .catch(() => []);
          return [id, rows[0]] as const;
        })
      );
      return new Map(entries);
    },
    [ids],
    30_000
  );

  const needle = search.trim().toLowerCase();
  const rows = useMemo(
    () =>
      fetched === undefined
        ? undefined
        : needle === ""
          ? fetched
          : fetched.filter(
              (s) =>
                s.id.toLowerCase().includes(needle) ||
                (s.taskId ?? "").toLowerCase().includes(needle)
            ),
    [fetched, needle]
  );

  const refreshAll = () => {
    schedulesState.refresh();
    lastRunsState.refresh();
  };

  return (
    <>
      <PageHeader>
        <PageTitle title="Schedules" />
        {rows !== undefined && fetched !== undefined && (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {rows.length === fetched.length ? rows.length : `${rows.length} of ${fetched.length}`}
          </span>
        )}
        <Button variant="ghost" size="sm" className="h-7 px-2" onClick={refreshAll} title="Refresh">
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </PageHeader>

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 sm:px-6">
        <Input
          value={search}
          onChange={(e) => void setSearch(e.target.value === "" ? null : e.target.value)}
          placeholder="Filter schedules"
          aria-label="Filter schedules by id or task"
          className="h-7 w-full text-xs sm:w-[220px]"
        />
        <span className="text-[11px] text-muted-foreground">
          Last run is read from the run index by schedule origin, over {LAST_RUN_WINDOW}.
        </span>
      </div>

      {schedulesState.error !== undefined && (
        <div className="mx-3 mt-4 border border-destructive/30 sm:mx-6 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {schedulesState.error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto px-3 sm:px-6">
        {rows === undefined ? (
          <div className="divide-y divide-border/50 border-t border-border">
            {[...Array(5)].map((_, i) => (
              <div key={i.toString()} className="flex items-center gap-4 py-2.5">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-4 w-24" />
                <Skeleton className="h-4 w-20" />
                <Skeleton className="ml-auto h-5 w-16" />
                <Skeleton className="h-7 w-16" />
              </div>
            ))}
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={CalendarClock}
            title={needle === "" ? "No schedules registered" : "No schedule matches that name"}
            description={
              needle === ""
                ? "Declare a schedule in your runmill config to see it here."
                : `Nothing in this environment is named like "${search.trim()}".`
            }
          />
        ) : (
          <>
            <CardList>
              {rows.map((schedule) => (
                <ScheduleCard
                  key={schedule.id}
                  schedule={schedule}
                  lastRun={lastRunsState.data?.get(schedule.id)}
                  onKicked={refreshAll}
                />
              ))}
            </CardList>

            <table className="hidden w-full text-sm md:table">
              <thead className="sticky top-0 z-10 bg-background">
                <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                  <th className="py-2 pr-4 font-medium">Schedule</th>
                  <th className="py-2 pr-4 font-medium">Task</th>
                  <th className="py-2 pr-4 font-medium">Cadence</th>
                  <th className="py-2 pr-4 font-medium">Timezone</th>
                  <th className="py-2 pr-4 font-medium">State</th>
                  <th className="py-2 pr-4 font-medium">Next tick</th>
                  <th className="py-2 pr-4 font-medium">Last run</th>
                  <th className="py-2 text-right font-medium" />
                </tr>
              </thead>
              <tbody>
                {rows.map((schedule) => (
                  <ScheduleRow
                    key={schedule.id}
                    schedule={schedule}
                    lastRun={lastRunsState.data?.get(schedule.id)}
                    onKicked={refreshAll}
                  />
                ))}
              </tbody>
            </table>

            <p className="py-4 text-[11px] text-muted-foreground">
              Schedules run in every environment by default. Use an{" "}
              <code className="font-mono">enabled</code> predicate to restrict one. A schedule
              reads as inactive until this environment reconciles it, and runs recorded before
              engine storage v11 carry no schedule origin, so their schedule shows no last run.
            </p>
          </>
        )}
      </div>
    </>
  );
}

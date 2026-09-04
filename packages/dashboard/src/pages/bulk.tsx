/**
 * Bulk actions: replays and cancels an operator ran over runs that already
 * existed.
 *
 * A bulk action is not a batch. A batch is runs created together by code and
 * has a waiting parent; a bulk replay mints ordinary runs and wakes nobody. The
 * two have their own pages for that reason, and the only thing they share is
 * the progress component.
 *
 * The list reads `${env}:bulkdir:hub`, the environment's action directory. Rows
 * are written when an action is created and whenever its status changes, not on
 * every drain tick, so a row's counters are as of the last transition. Open an
 * action for live numbers: the detail page reads the action's own object.
 */
import { RefreshCw, Wand2 } from "lucide-react";
import { useQueryStates } from "nuqs";
import { useMemo } from "react";
import { Link, useNavigate } from "react-router-dom";
import { PageHeader, PageTitle } from "@/components/layout/shell";
import { EmptyState } from "@/components/shared/empty-state";
import { CardList, RecordCard } from "@/components/shared/record-card";
import { RunId } from "@/components/shared/run-id";
import { Chip, bulkStatusStyle } from "@/components/shared/status-chip";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { api, type BulkDirectoryRow, type BulkStatus } from "@/lib/api";
import { usePoll } from "@/lib/use-poll";
import { ANY, BULK_STATUSES, bulkListParsers } from "@/lib/url-state";
import { cn, formatAbsoluteTime, formatRelativeTime } from "@/lib/utils";

/** Actions asked for per sweep. The route caps a larger ask at 500. */
const LIST_LIMIT = 100;

/**
 * One directory read of one table, so this can be brisk. An action that is
 * moving changes its row only at a transition, which is exactly what a listing
 * wants to catch quickly.
 */
const POLL_MS = 8_000;

/** An action in one of these is still moving, so its chip pulses. */
const LIVE_STATUSES: readonly BulkStatus[] = ["resolving", "acting"];

/** Head and tail of a bulk id, matching how the runs list shortens run ids. */
export function shortBulkId(bulkId: string): string {
  return bulkId.length <= 17 ? bulkId : `${bulkId.slice(0, 5)}…${bulkId.slice(-8)}`;
}

const format = (n: number) => n.toLocaleString("en-US");

/**
 * The three outcomes as one thin bar. Skipped is not failure: a cancel of a run
 * that had already finished did what was asked of it, so it gets the muted
 * colour rather than the red one.
 */
function OutcomeMix({ row }: { row: BulkDirectoryRow }) {
  const touched = row.done + row.skipped + row.failed;
  if (row.matched === 0) {
    return <span className="text-[11px] text-muted-foreground">nothing matched</span>;
  }
  const width = (n: number) => `${Math.min(100, (n / row.matched) * 100)}%`;
  return (
    <span className="flex items-center gap-2">
      <span
        className="flex h-1.5 w-24 shrink-0 overflow-hidden bg-muted"
        role="img"
        aria-label={`${format(row.done)} done, ${format(row.skipped)} skipped, ${format(row.failed)} failed of ${format(row.matched)}`}
      >
        <span className="h-full bg-status-success" style={{ width: width(row.done) }} />
        <span className="h-full bg-muted-foreground" style={{ width: width(row.skipped) }} />
        <span className="h-full bg-status-error" style={{ width: width(row.failed) }} />
      </span>
      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
        {format(touched)}/{format(row.matched)}
      </span>
    </span>
  );
}

/** The kind marker, the one thing that reads as a label rather than a value. */
function KindTag({ kind }: { kind: BulkDirectoryRow["kind"] }) {
  return (
    <span
      className={cn(
        "px-1.5 py-0.5 text-[10px] uppercase tracking-wider",
        kind === "cancel"
          ? "bg-destructive/10 text-destructive"
          : "bg-secondary text-muted-foreground"
      )}
    >
      {kind}
    </span>
  );
}

function ActionCard({ row }: { row: BulkDirectoryRow }) {
  const finished = row.status === "completed" || row.status === "aborted";

  return (
    <RecordCard
      to={`/bulk/${encodeURIComponent(row.bulkId)}`}
      title={<span className="truncate text-sm font-medium">{row.displayName}</span>}
      trailing={
        <Chip style={bulkStatusStyle(row.status)} live={LIVE_STATUSES.includes(row.status)} />
      }
      subtitle={
        <span className="flex items-center gap-2">
          <KindTag kind={row.kind} />
          <RunId
            id={row.bulkId}
            short={shortBulkId}
            className="text-[11px] text-muted-foreground"
          />
        </span>
      }
      fields={[
        { label: "Started", value: formatRelativeTime(row.createdAt) },
        { label: "Finished", value: finished ? formatRelativeTime(row.updatedAt) : "-" },
        { label: "Outcome mix", value: <OutcomeMix row={row} />, wide: true },
      ]}
    />
  );
}

function ActionRow({ row }: { row: BulkDirectoryRow }) {
  const navigate = useNavigate();
  const to = `/bulk/${encodeURIComponent(row.bulkId)}`;
  const finished = row.status === "completed" || row.status === "aborted";

  return (
    <tr
      onClick={() => navigate(to)}
      className="cursor-pointer border-b border-border/60 hover:bg-muted/50"
    >
      <td className="py-1.5 pr-4">
        <KindTag kind={row.kind} />
      </td>
      <td className="py-1.5 pr-4">
        <Link
          to={to}
          onClick={(e) => e.stopPropagation()}
          className="text-xs font-medium hover:underline"
          title={row.bulkId}
        >
          {row.displayName}
        </Link>
        <RunId
          id={row.bulkId}
          short={shortBulkId}
          className="ml-2 text-[10px] text-muted-foreground"
        />
      </td>
      <td className="py-1.5 pr-4">
        <Chip
          style={bulkStatusStyle(row.status)}
          live={LIVE_STATUSES.includes(row.status)}
        />
      </td>
      <td className="w-48 py-1.5 pr-4">
        <OutcomeMix row={row} />
      </td>
      <td
        className="py-1.5 pr-4 text-xs text-muted-foreground"
        title={formatAbsoluteTime(row.createdAt)}
      >
        {formatRelativeTime(row.createdAt)}
      </td>
      <td
        className="py-1.5 text-right text-xs text-muted-foreground"
        title={formatAbsoluteTime(row.updatedAt)}
      >
        {finished ? formatRelativeTime(row.updatedAt) : "-"}
      </td>
    </tr>
  );
}

export function BulkPage() {
  const [filters, setFilters] = useQueryStates(bulkListParsers);

  const listState = usePoll(() => api.bulk.list(LIST_LIMIT), [], POLL_MS);
  const actions = listState.data;

  // The directory read takes no filters, so both run over the fetched page.
  // That is honest here in a way it would not be on the runs list: the page is
  // the whole directory up to the limit, not a slice of a much larger set.
  const rows = useMemo(() => {
    if (actions === undefined) return undefined;
    return actions.filter(
      (row) =>
        (filters.kind === ANY || row.kind === filters.kind) &&
        (filters.status === ANY || row.status === filters.status)
    );
  }, [actions, filters.kind, filters.status]);

  return (
    <>
      <PageHeader>
        <PageTitle title="Bulk actions" />
        {rows !== undefined && actions !== undefined && (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {rows.length < actions.length ? `${rows.length} of ${actions.length}` : rows.length}
          </span>
        )}
        <Select value={filters.kind} onValueChange={(kind) => void setFilters({ kind })}>
          <SelectTrigger className="h-7 w-[110px] text-xs" aria-label="Action kind">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY} className="text-xs">
              All kinds
            </SelectItem>
            <SelectItem value="replay" className="text-xs">
              Replay
            </SelectItem>
            <SelectItem value="cancel" className="text-xs">
              Cancel
            </SelectItem>
          </SelectContent>
        </Select>
        <Select value={filters.status} onValueChange={(status) => void setFilters({ status })}>
          <SelectTrigger className="h-7 w-[180px] text-xs" aria-label="Action status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY} className="text-xs">
              All statuses
            </SelectItem>
            {BULK_STATUSES.map((status) => (
              <SelectItem key={status} value={status} className="text-xs">
                {bulkStatusStyle(status).label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2"
          onClick={listState.refresh}
          title="Refresh"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </PageHeader>

      {listState.error !== undefined && (
        <div className="mx-3 mt-4 border border-destructive/30 sm:mx-6 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          Failed to list bulk actions: {listState.error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto px-3 sm:px-6">
        {rows === undefined ? (
          <div className="divide-y divide-border/50 border-t border-border">
            {[...Array(5)].map((_, i) => (
              <div key={i.toString()} className="flex items-center gap-4 py-2.5">
                <Skeleton className="h-4 w-16" />
                <Skeleton className="h-4 w-52" />
                <Skeleton className="h-5 w-28" />
                <Skeleton className="ml-auto h-4 w-32" />
                <Skeleton className="h-4 w-16" />
              </div>
            ))}
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={Wand2}
            title={
              actions !== undefined && actions.length > 0
                ? "No action matches these filters"
                : "No bulk action has run here"
            }
            description="A bulk action replays or cancels runs that already exist. Select runs on the Runs page and use the Cancel or Replay buttons, or apply the action to everything the current filter matches, and it appears here with live progress."
          />
        ) : (
          <>
            <CardList>
              {rows.map((row) => (
                <ActionCard key={row.bulkId} row={row} />
              ))}
            </CardList>

            <table className="hidden w-full text-sm md:table">
              <thead className="sticky top-0 z-10 bg-background">
                <tr className="border-b border-border text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                  <th className="py-2 pr-4 font-medium">Kind</th>
                  <th className="py-2 pr-4 font-medium">Action</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  <th className="py-2 pr-4 font-medium">Progress</th>
                  <th className="py-2 pr-4 font-medium">Created</th>
                  <th className="py-2 text-right font-medium">Finished</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <ActionRow key={row.bulkId} row={row} />
                ))}
              </tbody>
            </table>

            <p className="py-4 text-[11px] text-muted-foreground">
              The newest {LIST_LIMIT} actions, from the environment's action directory. Row
              counters are as of each action's last status change, so an action that is still
              acting reads behind its own object. Open one for live progress.
            </p>
          </>
        )}
      </div>
    </>
  );
}

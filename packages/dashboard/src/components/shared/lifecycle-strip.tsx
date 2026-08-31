/**
 * Triggered, Dequeued, Started, Finished with the gap between each pair.
 * The stamps come straight off the run snapshot, so queue latency and start
 * latency read without arithmetic: a long Triggered to Dequeued gap is queue
 * pressure, a long Dequeued to Started gap is cold start and admission.
 */
import { cn, formatClockTime, formatDuration } from "@/lib/utils";

/** The lifecycle fields of a run snapshot, as `GET /api/runs/:id` returns them. */
export interface RunLifecycle {
  /** Trigger time: when the queue accepted the item. */
  createdAt: number;
  /** Queue admission, ahead of the first replay pass. */
  dequeuedAt?: number;
  /** First replay pass. Unset for a run that never executed. */
  startedAt?: number;
  /** First time the run reached a terminal status. */
  finishedAt?: number;
}

interface Stage {
  label: string;
  at: number | undefined;
  /** Time since the previous stage, or why there is no delta yet. */
  delta: string | undefined;
}

function delta(from: number | undefined, to: number | undefined, pending: string): string {
  if (from === undefined || to === undefined) return pending;
  return `+${formatDuration(Math.max(0, to - from))}`;
}

export function LifecycleStrip({
  run,
  className,
}: {
  run: RunLifecycle;
  className?: string;
}) {
  const stages: Stage[] = [
    { label: "Triggered", at: run.createdAt, delta: undefined },
    {
      label: "Dequeued",
      at: run.dequeuedAt,
      delta: delta(run.createdAt, run.dequeuedAt, "queued"),
    },
    {
      label: "Started",
      at: run.startedAt,
      delta: delta(run.dequeuedAt ?? run.createdAt, run.startedAt, "not started"),
    },
    {
      label: "Finished",
      at: run.finishedAt,
      delta: delta(run.startedAt, run.finishedAt, "running"),
    },
  ];

  return (
    // A container query rather than a viewport one, because this strip is drawn
    // twice at two different sizes on the same screen: full width above the
    // trace, and again inside the 420px inspector. What it should do depends on
    // the box it is in, not on how wide the window is. The threshold sits below
    // the inspector's width so that pane is untouched, and above a phone's, so
    // only the phone reflows.
    <div className={cn("@container", className)}>
      <div className="grid grid-cols-2 gap-x-4 gap-y-2 @sm:flex @sm:items-stretch @sm:gap-0">
        {stages.map((stage, i) => (
          <div key={stage.label} className="flex min-w-0 items-center gap-3 @sm:flex-1">
            <div className="min-w-0">
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                {stage.label}
              </div>
              <div className="font-mono text-xs tabular-nums">
                {stage.at === undefined ? "pending" : formatClockTime(stage.at)}
                {/* Stacked, there is no connector to hang the gap off, so it
                    rides with the stamp it measures back from. */}
                {stage.delta !== undefined && (
                  <span className="ml-1.5 text-[10px] text-muted-foreground @sm:hidden">
                    {stage.delta}
                  </span>
                )}
              </div>
            </div>
            {i < stages.length - 1 && (
              <div className="hidden flex-1 items-center gap-1 @sm:flex">
                <div className="h-px flex-1 bg-border" />
                <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                  {stages[i + 1]?.delta}
                </span>
                <div className="h-px flex-1 bg-border" />
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

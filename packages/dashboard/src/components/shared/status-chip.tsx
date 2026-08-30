/**
 * The one place status turns into colour, for all three things that have one:
 * a run, a batch, and a bulk action.
 *
 * They share a palette on purpose. A green chip means the same thing on every
 * screen (this finished the way it was meant to), an amber one means something
 * is waiting, and grey means it was stopped rather than that it failed. The
 * three vocabularies stay separate because they describe different lifecycles,
 * but nobody has to learn a second set of colours to read the second screen.
 */
import type { BatchDirectoryStatus, BulkStatus, RunStatus } from "@/lib/api";
import { cn } from "@/lib/utils";

export interface StatusStyle {
  label: string;
  /** Dot fill. */
  dot: string;
  text: string;
  /** Chip background, a tinted wash of the same hue. */
  bg: string;
}

const STATUS_STYLE: Record<RunStatus, StatusStyle> = {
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
  canceled: {
    label: "Canceled",
    dot: "bg-muted-foreground",
    text: "text-muted-foreground",
    bg: "bg-muted-foreground/10",
  },
  "pending-version": {
    label: "Pending version",
    dot: "bg-status-pending",
    text: "text-status-pending",
    bg: "bg-status-pending/10",
  },
};

export function statusStyle(status: RunStatus): StatusStyle {
  return STATUS_STYLE[status];
}

/**
 * A batch's four states. `canceled` shares the run palette's grey: a batch
 * whose parent was canceled did not fail, it was stopped.
 */
const BATCH_STATUS_STYLE: Record<BatchDirectoryStatus, StatusStyle> = {
  creating: {
    label: "Creating",
    dot: "bg-status-pending",
    text: "text-status-pending",
    bg: "bg-status-pending/10",
  },
  running: {
    label: "Running",
    dot: "bg-status-active",
    text: "text-status-active",
    bg: "bg-status-active/10",
  },
  settled: {
    label: "Settled",
    dot: "bg-status-success",
    text: "text-status-success",
    bg: "bg-status-success/10",
  },
  canceled: {
    label: "Canceled",
    dot: "bg-muted-foreground",
    text: "text-muted-foreground",
    bg: "bg-muted-foreground/10",
  },
};

export function batchStatusStyle(status: BatchDirectoryStatus): StatusStyle {
  return BATCH_STATUS_STYLE[status] ?? BATCH_STATUS_STYLE.creating;
}

/**
 * A bulk action's five states. `awaiting-confirmation` takes the amber a
 * waiting run takes, because it is the same fact: nothing moves until somebody
 * does something.
 */
const BULK_STATUS_STYLE: Record<BulkStatus, StatusStyle> = {
  resolving: {
    label: "Resolving",
    dot: "bg-status-pending",
    text: "text-status-pending",
    bg: "bg-status-pending/10",
  },
  "awaiting-confirmation": {
    label: "Awaiting confirmation",
    dot: "bg-status-warning",
    text: "text-status-warning",
    bg: "bg-status-warning/10",
  },
  acting: {
    label: "Acting",
    dot: "bg-status-active",
    text: "text-status-active",
    bg: "bg-status-active/10",
  },
  completed: {
    label: "Completed",
    dot: "bg-status-success",
    text: "text-status-success",
    bg: "bg-status-success/10",
  },
  aborted: {
    label: "Aborted",
    dot: "bg-muted-foreground",
    text: "text-muted-foreground",
    bg: "bg-muted-foreground/10",
  },
};

export function bulkStatusStyle(status: BulkStatus): StatusStyle {
  return BULK_STATUS_STYLE[status] ?? BULK_STATUS_STYLE.resolving;
}

/** Dot, label, and tinted background, from any of the three palettes. */
export function Chip({
  style,
  live,
  className,
}: {
  style: StatusStyle;
  live?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-medium",
        style.bg,
        className
      )}
    >
      <span
        className={cn("h-1.5 w-1.5 rounded-full", style.dot, live === true && "animate-pulse")}
      />
      <span className={style.text}>{style.label}</span>
    </span>
  );
}

/** Dot, label, and tinted background. `live` pulses the dot for a moving run. */
export function StatusChip({
  status,
  live,
  className,
}: {
  status: RunStatus;
  live?: boolean;
  className?: string;
}) {
  const style = STATUS_STYLE[status];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-medium",
        style.bg,
        className
      )}
    >
      <span
        className={cn("h-1.5 w-1.5 rounded-full", style.dot, live === true && "animate-pulse")}
      />
      <span className={style.text}>{style.label}</span>
    </span>
  );
}

/** The dot alone, for dense rows. `live` adds the ping halo. */
export function StatusDot({
  status,
  live,
  className,
}: {
  status: RunStatus;
  live?: boolean;
  className?: string;
}) {
  const style = STATUS_STYLE[status];
  return (
    <span className={cn("relative inline-flex h-2 w-2 shrink-0", className)}>
      {live === true && (
        <span className={cn("absolute inset-0 animate-ping rounded-full opacity-75", style.dot)} />
      )}
      <span className={cn("relative h-2 w-2 rounded-full", style.dot)} />
    </span>
  );
}

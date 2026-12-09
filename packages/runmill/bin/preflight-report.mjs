/**
 * Text rendering for `runmill preflight`. Kept apart from the command so the
 * formatting can be tested without a server, the same way `trace-tree.mjs` is.
 */

/** A wait as days, hours, and minutes: `3d4h`, `5h12m`, `40m`. */
export function formatWait(ms) {
  if (!Number.isFinite(ms)) return "-";
  if (ms <= 0) return "due now";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
  const days = Math.floor(hours / 24);
  return `${days}d${hours % 24 ? `${hours % 24}h` : ""}`;
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Rows padded to the widest cell of each column, under their headers. */
function table(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  return [line(headers), ...rows.map(line)];
}

/** How long the longest timed wait among a task's runs in flight has to go. */
function longestWait(task, checkedAt) {
  const timed = task.lastResumeAt === undefined ? undefined : formatWait(task.lastResumeAt - checkedAt);
  const open = task.openWaits > 0 ? `${task.openWaits} untimed` : undefined;
  if (timed && open) return `${timed} (+${open})`;
  return timed ?? open ?? "-";
}

/**
 * Render a `PreflightReport` for a terminal: one row per task with runs in
 * flight, then the code versions those runs last ran on, then what the check
 * left out and what it cost.
 */
export function formatPreflight(report, opts = {}) {
  const lines = [];
  const tasks = report.tasks.filter((t) => t.inFlight > 0);
  const scope = opts.tasks && opts.tasks.length > 0 ? ` for ${opts.tasks.join(", ")}` : "";
  if (tasks.length === 0) {
    lines.push(`no runs in flight${scope}`);
  } else {
    lines.push(
      ...table(
        ["task", "in flight", "waiting", "running", "pending-version", "drifted", "longest wait"],
        tasks.map((t) => [
          t.taskId,
          String(t.inFlight),
          String(t.waiting),
          String(t.running),
          String(t.pendingVersion),
          String(t.drifted),
          longestWait(t, report.checkedAt),
        ])
      )
    );
    lines.push("");
    lines.push(
      ...table(
        ["task", "last ran on", "runs", "drifted"],
        tasks.flatMap((t) =>
          t.versions.map((v) => [t.taskId, v.version ?? "(no version recorded)", String(v.runs), String(v.drifted)])
        )
      )
    );
  }
  const notStarted = report.totals.notStarted;
  if (notStarted > 0) {
    lines.push("");
    lines.push(
      `${plural(notStarted, "run")} parked before their first pass ${notStarted === 1 ? "is" : "are"} not ` +
        `counted: with nothing recorded, any version of the task is safe for them.`
    );
  }
  if (!report.coverage.complete) {
    lines.push("");
    lines.push(
      `The index is still looking for runs that parked before ${new Date(report.coverage.since).toISOString()} ` +
        `and have not changed since. Counts may be low; check again in a minute.`
    );
  }
  lines.push("");
  lines.push(`checked ${plural(report.objects, "index object")} in ${report.env}`);
  return lines.join("\n");
}

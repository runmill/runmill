/**
 * Tree rendering for `runmill trace`. It lives in its own module so the
 * formatter stays a pure function the CLI tests can exercise without a server,
 * and so the CLI keeps no dependencies.
 */

/** Pick the coarsest unit that still reads exactly, from ms up to hours. */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m${Math.round((ms % 60_000) / 1000)}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * Render a `RunTrace` as an indented tree. Spans arrive flat and linked
 * through `parentId`, so this walks them into depth order once. A span whose
 * parent is absent from the list still prints, at the root.
 */
export function formatTrace(trace) {
  const run = trace.run;
  const spans = trace.spans ?? [];
  const logs = trace.logs ?? [];
  const children = trace.children ?? [];

  const lines = [`run ${run.id}  ${run.taskId}  ${run.status}`];

  const stamps = [`created ${new Date(run.createdAt).toISOString()}`];
  if (run.dequeuedAt !== undefined) {
    stamps.push(`queued ${formatDuration(run.dequeuedAt - run.createdAt)}`);
  }
  const ranFrom = run.startedAt ?? run.dequeuedAt;
  if (ranFrom !== undefined) {
    stamps.push(
      run.finishedAt !== undefined ? `ran ${formatDuration(run.finishedAt - ranFrom)}` : "ran open"
    );
  }
  lines.push(stamps.join("  "));

  const byParent = new Map();
  for (const span of spans) {
    const key = span.parentId ?? "";
    const bucket = byParent.get(key);
    if (bucket) bucket.push(span);
    else byParent.set(key, [span]);
  }
  const ids = new Set(spans.map((span) => span.id));
  const roots = spans.filter((span) => span.parentId === undefined || !ids.has(span.parentId));

  const rows = [];
  const walk = (span, depth) => {
    rows.push({
      label: `${"  ".repeat(depth + 1)}${span.kind} ${span.name}`,
      duration:
        span.endedAt === undefined ? "open" : formatDuration(span.endedAt - span.startedAt),
      status: span.status,
      error: span.error?.name ?? "",
    });
    for (const child of byParent.get(span.id) ?? []) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);

  if (rows.length === 0) {
    lines.push("  no spans recorded");
  } else {
    const labels = Math.max(...rows.map((row) => row.label.length));
    const durations = Math.max(...rows.map((row) => row.duration.length));
    for (const row of rows) {
      const tail = row.error === "" ? row.status : `${row.status}  ${row.error}`;
      lines.push(`${row.label.padEnd(labels)}  ${row.duration.padStart(durations)}  ${tail}`);
    }
  }

  lines.push(`${plural(logs.length, "log line")}, ${plural(children.length, "child run")}`);
  return lines.join("\n");
}

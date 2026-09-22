/**
 * Waterfall composition: the pure half of the run detail trace view.
 *
 * The engine sends spans flat and links them through `parentId`, so the first
 * job here is a tree. Everything else answers one of three questions the
 * waterfall asks on every render: where does a bar sit on the shared time axis,
 * which rows are visible right now, and which span does a log line belong to.
 *
 * These functions never touch React or the DOM, which is what lets a render
 * smoke test exercise the layout logic directly.
 */
import type { LogLine, RunTrace, TraceSpan } from "@/lib/api";
import type { LogMode } from "@/lib/url-state";

/** Stands in for the run itself, which is a row but not a span. */
export const ROOT_SPAN_ID = "__run";

/** Kinds whose time is parked rather than executed, so nothing bills for it. */
const PARKED_KINDS = new Set(["queue", "wait", "retry-gap", "dispatch"]);

export interface TraceNode {
  span: TraceSpan;
  children: TraceNode[];
}

/** One rendered line of the waterfall, below the run root row. */
export type TraceRow =
  | { key: string; type: "span"; span: TraceSpan; depth: number; expandable: boolean }
  /** The summary of an expanded child run, indented under its span. */
  | { key: string; type: "child"; span: TraceSpan; depth: number }
  | { key: string; type: "log"; log: LogLine; depth: number };

/**
 * Link the flat span list into a tree. Every span is visited twice, once to
 * make its node and once to attach it, so an out of order parent still works
 * and the cost stays linear in the number of spans.
 *
 * A span whose `parentId` names nothing in this trace becomes a root rather
 * than disappearing, which is how a partial trace still renders.
 */
export function buildTree(spans: readonly TraceSpan[]): TraceNode[] {
  const nodes = new Map<string, TraceNode>();
  const ordered: TraceNode[] = [];
  for (const span of spans) {
    if (nodes.has(span.id)) continue; // A repeated id would render twice.
    const node: TraceNode = { span, children: [] };
    nodes.set(span.id, node);
    ordered.push(node);
  }
  const roots: TraceNode[] = [];
  for (const node of ordered) {
    const parentId = node.span.parentId;
    const parent = parentId === undefined ? undefined : nodes.get(parentId);
    if (parent === undefined || parent === node) roots.push(node);
    else parent.children.push(node);
  }
  return roots;
}

/** Where a span's bar ends: its own stamp, or the live edge while it is open. */
export function spanEnd(span: TraceSpan, liveEdge: number): number {
  return span.endedAt ?? Math.max(span.startedAt, liveEdge);
}

/** True while the span has no end stamp, which is how a parked wait reads. */
export function isOpen(span: TraceSpan): boolean {
  return span.endedAt === undefined;
}

/**
 * Depth first walk into rows, honouring the expanded set: a collapsed child
 * span hides both its summary row and anything nested under it.
 *
 * `seen` guards against a `parentId` cycle in untrusted data.
 */
export function flattenSpans(
  nodes: readonly TraceNode[],
  expanded: readonly string[],
  depth = 0,
  out: TraceRow[] = [],
  seen = new Set<string>()
): TraceRow[] {
  for (const node of nodes) {
    if (seen.has(node.span.id)) continue;
    seen.add(node.span.id);
    const isChild = node.span.kind === "child";
    const open = expanded.includes(node.span.id);
    out.push({
      key: `span-${node.span.id}`,
      type: "span",
      span: node.span,
      depth,
      expandable: isChild && node.span.childRunId !== undefined,
    });
    if (isChild && !open) continue;
    if (isChild) out.push({ key: `child-${node.span.id}`, type: "child", span: node.span, depth: depth + 1 });
    flattenSpans(node.children, expanded, depth + 1, out, seen);
  }
  return out;
}

/**
 * Drop each log line under the deepest visible span that covers its timestamp,
 * which is how a log reads as belonging to the step that emitted it. Lines that
 * no span covers, such as one written between two steps, attach to the last row
 * so they never vanish.
 */
export function interleaveLogs(
  rows: readonly TraceRow[],
  logs: readonly LogLine[],
  mode: LogMode,
  liveEdge: number
): TraceRow[] {
  const base = [...rows];
  if (mode === "off" || logs.length === 0) return base;

  const visible = mode === "errors" ? logs.filter((l) => l.level === "error") : logs;
  if (visible.length === 0) return base;

  const byOwner = new Map<number, LogLine[]>();
  for (const log of visible) {
    let owner = -1;
    let ownerDepth = -1;
    base.forEach((row, i) => {
      if (row.type !== "span") return;
      const covers = log.at >= row.span.startedAt && log.at <= spanEnd(row.span, liveEdge);
      if (covers && row.depth >= ownerDepth) {
        owner = i;
        ownerDepth = row.depth;
      }
    });
    if (owner === -1) owner = base.length - 1;
    const list = byOwner.get(owner);
    if (list === undefined) byOwner.set(owner, [log]);
    else list.push(log);
  }

  const out: TraceRow[] = [];
  // An empty waterfall still shows its logs, at the root row's indent.
  if (base.length === 0) {
    for (const log of sortLogs(visible)) {
      out.push({ key: logKey(log), type: "log", log, depth: 0 });
    }
    return out;
  }
  base.forEach((row, i) => {
    out.push(row);
    const attached = byOwner.get(i);
    if (attached === undefined) return;
    for (const log of sortLogs(attached)) {
      out.push({ key: logKey(log), type: "log", log, depth: row.depth + 1 });
    }
  });
  return out;
}

function sortLogs(logs: readonly LogLine[]): LogLine[] {
  return [...logs].sort((a, b) => a.at - b.at || a.pass - b.pass || a.seq - b.seq);
}

/** A log line is unique per replay pass and sequence within that pass. */
export function logKey(log: LogLine): string {
  return `log-${log.pass}-${log.seq}`;
}

export interface TraceBounds {
  start: number;
  end: number;
  /** Never zero, so a bar's percentage width is always defined. */
  total: number;
}

/**
 * The shared time axis. It opens at the trigger and closes at the finish, or at
 * the current moment while anything is still open, so a live run's bars grow
 * with the clock instead of pinning to a stale edge.
 */
export function traceBounds(trace: RunTrace, now: number): TraceBounds {
  let start = trace.run.createdAt;
  let end = trace.run.finishedAt ?? now;
  for (const span of trace.spans) {
    if (span.startedAt < start) start = span.startedAt;
    const finish = spanEnd(span, now);
    if (finish > end) end = finish;
  }
  for (const log of trace.logs) {
    if (log.at > end) end = log.at;
    if (log.at < start) start = log.at;
  }
  return { start, end, total: Math.max(1, end - start) };
}

/**
 * Wall clock minus the stretches nobody is billed for: queue time, parked
 * waits, and retry backoff. This is the number that makes a run parked on a
 * three day approval look cheap rather than alarming.
 */
export function billedMs(trace: RunTrace, bounds: TraceBounds, liveEdge: number): number {
  let parked = 0;
  for (const span of trace.spans) {
    if (!PARKED_KINDS.has(span.kind)) continue;
    const from = Math.max(span.startedAt, bounds.start);
    const to = Math.min(spanEnd(span, liveEdge), bounds.end);
    if (to > from) parked += to - from;
  }
  return Math.max(0, bounds.total - parked);
}

/** The attempt a span ran under, inherited from its parent when it has none. */
export function attemptIndex(
  nodes: readonly TraceNode[],
  inherited?: number,
  into = new Map<string, number>()
): Map<string, number> {
  for (const node of nodes) {
    const attempt = node.span.attempt ?? inherited;
    if (attempt !== undefined) into.set(node.span.id, attempt);
    attemptIndex(node.children, attempt, into);
  }
  return into;
}

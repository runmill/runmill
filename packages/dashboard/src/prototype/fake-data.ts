/**
 * THROWAWAY PROTOTYPE DATA.
 *
 * Three variants of the redesigned Runmill dashboard, switchable via
 * `?variant=` on the `/prototype` route. Everything here is fabricated in the
 * browser: no API calls, no persistence, no imports from `@/lib/api`.
 */

export type PrototypeStatus =
  | "completed"
  | "failed"
  | "running"
  | "waiting"
  | "canceled"
  | "pending";

export type TaskKind = "task" | "schedule";

export const NOW = Date.parse("2026-08-28T14:42:00Z");

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

/* ------------------------------------------------------------------ shell */

export const ENVIRONMENTS = [
  { id: "production", label: "production", short: "prod", runs24h: 18402 },
  { id: "staging", label: "staging", short: "stg", runs24h: 1204 },
  { id: "preview:pr-42", label: "preview:pr-42", short: "pr-42", runs24h: 87 },
];

export type NavId =
  | "runs"
  | "tasks"
  | "queues"
  | "schedules"
  | "batches"
  | "tokens"
  | "alerts"
  | "metrics";

export const NAV: { id: NavId; label: string; badge?: string }[] = [
  { id: "runs", label: "Runs", badge: "12" },
  { id: "tasks", label: "Tasks" },
  { id: "queues", label: "Queues" },
  { id: "schedules", label: "Schedules" },
  { id: "batches", label: "Batches" },
  { id: "tokens", label: "Tokens" },
  { id: "alerts", label: "Alerts", badge: "3" },
  { id: "metrics", label: "Metrics" },
];

/** One line of placeholder copy per stub destination. */
export const STUB_COPY: Record<NavId, string> = {
  runs: "",
  metrics: "",
  tasks: "34 registered tasks across 6 files, each with its schema, retry policy, and last deploy.",
  queues: "9 queues, fairness lanes keyed by concurrencyKey, with per lane concurrency and depth.",
  schedules: "11 cron and interval schedules with next tick, last run, and per schedule timezone.",
  batches: "142 batches in the last 24h with per batch progress, failures, and a resume affordance.",
  tokens: "27 open waitpoint tokens awaiting completion, with age, owning run, and a complete action.",
  alerts: "5 alert rules over failure rate, queue depth, and stuck waits, with delivery channels.",
};

export const COMMAND_PALETTE_ITEMS: { group: string; label: string; hint?: string }[] = [
  { group: "Jump to", label: "Runs", hint: "g r" },
  { group: "Jump to", label: "Queues", hint: "g q" },
  { group: "Jump to", label: "Metrics", hint: "g m" },
  { group: "Actions", label: "Replay selected run", hint: "shift r" },
  { group: "Actions", label: "Cancel selected run", hint: "shift c" },
  { group: "Actions", label: "Switch environment", hint: "e" },
  { group: "Recent", label: "run_9f3a2c  billing.reconcile-invoice" },
  { group: "Recent", label: "run_7b1e40  onboarding.drip-sequence" },
];

export const KEY_HINTS = [
  { keys: "j / k", label: "move" },
  { keys: "enter", label: "open run" },
  { keys: "x", label: "select" },
  { keys: "r", label: "replay" },
  { keys: "1-4", label: "inspector tab" },
  { keys: "cmd k", label: "command" },
];

/* -------------------------------------------------------------- runs list */

export interface FakeRun {
  id: string;
  shortId: string;
  taskId: string;
  kind: TaskKind;
  status: PrototypeStatus;
  createdAt: number;
  /** Milliseconds spent queued before the first attempt started. */
  queueMs: number;
  durationMs: number;
  attempts: number;
  queue: string;
  concurrencyKey?: string;
  tags: string[];
  /** True when this run parents child runs, so it heads a tree. */
  isRoot: boolean;
  parentRunId?: string;
  errorName?: string;
  /** Renders the animated live dot in the list. */
  live?: boolean;
}

export const RUNS: FakeRun[] = [
  {
    id: "run_9f3a2c7d81",
    shortId: "run_9f3a2c",
    taskId: "billing.reconcile-invoice",
    kind: "task",
    status: "failed",
    createdAt: NOW - 12 * MIN,
    queueMs: 1200,
    durationMs: 45300,
    attempts: 3,
    queue: "billing",
    concurrencyKey: "acct_8812",
    tags: ["acct:8812", "region:eu"],
    isRoot: false,
    errorName: "CardDeclinedError",
  },
  {
    id: "run_7b1e40a933",
    shortId: "run_7b1e40",
    taskId: "onboarding.drip-sequence",
    kind: "task",
    status: "completed",
    createdAt: NOW - 26 * MIN,
    queueMs: 380,
    durationMs: 127620,
    attempts: 1,
    queue: "default",
    tags: ["cohort:aug", "acct:1049"],
    isRoot: false,
  },
  {
    id: "run_4c8d1105ee",
    shortId: "run_4c8d11",
    taskId: "reports.nightly-rollup",
    kind: "task",
    status: "running",
    createdAt: NOW - 39 * SEC,
    queueMs: 900,
    durationMs: 38100,
    attempts: 1,
    queue: "reports",
    concurrencyKey: "org_204",
    tags: ["org:204", "nightly"],
    isRoot: true,
    live: true,
  },
  {
    id: "run_2a5f88b012",
    shortId: "run_2a5f88",
    taskId: "digest.daily-summary",
    kind: "schedule",
    status: "completed",
    createdAt: NOW - 3 * HOUR,
    queueMs: 250,
    durationMs: 18150,
    attempts: 1,
    queue: "default",
    tags: ["digest", "cron"],
    isRoot: false,
  },
  {
    id: "run_1d0e4477af",
    shortId: "run_1d0e44",
    taskId: "reports.render-pdf",
    kind: "task",
    status: "completed",
    createdAt: NOW - 34 * SEC,
    queueMs: 120,
    durationMs: 28600,
    attempts: 1,
    queue: "reports",
    concurrencyKey: "org_204",
    tags: ["org:204"],
    isRoot: false,
    parentRunId: "run_4c8d1105ee",
  },
  {
    id: "run_63bb90c1d4",
    shortId: "run_63bb90",
    taskId: "email.send-transactional",
    kind: "task",
    status: "completed",
    createdAt: NOW - 2 * MIN,
    queueMs: 90,
    durationMs: 740,
    attempts: 1,
    queue: "email",
    concurrencyKey: "tenant_31",
    tags: ["tenant:31"],
    isRoot: false,
  },
  {
    id: "run_a71cc4e208",
    shortId: "run_a71cc4",
    taskId: "webhooks.deliver",
    kind: "task",
    status: "waiting",
    createdAt: NOW - 8 * MIN,
    queueMs: 60,
    durationMs: 462000,
    attempts: 2,
    queue: "webhooks",
    concurrencyKey: "endpoint_7",
    tags: ["endpoint:7", "retry"],
    isRoot: false,
  },
  {
    id: "run_5e2210fb63",
    shortId: "run_5e2210",
    taskId: "search.reindex-shard",
    kind: "task",
    status: "running",
    createdAt: NOW - 4 * MIN,
    queueMs: 14200,
    durationMs: 226000,
    attempts: 1,
    queue: "indexing",
    concurrencyKey: "shard_03",
    tags: ["shard:03"],
    isRoot: true,
  },
  {
    id: "run_0c94ab7712",
    shortId: "run_0c94ab",
    taskId: "billing.reconcile-invoice",
    kind: "task",
    status: "completed",
    createdAt: NOW - 17 * MIN,
    queueMs: 640,
    durationMs: 4210,
    attempts: 1,
    queue: "billing",
    concurrencyKey: "acct_2290",
    tags: ["acct:2290", "region:us"],
    isRoot: false,
  },
  {
    id: "run_bb31f6d900",
    shortId: "run_bb31f6",
    taskId: "imports.csv-ingest",
    kind: "task",
    status: "canceled",
    createdAt: NOW - 51 * MIN,
    queueMs: 310,
    durationMs: 91400,
    attempts: 1,
    queue: "imports",
    tags: ["upload:9931"],
    isRoot: true,
  },
  {
    id: "run_ff4b02aa1c",
    shortId: "run_ff4b02",
    taskId: "cleanup.expire-sessions",
    kind: "schedule",
    status: "completed",
    createdAt: NOW - 62 * MIN,
    queueMs: 40,
    durationMs: 2130,
    attempts: 1,
    queue: "default",
    tags: ["cron"],
    isRoot: false,
  },
  {
    id: "run_38a1c50e7b",
    shortId: "run_38a1c5",
    taskId: "email.send-transactional",
    kind: "task",
    status: "failed",
    createdAt: NOW - 22 * MIN,
    queueMs: 110,
    durationMs: 3020,
    attempts: 3,
    queue: "email",
    concurrencyKey: "tenant_12",
    tags: ["tenant:12"],
    isRoot: false,
    errorName: "SmtpTimeoutError",
  },
  {
    id: "run_c0de19b4a5",
    shortId: "run_c0de19",
    taskId: "webhooks.deliver",
    kind: "task",
    status: "pending",
    createdAt: NOW - 20 * SEC,
    queueMs: 20000,
    durationMs: 0,
    attempts: 0,
    queue: "webhooks",
    concurrencyKey: "endpoint_2",
    tags: ["endpoint:2"],
    isRoot: false,
  },
  {
    id: "run_71e5ac0d33",
    shortId: "run_71e5ac",
    taskId: "reports.nightly-rollup",
    kind: "schedule",
    status: "completed",
    createdAt: NOW - 5 * HOUR,
    queueMs: 700,
    durationMs: 61400,
    attempts: 1,
    queue: "reports",
    concurrencyKey: "org_11",
    tags: ["org:11", "cron"],
    isRoot: true,
  },
  {
    id: "run_2f7708be91",
    shortId: "run_2f7708",
    taskId: "search.reindex-shard",
    kind: "task",
    status: "failed",
    createdAt: NOW - 44 * MIN,
    queueMs: 8300,
    durationMs: 154000,
    attempts: 2,
    queue: "indexing",
    concurrencyKey: "shard_07",
    tags: ["shard:07"],
    isRoot: false,
    errorName: "ShardLockTimeout",
  },
  {
    id: "run_9002dd4c17",
    shortId: "run_9002dd",
    taskId: "imports.csv-ingest",
    kind: "task",
    status: "waiting",
    createdAt: NOW - 11 * MIN,
    queueMs: 220,
    durationMs: 604000,
    attempts: 1,
    queue: "imports",
    tags: ["upload:1042", "approval"],
    isRoot: false,
  },
  {
    id: "run_46ba7e2fd8",
    shortId: "run_46ba7e",
    taskId: "email.send-transactional",
    kind: "task",
    status: "completed",
    createdAt: NOW - 6 * MIN,
    queueMs: 70,
    durationMs: 610,
    attempts: 1,
    queue: "email",
    concurrencyKey: "tenant_31",
    tags: ["tenant:31"],
    isRoot: false,
  },
  {
    id: "run_e51a3399c6",
    shortId: "run_e51a33",
    taskId: "billing.reconcile-invoice",
    kind: "task",
    status: "running",
    createdAt: NOW - 51 * SEC,
    queueMs: 4100,
    durationMs: 46900,
    attempts: 1,
    queue: "billing",
    concurrencyKey: "acct_8812",
    tags: ["acct:8812", "region:eu"],
    isRoot: false,
  },
  {
    id: "run_7cc0e1b530",
    shortId: "run_7cc0e1",
    taskId: "cleanup.expire-sessions",
    kind: "schedule",
    status: "canceled",
    createdAt: NOW - 2 * HOUR,
    queueMs: 50,
    durationMs: 480,
    attempts: 1,
    queue: "default",
    tags: ["cron"],
    isRoot: false,
  },
  {
    id: "run_a9f7d20b44",
    shortId: "run_a9f7d2",
    taskId: "onboarding.drip-sequence",
    kind: "task",
    status: "waiting",
    createdAt: NOW - 33 * MIN,
    queueMs: 190,
    durationMs: 1_680_000,
    attempts: 1,
    queue: "default",
    tags: ["cohort:aug", "acct:2277"],
    isRoot: false,
  },
  {
    id: "run_10bb4e77c2",
    shortId: "run_10bb4e",
    taskId: "webhooks.deliver",
    kind: "task",
    status: "completed",
    createdAt: NOW - 9 * MIN,
    queueMs: 130,
    durationMs: 1840,
    attempts: 2,
    queue: "webhooks",
    concurrencyKey: "endpoint_7",
    tags: ["endpoint:7"],
    isRoot: false,
  },
  {
    id: "run_dd63f0a819",
    shortId: "run_dd63f0",
    taskId: "imports.csv-ingest",
    kind: "task",
    status: "pending",
    createdAt: NOW - 6 * SEC,
    queueMs: 6000,
    durationMs: 0,
    attempts: 0,
    queue: "imports",
    tags: ["upload:1188"],
    isRoot: false,
  },
];

export const TASK_IDS = [...new Set(RUNS.map((r) => r.taskId))].sort();
export const QUEUE_IDS = [...new Set(RUNS.map((r) => r.queue))].sort();
export const TAG_IDS = [...new Set(RUNS.flatMap((r) => r.tags))].sort();

export const STATUS_ORDER: PrototypeStatus[] = [
  "running",
  "waiting",
  "pending",
  "completed",
  "failed",
  "canceled",
];

export const STATUS_COUNTS = STATUS_ORDER.map((status) => ({
  status,
  count: RUNS.filter((r) => r.status === status).length,
}));

export const COLUMNS: { id: string; label: string; locked?: boolean; off?: boolean }[] = [
  { id: "id", label: "Run", locked: true },
  { id: "task", label: "Task", locked: true },
  { id: "status", label: "Status", locked: true },
  { id: "created", label: "Created" },
  { id: "queueTime", label: "Queue time" },
  { id: "duration", label: "Duration" },
  { id: "attempts", label: "Attempts" },
  { id: "queue", label: "Queue" },
  { id: "tags", label: "Tags" },
  { id: "version", label: "Version", off: true },
  { id: "concurrencyKey", label: "Concurrency key", off: true },
];

export const MORE_FILTERS = [
  { id: "runId", label: "Run ID", placeholder: "run_9f3a2c7d81" },
  { id: "batch", label: "Batch", placeholder: "batch_44e1" },
  { id: "schedule", label: "Schedule", placeholder: "sched_daily-digest" },
  { id: "concurrencyKey", label: "Concurrency key", placeholder: "acct_8812" },
  { id: "idempotencyKey", label: "Idempotency key", placeholder: "inv-2026-08-8812" },
];

export const TIME_RANGES = ["15m", "1h", "6h", "24h", "7d"];

/* ------------------------------------------------------------- run detail */

export type SpanKind = "queue" | "attempt" | "step" | "wait" | "gap" | "child";

export interface Span {
  id: string;
  label: string;
  kind: SpanKind;
  /** Offsets in ms from the trace origin, which is the trigger timestamp. */
  start: number;
  end: number;
  status: "completed" | "failed" | "running" | "waiting" | "canceled";
  note?: string;
  children?: Span[];
  /** Attempt this span belongs to, set on attempt spans and inherited by steps. */
  attempt?: number;
  /** Memoized value the step wrote to the replay log. */
  result?: unknown;
  error?: { name: string; message: string; stack: string };
  /** Small key/value blob the inspector shows for a selected span. */
  properties?: Record<string, unknown>;
}

export interface AttemptError {
  attempt: number;
  name: string;
  message: string;
  atOffset: number;
}

export interface LogLine {
  seq: number;
  pass: number;
  level: "debug" | "info" | "warn" | "error";
  atOffset: number;
  message: string;
}

export interface FakeRunDetail {
  id: string;
  shortId: string;
  taskId: string;
  kind: TaskKind;
  status: PrototypeStatus;
  environment: string;
  queue: string;
  concurrencyKey?: string;
  idempotencyKey?: string;
  tags: string[];
  retryPolicy: string;
  attemptCount: number;
  maxAttempts: number;
  parentRunId?: string;
  rootRunId?: string;
  childRunId?: string;
  replayOf?: string;
  scheduleId?: string;
  version: string;
  triggeredAt: number;
  /** Offsets in ms from `triggeredAt`. */
  dequeuedOffset: number;
  startedOffset: number;
  finishedOffset?: number;
  traceEnd: number;
  spans: Span[];
  payload: unknown;
  output?: unknown;
  context: unknown;
  error?: { name: string; message: string; stack: string };
  attemptErrors?: AttemptError[];
  logs: LogLine[];
}

const CARD_STACK = `CardDeclinedError: The card issuer declined this charge (code: insufficient_funds)
    at chargeCard (src/tasks/billing/reconcile-invoice.ts:118:11)
    at async Object.run (src/tasks/billing/reconcile-invoice.ts:64:22)
    at async replayStep (node_modules/runmill/dist/engine/replay.js:212:18)
    at async runAttempt (node_modules/runmill/dist/engine/attempt.js:88:5)
    at async RunDurableObject.tick (node_modules/runmill/dist/engine/run-do.js:341:7)`;

const DETAILS: FakeRunDetail[] = [
  {
    id: "run_9f3a2c7d81",
    shortId: "run_9f3a2c",
    taskId: "billing.reconcile-invoice",
    kind: "task",
    status: "failed",
    environment: "production",
    queue: "billing",
    concurrencyKey: "acct_8812",
    idempotencyKey: "inv-2026-08-8812",
    tags: ["acct:8812", "region:eu"],
    retryPolicy: "3 attempts, exponential, 5s to 60s, factor 2",
    attemptCount: 3,
    maxAttempts: 3,
    rootRunId: "run_9f3a2c7d81",
    version: "20260828.3",
    triggeredAt: NOW - 12 * MIN,
    dequeuedOffset: 1200,
    startedOffset: 1200,
    finishedOffset: 46500,
    traceEnd: 46500,
    spans: [
      {
        id: "q",
        label: "queued",
        kind: "queue",
        start: 0,
        end: 1200,
        status: "completed",
        note: "lane acct_8812",
        properties: { queue: "billing", concurrencyKey: "acct_8812", positionAtEnqueue: 3, concurrency: 4 },
      },
      {
        id: "a1",
        label: "attempt 1",
        kind: "attempt",
        start: 1200,
        end: 6200,
        status: "failed",
        attempt: 1,
        error: { name: "CardDeclinedError", message: "insufficient_funds", stack: CARD_STACK },
        properties: { attempt: 1, maxAttempts: 3, machine: "small-1x", replayPass: 1 },
        children: [
          {
            id: "a1s1",
            label: "step.do fetch-invoice",
            kind: "step",
            start: 1400,
            end: 2600,
            status: "completed",
            result: { invoiceId: "inv_8812_2026_08", lineItems: 4, totalCents: 249900, currency: "EUR" },
            properties: { memoKey: "fetch-invoice#1", cached: false, bytes: 812 },
          },
          {
            id: "a1s2",
            label: "step.do charge-card",
            kind: "step",
            start: 2700,
            end: 6100,
            status: "failed",
            error: { name: "CardDeclinedError", message: "insufficient_funds", stack: CARD_STACK },
            properties: { memoKey: "charge-card#1", provider: "stripe", idempotent: true },
          },
        ],
      },
      {
        id: "g1",
        label: "retry backoff",
        kind: "gap",
        start: 6200,
        end: 11200,
        status: "waiting",
        note: "no compute billed",
        properties: { backoffMs: 5000, factor: 2, nextAttempt: 2, billedMs: 0 },
      },
      {
        id: "a2",
        label: "attempt 2",
        kind: "attempt",
        start: 11200,
        end: 16000,
        status: "failed",
        attempt: 2,
        error: { name: "CardDeclinedError", message: "insufficient_funds", stack: CARD_STACK },
        properties: { attempt: 2, maxAttempts: 3, machine: "small-1x", replayPass: 2 },
        children: [
          {
            id: "a2s1",
            label: "step.do fetch-invoice",
            kind: "step",
            start: 11250,
            end: 11310,
            status: "completed",
            note: "memoized",
            result: { invoiceId: "inv_8812_2026_08", lineItems: 4, totalCents: 249900, currency: "EUR" },
            properties: { memoKey: "fetch-invoice#1", cached: true, replayedFromPass: 1 },
          },
          {
            id: "a2s2",
            label: "step.do charge-card",
            kind: "step",
            start: 11400,
            end: 15900,
            status: "failed",
            error: { name: "CardDeclinedError", message: "insufficient_funds", stack: CARD_STACK },
            properties: { memoKey: "charge-card#1", provider: "stripe", idempotent: true },
          },
        ],
      },
      {
        id: "g2",
        label: "retry backoff",
        kind: "gap",
        start: 16000,
        end: 26000,
        status: "waiting",
        note: "no compute billed",
        properties: { backoffMs: 10000, factor: 2, nextAttempt: 3, billedMs: 0 },
      },
      {
        id: "a3",
        label: "attempt 3",
        kind: "attempt",
        start: 26000,
        end: 46500,
        status: "failed",
        attempt: 3,
        error: {
          name: "CardDeclinedError",
          message: "insufficient_funds (final attempt)",
          stack: CARD_STACK,
        },
        properties: { attempt: 3, maxAttempts: 3, machine: "small-1x", replayPass: 3 },
        children: [
          {
            id: "a3s1",
            label: "step.do fetch-invoice",
            kind: "step",
            start: 26050,
            end: 26120,
            status: "completed",
            note: "memoized",
            result: { invoiceId: "inv_8812_2026_08", lineItems: 4, totalCents: 249900, currency: "EUR" },
            properties: { memoKey: "fetch-invoice#1", cached: true, replayedFromPass: 1 },
          },
          {
            id: "a3s2",
            label: "step.do charge-card",
            kind: "step",
            start: 26200,
            end: 46400,
            status: "failed",
            error: {
              name: "CardDeclinedError",
              message: "insufficient_funds (final attempt)",
              stack: CARD_STACK,
            },
            properties: { memoKey: "charge-card#1", provider: "stripe", idempotent: true },
          },
        ],
      },
    ],
    payload: {
      invoiceId: "inv_8812_2026_08",
      accountId: "acct_8812",
      amountCents: 249900,
      currency: "EUR",
      dryRun: false,
    },
    context: {
      run: { id: "run_9f3a2c7d81", attempt: 3, isTest: false },
      task: { id: "billing.reconcile-invoice", version: "20260828.3" },
      queue: { name: "billing", concurrencyKey: "acct_8812", concurrency: 4 },
      environment: { name: "production", region: "weur" },
      trigger: { source: "api", by: "svc_billing_cron" },
    },
    error: {
      name: "CardDeclinedError",
      message: "The card issuer declined this charge (code: insufficient_funds)",
      stack: CARD_STACK,
    },
    attemptErrors: [
      { attempt: 1, name: "CardDeclinedError", message: "insufficient_funds", atOffset: 6100 },
      { attempt: 2, name: "CardDeclinedError", message: "insufficient_funds", atOffset: 15900 },
      { attempt: 3, name: "CardDeclinedError", message: "insufficient_funds (final attempt)", atOffset: 46400 },
    ],
    logs: [
      { seq: 1, pass: 1, level: "info", atOffset: 1450, message: "reconciling invoice inv_8812_2026_08" },
      { seq: 2, pass: 1, level: "debug", atOffset: 2580, message: "invoice loaded, 4 line items, total 249900" },
      { seq: 3, pass: 1, level: "debug", atOffset: 2900, message: "posting charge to stripe, idempotency inv-2026-08-8812" },
      { seq: 4, pass: 1, level: "error", atOffset: 6090, message: "charge failed: insufficient_funds" },
      { seq: 5, pass: 2, level: "info", atOffset: 11300, message: "replayed step fetch-invoice from the memo log" },
      { seq: 6, pass: 2, level: "warn", atOffset: 11450, message: "retrying charge-card, attempt 2 of 3" },
      { seq: 7, pass: 2, level: "debug", atOffset: 13200, message: "issuer returned decline code 51" },
      { seq: 8, pass: 2, level: "error", atOffset: 15880, message: "charge failed: insufficient_funds" },
      { seq: 9, pass: 3, level: "info", atOffset: 26110, message: "replayed step fetch-invoice from the memo log" },
      { seq: 10, pass: 3, level: "debug", atOffset: 30000, message: "issuer retry window opened, re-posting charge" },
      { seq: 11, pass: 3, level: "error", atOffset: 46390, message: "charge failed: insufficient_funds, no attempts left" },
    ],
  },
  {
    id: "run_7b1e40a933",
    shortId: "run_7b1e40",
    taskId: "onboarding.drip-sequence",
    kind: "task",
    status: "completed",
    environment: "production",
    queue: "default",
    idempotencyKey: "drip-acct-1049",
    tags: ["cohort:aug", "acct:1049"],
    retryPolicy: "5 attempts, exponential, 1s to 30s, factor 2",
    attemptCount: 1,
    maxAttempts: 5,
    version: "20260828.3",
    triggeredAt: NOW - 26 * MIN,
    dequeuedOffset: 380,
    startedOffset: 380,
    finishedOffset: 128000,
    traceEnd: 128000,
    spans: [
      {
        id: "q",
        label: "queued",
        kind: "queue",
        start: 0,
        end: 380,
        status: "completed",
        properties: { queue: "default", concurrency: 25, positionAtEnqueue: 1 },
      },
      {
        id: "a1",
        label: "attempt 1",
        kind: "attempt",
        start: 380,
        end: 128000,
        status: "completed",
        attempt: 1,
        result: { emailsSent: 2, unsubscribed: false },
        properties: { attempt: 1, maxAttempts: 5, machine: "small-1x", replayPasses: 2 },
        children: [
          {
            id: "s1",
            label: "step.do send-welcome-email",
            kind: "step",
            start: 500,
            end: 1900,
            status: "completed",
            result: { providerId: "em_71a2", template: "welcome.v3" },
            properties: { memoKey: "send-welcome-email#1", cached: false },
          },
          {
            id: "w1",
            label: "wait.for 2m",
            kind: "wait",
            start: 1950,
            end: 121950,
            status: "waiting",
            note: "parked, zero compute",
            properties: {
              waitKind: "duration",
              durationMs: 120000,
              billedMs: 0,
              evictedFromMemory: true,
              resumedOnPass: 2,
            },
          },
          {
            id: "s2",
            label: "step.do send-followup",
            kind: "step",
            start: 122000,
            end: 127800,
            status: "completed",
            result: { providerId: "em_71b8", template: "followup.v1" },
            properties: { memoKey: "send-followup#1", cached: false, replayPass: 2 },
          },
        ],
      },
    ],
    payload: { accountId: "acct_1049", cohort: "aug", locale: "en-GB" },
    output: { emailsSent: 2, nextTouchAt: "2026-08-31T09:00:00Z", unsubscribed: false },
    context: {
      run: { id: "run_7b1e40a933", attempt: 1, isTest: false },
      task: { id: "onboarding.drip-sequence", version: "20260828.3" },
      queue: { name: "default", concurrency: 25 },
      environment: { name: "production", region: "weur" },
      trigger: { source: "api", by: "svc_signup" },
    },
    logs: [
      { seq: 1, pass: 1, level: "info", atOffset: 500, message: "starting drip sequence for acct_1049" },
      { seq: 2, pass: 1, level: "info", atOffset: 1900, message: "welcome email queued with provider id em_71a2" },
      { seq: 3, pass: 1, level: "debug", atOffset: 1950, message: "parking on wait.for 2m, run evicted from memory" },
      { seq: 4, pass: 2, level: "info", atOffset: 122000, message: "resumed after 120.0s parked, replaying 1 memoized step" },
      { seq: 5, pass: 2, level: "info", atOffset: 127800, message: "followup email queued with provider id em_71b8" },
    ],
  },
  {
    id: "run_4c8d1105ee",
    shortId: "run_4c8d11",
    taskId: "reports.nightly-rollup",
    kind: "task",
    status: "running",
    environment: "production",
    queue: "reports",
    concurrencyKey: "org_204",
    tags: ["org:204", "nightly"],
    retryPolicy: "3 attempts, exponential, 10s to 5m, factor 3",
    attemptCount: 1,
    maxAttempts: 3,
    childRunId: "run_1d0e4477af",
    rootRunId: "run_4c8d1105ee",
    version: "20260828.3",
    triggeredAt: NOW - 39 * SEC,
    dequeuedOffset: 900,
    startedOffset: 900,
    traceEnd: 39000,
    spans: [
      {
        id: "q",
        label: "queued",
        kind: "queue",
        start: 0,
        end: 900,
        status: "completed",
        note: "lane org_204",
        properties: { queue: "reports", concurrencyKey: "org_204", concurrency: 2, positionAtEnqueue: 2 },
      },
      {
        id: "a1",
        label: "attempt 1",
        kind: "attempt",
        start: 900,
        end: 39000,
        status: "running",
        attempt: 1,
        properties: { attempt: 1, maxAttempts: 3, machine: "medium-2x", replayPasses: 2 },
        children: [
          {
            id: "s1",
            label: "step.do load-accounts",
            kind: "step",
            start: 1000,
            end: 4300,
            status: "completed",
            result: { accounts: 1204, cursor: "acct_9931" },
            properties: { memoKey: "load-accounts#1", cached: false },
          },
          {
            id: "c1",
            label: "triggerAndWait reports.render-pdf",
            kind: "child",
            start: 4400,
            end: 33000,
            status: "completed",
            note: "run_1d0e44",
            result: { pdfKey: "reports/org_204/2026-08-27.pdf", pages: 34 },
            properties: {
              childRunId: "run_1d0e4477af",
              task: "reports.render-pdf",
              queue: "reports",
              waitKind: "child",
              billedMs: 0,
            },
            children: [
              { id: "c1q", label: "queued", kind: "queue", start: 4400, end: 4520, status: "completed" },
              {
                id: "c1s1",
                label: "step.do fetch-template",
                kind: "step",
                start: 4600,
                end: 5400,
                status: "completed",
                result: { template: "rollup.v7" },
              },
              {
                id: "c1s2",
                label: "step.do render",
                kind: "step",
                start: 5500,
                end: 31800,
                status: "completed",
                result: { pages: 34, bytes: 2_184_120 },
              },
              {
                id: "c1s3",
                label: "step.do store-pdf",
                kind: "step",
                start: 31900,
                end: 32900,
                status: "completed",
                result: { key: "reports/org_204/2026-08-27.pdf" },
              },
            ],
          },
          {
            id: "s2",
            label: "step.do upload-artifact",
            kind: "step",
            start: 33100,
            end: 39000,
            status: "running",
            properties: { memoKey: "upload-artifact#1", target: "r2://reports", cached: false },
          },
        ],
      },
    ],
    payload: { orgId: "org_204", period: "2026-08-27", formats: ["pdf", "csv"] },
    context: {
      run: { id: "run_4c8d1105ee", attempt: 1, isTest: false },
      task: { id: "reports.nightly-rollup", version: "20260828.3" },
      queue: { name: "reports", concurrencyKey: "org_204", concurrency: 2 },
      environment: { name: "production", region: "weur" },
      trigger: { source: "api", by: "svc_reports" },
    },
    logs: [
      { seq: 1, pass: 1, level: "info", atOffset: 1100, message: "rolling up org_204 for 2026-08-27" },
      { seq: 2, pass: 1, level: "debug", atOffset: 4280, message: "loaded 1,204 accounts" },
      { seq: 3, pass: 1, level: "info", atOffset: 4450, message: "triggerAndWait reports.render-pdf as run_1d0e4477af" },
      { seq: 4, pass: 1, level: "debug", atOffset: 20000, message: "child still rendering, parent parked" },
      { seq: 5, pass: 2, level: "info", atOffset: 32990, message: "child run completed in 28.6s, resuming" },
      { seq: 6, pass: 2, level: "info", atOffset: 33200, message: "uploading artifact to r2://reports/org_204/2026-08-27.pdf" },
      { seq: 7, pass: 2, level: "warn", atOffset: 37000, message: "upload slower than the 3s budget" },
    ],
  },
  {
    id: "run_2a5f88b012",
    shortId: "run_2a5f88",
    taskId: "digest.daily-summary",
    kind: "schedule",
    status: "completed",
    environment: "production",
    queue: "default",
    idempotencyKey: "digest-2026-08-28",
    tags: ["digest", "cron"],
    retryPolicy: "2 attempts, fixed, 30s",
    attemptCount: 1,
    maxAttempts: 2,
    replayOf: "run_5510ab99f1",
    scheduleId: "sched_daily-digest (0 9 * * *, Europe/London)",
    version: "20260828.1",
    triggeredAt: NOW - 3 * HOUR,
    dequeuedOffset: 250,
    startedOffset: 250,
    finishedOffset: 18400,
    traceEnd: 18400,
    spans: [
      {
        id: "q",
        label: "queued",
        kind: "queue",
        start: 0,
        end: 250,
        status: "completed",
        properties: { queue: "default", concurrency: 25, origin: "schedule" },
      },
      {
        id: "a1",
        label: "attempt 1",
        kind: "attempt",
        start: 250,
        end: 18400,
        status: "completed",
        attempt: 1,
        result: { delivered: 409, bounced: 3 },
        properties: { attempt: 1, maxAttempts: 2, machine: "small-1x", replayPasses: 2 },
        children: [
          {
            id: "s1",
            label: "step.do collect-metrics",
            kind: "step",
            start: 300,
            end: 6100,
            status: "completed",
            result: { series: 18, windowHours: 24 },
            properties: { memoKey: "collect-metrics#1", cached: false },
          },
          {
            id: "s2",
            label: "step.do render-digest",
            kind: "step",
            start: 6200,
            end: 12000,
            status: "completed",
            result: { bytes: 184_320, charts: 4 },
            properties: { memoKey: "render-digest#1", cached: false },
          },
          {
            id: "w1",
            label: "wait.forToken approval",
            kind: "wait",
            start: 12050,
            end: 12950,
            status: "completed",
            note: "token wpt_3f1c completed",
            result: { approved: true, by: "user_88" },
            properties: { waitKind: "token", tokenId: "wpt_3f1c", billedMs: 0, timeoutMs: 3_600_000 },
          },
          {
            id: "s3",
            label: "step.do send",
            kind: "step",
            start: 13000,
            end: 18300,
            status: "completed",
            result: { delivered: 409, bounced: 3 },
            properties: { memoKey: "send#1", cached: false, replayPass: 2 },
          },
        ],
      },
    ],
    payload: { date: "2026-08-28", recipients: 412, includeCharts: true },
    output: { delivered: 409, bounced: 3, renderMs: 5800 },
    context: {
      run: { id: "run_2a5f88b012", attempt: 1, isTest: false },
      task: { id: "digest.daily-summary", version: "20260828.1" },
      schedule: { id: "sched_daily-digest", cron: "0 9 * * *", timezone: "Europe/London" },
      queue: { name: "default", concurrency: 25 },
      environment: { name: "production", region: "weur" },
    },
    logs: [
      { seq: 1, pass: 1, level: "info", atOffset: 300, message: "schedule tick for sched_daily-digest" },
      { seq: 2, pass: 1, level: "debug", atOffset: 6100, message: "collected 18 metric series" },
      { seq: 3, pass: 1, level: "info", atOffset: 12000, message: "digest rendered, 412 recipients" },
      { seq: 4, pass: 1, level: "info", atOffset: 12050, message: "waiting on approval token wpt_3f1c" },
      { seq: 5, pass: 2, level: "info", atOffset: 13000, message: "token completed by user_88, resuming" },
      { seq: 6, pass: 2, level: "warn", atOffset: 18300, message: "3 addresses bounced" },
    ],
  },
];

const DETAIL_BY_ID = new Map(DETAILS.map((d) => [d.id, d]));

/** Non-empty by construction, narrowed once so callers stay tidy. */
const FIRST_RUN = RUNS[0] as FakeRun;

/** Hand authored detail where one exists, otherwise a plausible synthetic one. */
export function getRunDetail(runId: string): FakeRunDetail {
  const authored = DETAIL_BY_ID.get(runId);
  if (authored !== undefined) return authored;

  const run = RUNS.find((r) => r.id === runId) ?? FIRST_RUN;
  const total = Math.max(run.queueMs + run.durationMs, 1500);
  const stepEnd = run.queueMs + run.durationMs;
  return {
    id: run.id,
    shortId: run.shortId,
    taskId: run.taskId,
    kind: run.kind,
    status: run.status,
    environment: "production",
    queue: run.queue,
    concurrencyKey: run.concurrencyKey,
    idempotencyKey: undefined,
    tags: run.tags,
    retryPolicy: "3 attempts, exponential, 5s to 60s, factor 2",
    attemptCount: run.attempts,
    maxAttempts: 3,
    parentRunId: run.parentRunId,
    rootRunId: run.parentRunId ?? run.id,
    scheduleId: run.kind === "schedule" ? "sched_cleanup (*/15 * * * *, UTC)" : undefined,
    version: "20260828.3",
    triggeredAt: run.createdAt,
    dequeuedOffset: run.queueMs,
    startedOffset: run.queueMs,
    finishedOffset:
      run.status === "running" || run.status === "waiting" || run.status === "pending"
        ? undefined
        : stepEnd,
    traceEnd: total,
    spans: [
      {
        id: "q",
        label: "queued",
        kind: "queue",
        start: 0,
        end: run.queueMs,
        status: "completed",
        properties: { queue: run.queue, concurrencyKey: run.concurrencyKey ?? null },
      },
      {
        id: "a1",
        label: "attempt 1",
        kind: "attempt",
        start: run.queueMs,
        end: stepEnd,
        status: run.status === "pending" ? "waiting" : (run.status as Span["status"]),
        attempt: 1,
        properties: { attempt: 1, maxAttempts: 3, machine: "small-1x" },
        children: [
          {
            id: "s1",
            label: "step.do prepare",
            kind: "step",
            start: run.queueMs + 40,
            end: run.queueMs + Math.round(run.durationMs * 0.35),
            status: "completed",
            result: { ok: true, task: run.taskId },
            properties: { memoKey: "prepare#1", cached: false },
          },
          {
            id: "s2",
            label: "step.do execute",
            kind: "step",
            start: run.queueMs + Math.round(run.durationMs * 0.4),
            end: stepEnd,
            status: run.status === "failed" ? "failed" : "completed",
            result: run.status === "failed" ? undefined : { ok: true },
            properties: { memoKey: "execute#1", cached: false },
          },
        ],
      },
    ],
    payload: { id: run.id, task: run.taskId, note: "prototype payload" },
    output: run.status === "completed" ? { ok: true } : undefined,
    context: {
      run: { id: run.id, attempt: run.attempts },
      task: { id: run.taskId, version: "20260828.3" },
      queue: { name: run.queue, concurrencyKey: run.concurrencyKey },
      environment: { name: "production", region: "weur" },
    },
    error:
      run.errorName === undefined
        ? undefined
        : {
            name: run.errorName,
            message: "The prototype fabricates this failure.",
            stack: `${run.errorName}: fabricated\n    at run (src/tasks/prototype.ts:1:1)`,
          },
    logs: [
      { seq: 1, pass: 1, level: "info", atOffset: run.queueMs + 40, message: `starting ${run.taskId}` },
      { seq: 2, pass: 1, level: "debug", atOffset: stepEnd, message: "finished the last step" },
    ],
  };
}

/** Flattens the span tree into rows with a depth, honouring collapsed children. */
export function flattenSpans(
  spans: Span[],
  expandedChildren: Record<string, boolean>,
  depth = 0
): { span: Span; depth: number }[] {
  const out: { span: Span; depth: number }[] = [];
  for (const span of spans) {
    out.push({ span, depth });
    const collapsedChild = span.kind === "child" && expandedChildren[span.id] !== true;
    if (span.children !== undefined && !collapsedChild) {
      out.push(...flattenSpans(span.children, expandedChildren, depth + 1));
    }
  }
  return out;
}

/* ----------------------------------------------------------------- metrics */

export interface HourBucket {
  label: string;
  completed: number;
  failed: number;
  canceled: number;
  waiting: number;
}

const HOUR_SHAPE: [number, number, number, number][] = [
  [420, 6, 2, 38],
  [388, 4, 1, 31],
  [356, 5, 0, 29],
  [341, 3, 2, 27],
  [372, 9, 1, 33],
  [455, 12, 3, 44],
  [610, 18, 2, 61],
  [812, 24, 4, 88],
  [968, 31, 3, 104],
  [1042, 27, 5, 111],
  [1105, 22, 2, 118],
  [1160, 19, 4, 121],
  [1088, 96, 7, 133],
  [1012, 141, 9, 148],
  [994, 88, 6, 129],
  [1071, 34, 3, 117],
  [1124, 21, 2, 112],
  [1090, 17, 4, 108],
  [986, 15, 1, 96],
  [874, 13, 2, 84],
  [742, 11, 3, 71],
  [634, 9, 1, 60],
  [548, 8, 2, 51],
  [489, 7, 1, 46],
];

export const HOURLY: HourBucket[] = HOUR_SHAPE.map((row, i) => {
  const hour = new Date(NOW - (23 - i) * HOUR).getUTCHours();
  return {
    label: `${String(hour).padStart(2, "0")}:00`,
    completed: row[0],
    failed: row[1],
    canceled: row[2],
    waiting: row[3],
  };
});

export const METRIC_TILES = [
  { label: "Runs (24h)", value: "18,402", delta: "+8.1%", tone: "neutral" as const },
  { label: "Failure rate", value: "3.4%", delta: "+1.9pt", tone: "bad" as const },
  { label: "Failed (24h)", value: "621", delta: "+284", tone: "bad" as const },
  { label: "p50 duration", value: "1.4s", delta: "-120ms", tone: "good" as const },
  { label: "p95 duration", value: "31.2s", delta: "+4.1s", tone: "bad" as const },
  { label: "Parked time", value: "412h", delta: "billed 0s", tone: "good" as const },
];

export const TASK_LATENCY = [
  { task: "email.send-transactional", runs: 8104, p50: 610, p95: 1840, failRate: 0.4 },
  { task: "webhooks.deliver", runs: 4210, p50: 940, p95: 6100, failRate: 2.1 },
  { task: "billing.reconcile-invoice", runs: 2288, p50: 3200, p95: 46900, failRate: 9.8 },
  { task: "onboarding.drip-sequence", runs: 1602, p50: 2100, p95: 128000, failRate: 0.6 },
  { task: "imports.csv-ingest", runs: 941, p50: 18400, p95: 91400, failRate: 4.2 },
  { task: "search.reindex-shard", runs: 620, p50: 61000, p95: 226000, failRate: 6.4 },
  { task: "reports.nightly-rollup", runs: 412, p50: 38100, p95: 61400, failRate: 1.2 },
  { task: "digest.daily-summary", runs: 225, p50: 18150, p95: 22400, failRate: 0.0 },
];

export const QUEUE_DEPTHS = [
  { queue: "email", concurrency: 50, current: 12, series: [4, 6, 9, 7, 11, 14, 10, 8, 12, 15, 13, 12] },
  { queue: "webhooks", concurrency: 20, current: 88, series: [12, 18, 24, 31, 44, 61, 72, 80, 91, 87, 90, 88] },
  { queue: "billing", concurrency: 4, current: 31, series: [8, 9, 12, 18, 22, 27, 30, 34, 33, 30, 32, 31] },
  { queue: "reports", concurrency: 2, current: 6, series: [1, 2, 2, 3, 5, 6, 8, 7, 6, 5, 6, 6] },
  { queue: "indexing", concurrency: 3, current: 19, series: [2, 4, 7, 10, 14, 18, 21, 24, 22, 20, 19, 19] },
  { queue: "imports", concurrency: 8, current: 3, series: [6, 5, 4, 4, 3, 5, 4, 3, 2, 3, 4, 3] },
  { queue: "default", concurrency: 25, current: 9, series: [11, 10, 8, 9, 12, 14, 11, 10, 9, 8, 9, 9] },
];

export const ALERT_FEED = [
  {
    id: "al_1",
    severity: "critical" as const,
    title: "billing.reconcile-invoice failure rate above 5%",
    detail: "9.8% over 15m, 224 failed runs, mostly CardDeclinedError",
    atOffset: 9 * MIN,
  },
  {
    id: "al_2",
    severity: "warning" as const,
    title: "queue webhooks depth above 50",
    detail: "88 queued against concurrency 20, oldest queued 14.2s ago",
    atOffset: 41 * MIN,
  },
  {
    id: "al_3",
    severity: "warning" as const,
    title: "search.reindex-shard p95 regression",
    detail: "p95 226s against a 120s threshold",
    atOffset: 2 * HOUR,
  },
  {
    id: "al_4",
    severity: "resolved" as const,
    title: "email.send-transactional recovered",
    detail: "failure rate back under 1% after 22m",
    atOffset: 4 * HOUR,
  },
];

export const GLOBAL_STATS = [
  { label: "Running", value: "12", tone: "active" as const },
  { label: "Queued", value: "168", tone: "muted" as const },
  { label: "Waiting", value: "1,204", tone: "warning" as const },
  { label: "Failed 1h", value: "141", tone: "error" as const },
  { label: "p95", value: "31.2s", tone: "muted" as const },
  { label: "Concurrency", value: "38 / 112", tone: "muted" as const },
];

import type { RunId } from "@runmill/engine";
export type { RunId } from "@runmill/engine";
/**
 * React hooks for Runmill WebSocket subscriptions. Pass a scoped public
 * token instead of exposing `RUNMILL_API_KEY` to the browser. A type-only
 * task import can provide payload and output types without adding Worker
 * code to the browser bundle.
 */
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { OutputOf, PayloadOf } from "../task";
import {
  RunSubscription,
  TagSubscription,
  type ConnectFn,
  type PublicRun,
  type RunSubscriptionState,
  type TagSubscriptionState,
} from "../client/subscriptions";

export type { PublicRun, ConnectFn, OutputOf, PayloadOf };

interface RunmillContextValue {
  baseUrl: string;
  /** WebSocket opener for tests and non-browser runtimes. */
  connect?: ConnectFn;
}

const RunmillContext = createContext<RunmillContextValue>({ baseUrl: "/admin/runmill" });

export function RunmillProvider(props: {
  baseUrl?: string;
  connect?: ConnectFn;
  children?: ReactNode;
}): ReactNode {
  const value = useMemo(
    () => ({ baseUrl: props.baseUrl ?? "/admin/runmill", connect: props.connect }),
    [props.baseUrl, props.connect]
  );
  return createElement(RunmillContext.Provider, { value }, props.children);
}

export interface UseRunOptions {
  accessToken?: string;
  /** Overrides the provider's baseUrl for this hook. */
  baseUrl?: string;
}

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_RUN_STATE: RunSubscriptionState<unknown> = { streams: {} };
const EMPTY_TAG_STATE: TagSubscriptionState = { runs: [] };

function useRunSubscription<O>(
  runId: RunId | undefined,
  opts: UseRunOptions
): RunSubscriptionState<O> {
  const ctx = useContext(RunmillContext);
  const baseUrl = opts.baseUrl ?? ctx.baseUrl;
  const [sub, setSub] = useState<RunSubscription<O>>();
  useEffect(() => {
    if (runId === undefined) {
      setSub(undefined);
      return;
    }
    const s = new RunSubscription<O>(runId, {
      baseUrl,
      accessToken: opts.accessToken,
      connect: ctx.connect,
    });
    setSub(s);
    return () => s.close();
  }, [runId, baseUrl, opts.accessToken, ctx.connect]);
  return useSyncExternalStore(
    sub?.subscribe ?? NOOP_SUBSCRIBE,
    sub?.getSnapshot ?? (() => EMPTY_RUN_STATE as RunSubscriptionState<O>),
    sub?.getSnapshot ?? (() => EMPTY_RUN_STATE as RunSubscriptionState<O>)
  );
}

/** Subscribe to run status, decoded metadata, and typed output. */
export function useRun<T = unknown>(
  runId: RunId | undefined,
  opts: UseRunOptions = {}
): { run?: PublicRun<OutputOf<T>>; error?: Error } {
  const { run, error } = useRunSubscription<OutputOf<T>>(runId, opts);
  return { run, error };
}

/** Subscribe to a run and its persisted and live stream chunks. */
export function useRunWithStreams<T = unknown>(
  runId: RunId | undefined,
  opts: UseRunOptions = {}
): { run?: PublicRun<OutputOf<T>>; streams: Record<string, string[]>; error?: Error } {
  return useRunSubscription<OutputOf<T>>(runId, opts);
}

/** Subscribe to the runs carrying a tag. */
export function useRunsWithTag(
  tag: string | undefined,
  opts: UseRunOptions = {}
): TagSubscriptionState {
  const ctx = useContext(RunmillContext);
  const baseUrl = opts.baseUrl ?? ctx.baseUrl;
  const [sub, setSub] = useState<TagSubscription>();
  useEffect(() => {
    if (tag === undefined) {
      setSub(undefined);
      return;
    }
    const s = new TagSubscription(tag, {
      baseUrl,
      accessToken: opts.accessToken,
      connect: ctx.connect,
    });
    setSub(s);
    return () => s.close();
  }, [tag, baseUrl, opts.accessToken, ctx.connect]);
  return useSyncExternalStore(
    sub?.subscribe ?? NOOP_SUBSCRIBE,
    sub?.getSnapshot ?? (() => EMPTY_TAG_STATE),
    sub?.getSnapshot ?? (() => EMPTY_TAG_STATE)
  );
}

/** Read a trigger token's task ID without verifying its signature. */
export function taskIdFromToken(token: string): string | undefined {
  try {
    const body = token.split(".")[1]!;
    const padded = body.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (body.length % 4)) % 4);
    const claims = JSON.parse(atob(padded)) as { scope?: string };
    return claims.scope?.startsWith("trigger:") ? claims.scope.slice("trigger:".length) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Trigger the task named by a scoped token. The handler returns a run token,
 * and the hook uses it to subscribe to the new run.
 */
export function useTaskTrigger<T = unknown>(opts: { accessToken: string; baseUrl?: string }): {
  trigger: (payload: PayloadOf<T>) => Promise<{ runId: RunId } | undefined>;
  run?: PublicRun<OutputOf<T>>;
  error?: Error;
} {
  const ctx = useContext(RunmillContext);
  const baseUrl = (opts.baseUrl ?? ctx.baseUrl).replace(/\/+$/, "");
  const [started, setStarted] = useState<{ runId: RunId; token?: string }>();
  const [error, setError] = useState<Error>();
  const view = useRunSubscription<OutputOf<T>>(started?.runId, {
    baseUrl,
    accessToken: started?.token,
  });
  const trigger = async (payload: PayloadOf<T>): Promise<{ runId: RunId } | undefined> => {
    const taskId = taskIdFromToken(opts.accessToken);
    if (taskId === undefined) {
      setError(new Error("useTaskTrigger: accessToken is not a trigger-scoped token"));
      return undefined;
    }
    try {
      const res = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}/trigger`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opts.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ payload }),
      });
      if (!res.ok) {
        setError(new Error(`trigger failed: ${res.status}`));
        return undefined;
      }
      const body = (await res.json()) as { runId: RunId; token?: string };
      setStarted({ runId: body.runId, token: body.token });
      setError(undefined);
      return { runId: body.runId };
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
      return undefined;
    }
  };
  return { trigger, run: view.run, error: error ?? view.error };
}

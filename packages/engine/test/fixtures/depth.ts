/**
 * Subrequest depth, as Cloudflare is believed to count it, for an engine class
 * in the test worker. Local workerd counts nothing, so without this a call
 * chain of any length runs here, and a test of the engine's own count proves
 * only that the count agrees with itself.
 *
 * The model:
 * - A call from outside the namespace (the test, standing in for a Worker
 *   request at depth 0) arrives at depth 1, and an alarm at depth 0.
 * - An object's outgoing call is one deeper than the incoming request it is
 *   serving. An object serving several takes the newest one delivered, which
 *   stays current after its handler returns: what workerd's
 *   `IoContext::getCurrentIncomingRequest` answers.
 * - A call deeper than `DEPTH_LIMIT` is refused with the platform's message,
 *   before it reaches the callee. The figure is the one Cloudflare documents
 *   for Workers calling Workers ("A Worker cannot call itself or another
 *   Worker more than 16 times"); none is documented for Durable Objects.
 *
 * The depth rides as one extra trailing argument on every stub call the
 * object makes through its env, and the wrapped methods take it off before
 * the engine sees the call. A call an object makes on itself is not a
 * request, and is told apart by the async context it runs in.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export const DEPTH_LIMIT = 16;

export interface DepthCall {
  method: string;
  /** Durable Object id of the callee. */
  obj: string;
  depth: number;
  /** The engine's own count on the call, where it carries one. */
  chain?: number;
}

/** Every call made between objects of a depth-limited class, and every refusal. */
export const depth = {
  calls: [] as DepthCall[],
  refused: [] as Array<{ method: string; depth: number }>,
  reset(): void {
    this.calls.length = 0;
    this.refused.length = 0;
  },
};

/**
 * A last argument for a call from the test that makes it arrive at `d`
 * rather than 1: a chain whose head sits behind calls the engine does not
 * count, such as a schedule's tick kicked by the alert hub.
 */
export function at(d: number): object {
  return { __depth: d } satisfies Hop;
}

interface ObjectState {
  id: string;
  /** Depth of the newest incoming request delivered to this object. */
  newest: number;
}

interface Hop {
  __depth: number;
}

const als = new AsyncLocalStorage<ObjectState>();
const states = new WeakMap<object, ObjectState>();

function isHop(value: unknown): value is Hop {
  return value !== null && typeof value === "object" && typeof (value as Hop).__depth === "number";
}

/** The engine's count, read from where each counted method carries it. */
function chainOf(method: string, args: unknown[]): number | undefined {
  const at = (i: number) => args[i] as { chain?: number } | undefined;
  switch (method) {
    case "start":
    case "resume":
    case "enqueue":
    case "enqueueMany":
    case "settleBatchMember":
      return at(0)?.chain;
    case "finish":
      return args[2] as number | undefined;
    case "release":
      return args[5] as number | undefined;
    case "requeuePendingVersion":
      return args[1] as number | undefined;
    case "completeWaitpoint":
      return at(2)?.chain;
    default:
      return undefined;
  }
}

function limitStub(stub: object, s: ObjectState): object {
  return new Proxy(stub, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof prop !== "string" || typeof value !== "function") return value;
      if (prop === "then" || prop === "catch" || prop === "finally") return value;
      // Plain HTTP into an object is not an engine call this models.
      if (prop === "fetch" || prop === "connect") return value.bind(target);
      return (...args: unknown[]) => {
        const d = s.newest + 1;
        if (d > DEPTH_LIMIT) {
          depth.refused.push({ method: prop, depth: d });
          return Promise.reject(
            new Error(
              "Subrequest depth limit exceeded. This request recursed through Workers too many times."
            )
          );
        }
        const hop: Hop = { __depth: d };
        return (target as Record<string, (...a: unknown[]) => unknown>)[prop]!(...args, hop);
      };
    },
  });
}

function limitEnv(env: unknown, s: ObjectState): unknown {
  return new Proxy(env as object, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (!value || typeof value !== "object" || typeof (value as { idFromName?: unknown }).idFromName !== "function") {
        return value;
      }
      return new Proxy(value as object, {
        get(nsTarget, nsProp) {
          const f = Reflect.get(nsTarget, nsProp);
          if (typeof f !== "function") return f;
          if (nsProp === "get" || nsProp === "getByName") {
            return (...a: unknown[]) => limitStub((f as (...x: unknown[]) => object).apply(nsTarget, a), s);
          }
          return (f as (...x: unknown[]) => unknown).bind(nsTarget);
        },
      });
    },
  });
}

function limitMethod(name: string, orig: (...a: unknown[]) => unknown) {
  return function (this: object, ...args: unknown[]) {
    const s = states.get(this);
    if (!s || als.getStore() === s) return orig.apply(this, args);
    let d = name === "alarm" ? 0 : 1;
    if (isHop(args[args.length - 1])) d = (args.pop() as Hop).__depth;
    s.newest = d;
    depth.calls.push({ method: name, obj: s.id, depth: d, chain: chainOf(name, args) });
    return als.run(s, () => orig.apply(this, args));
  };
}

/** Wrap an engine class so its objects call each other under the depth limit. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function depthLimited<T extends new (...a: any[]) => object>(Base: T): T {
  const Limited = class extends (Base as new (ctx: DurableObjectState, env: unknown) => object) {
    constructor(ctx: DurableObjectState, env: unknown) {
      const s: ObjectState = { id: ctx.id.toString(), newest: 0 };
      super(ctx, limitEnv(env, s));
      states.set(this, s);
    }
  };
  const seen = new Set<string>();
  for (let proto = Base.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    if (proto.constructor?.name === "DurableObject") break;
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === "constructor" || seen.has(name)) continue;
      seen.add(name);
      const desc = Object.getOwnPropertyDescriptor(proto, name);
      if (!desc || typeof desc.value !== "function") continue;
      Object.defineProperty(Limited.prototype, name, {
        configurable: true,
        writable: true,
        value: limitMethod(name, desc.value as (...a: unknown[]) => unknown),
      });
    }
  }
  return Limited as unknown as T;
}

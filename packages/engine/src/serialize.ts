export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
}

export function serializeError(err: unknown): SerializedError {
  if (err instanceof Error) {
    return { name: err.name, message: err.message, stack: err.stack };
  }
  return { name: "Error", message: String(err) };
}

export function deserializeError(se?: SerializedError): Error {
  const e = new Error(se?.message ?? "unknown error");
  e.name = se?.name ?? "Error";
  if (se?.stack) e.stack = se.stack;
  return e;
}

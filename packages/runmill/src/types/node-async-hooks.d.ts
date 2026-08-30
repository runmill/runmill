// Declare the only Node.js API used under `nodejs_compat` without adding all
// `@types/node` globals to a Workers package.
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, callback: () => R): R;
    getStore(): T | undefined;
  }
}

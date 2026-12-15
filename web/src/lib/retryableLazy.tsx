import { createElement, type ComponentPropsWithoutRef, type ComponentType } from "react";

type LoadState<C extends ComponentType<any>> =
  | { status: "idle" }
  | { status: "pending"; promise: Promise<void> }
  | { status: "resolved"; component: C }
  | { status: "rejected"; error: unknown };

const invalidators = new Set<() => void>();

/** Error boundaries call this before retrying. Successful chunks stay cached;
 * only rejected imports are reset so their next render really fetches again. */
export function resetRejectedLazyChunks(): void {
  for (const invalidate of invalidators) invalidate();
}

/** Lazy-load a component without caching a failed import forever. React.lazy
 * memoizes rejections inside a payload that is awkward to invalidate; keeping
 * the tiny state machine here lets an error boundary retry actually refetch.
 * No hooks are used because a suspending component does not commit hook state
 * until the import resolves. */
export function retryableLazy<C extends ComponentType<any>>(
  loader: () => Promise<{ default: C }>,
): ComponentType<ComponentPropsWithoutRef<C>> {
  type Props = ComponentPropsWithoutRef<C>;
  let state: LoadState<C> = { status: "idle" };

  invalidators.add(() => {
    if (state.status === "rejected") state = { status: "idle" };
  });

  function start(): Promise<void> {
    let promise: Promise<void>;
    promise = loader().then(
      (loaded) => {
        if (state.status !== "pending" || state.promise !== promise) return;
        state = { status: "resolved", component: loaded.default };
      },
      (error) => {
        if (state.status !== "pending" || state.promise !== promise) return;
        state = { status: "rejected", error };
      },
    );
    state = { status: "pending", promise };
    return promise;
  }

  return function RetryableLazy(props: Props) {
    if (state.status === "idle") {
      const promise = start();
      throw promise;
    }
    if (state.status === "pending") throw state.promise;
    if (state.status === "rejected") throw state.error;
    return createElement(state.component, props);
  };
}

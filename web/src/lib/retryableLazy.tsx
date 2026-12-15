import { createElement, type ComponentPropsWithoutRef, type ComponentType } from "react";

type LoadState<C extends ComponentType<any>> =
  | { status: "idle" }
  | { status: "pending"; promise: Promise<void> }
  | { status: "resolved"; component: C }
  | { status: "rejected"; error: unknown };

const invalidators = new Set<() => void>();
let stylesheetRecovery: Promise<void> | null = null;
let stylesheetRecoveryQueued = false;

/** Vite marks a failed CSS preload as seen forever and also leaves the failed
 * link in the document, so simply re-running import() skips the stylesheet.
 * The build manifest tells us every lazy stylesheet; replace those links with
 * fresh ones before the retry continues. */
export function recoverLazyStylesheets(): Promise<void> {
  if (stylesheetRecovery) {
    // A click can arrive while the first recovery pass is still fetching its
    // own replacement over the same broken network. Queue one follow-up pass
    // so the retry always gets a fresh attempt after that pass settles.
    stylesheetRecoveryQueued = true;
    return stylesheetRecovery;
  }
  stylesheetRecovery = (async () => {
    do {
      stylesheetRecoveryQueued = false;
      if (typeof document === "undefined") continue;
      try {
        const response = await fetch("/.vite/manifest.json", { cache: "no-cache" });
        if (!response.ok) continue;
        const manifest: unknown = await response.json();
        if (!manifest || typeof manifest !== "object") continue;
        const files = new Set<string>();
        for (const [key, entry] of Object.entries(manifest as Record<string, unknown>)) {
          // The main stylesheet is already loaded for the app shell; replacing
          // it here would flash every visible panel unstyled. Only repair CSS
          // owned by lazy chunks or their shared async dependencies.
          if (key === "index.html" || !entry || typeof entry !== "object") continue;
          const css = (entry as { css?: unknown }).css;
          if (Array.isArray(css)) for (const file of css) if (typeof file === "string") files.add(file);
        }
        for (const file of files) {
          const href = `/${file}`;
          // Chromium can leave an unusable or still-settling stylesheet object
          // after an aborted preload, and there is no reliable loaded bit to
          // inspect. These lazy chunks only have a handful of small CSS files,
          // so replace every matching link instead of trying to preserve one.
          for (const existing of document.querySelectorAll<HTMLLinkElement>(`link[rel="stylesheet"][href="${href}"]`)) {
            existing.remove();
          }
          const link = document.createElement("link");
          link.rel = "stylesheet";
          link.href = href;
          document.head.appendChild(link);
        }
      } catch {
        // Stylesheet recovery is best effort; the error boundary still allows reload.
      }
    } while (stylesheetRecoveryQueued);
  })().finally(() => {
    stylesheetRecovery = null;
  });
  return stylesheetRecovery;
}

/** Error boundaries call this before retrying. Successful chunks stay cached;
 * only rejected imports are reset so their next render really fetches again. */
export function resetRejectedLazyChunks(): void {
  void recoverLazyStylesheets();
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
        void recoverLazyStylesheets();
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

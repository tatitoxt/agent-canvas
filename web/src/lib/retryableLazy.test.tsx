import { act, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recoverLazyStylesheets, retryableLazy } from "./retryableLazy";
import { ErrorBoundary } from "../components/ErrorBoundary";

let host: HTMLDivElement;
let root: Root;
let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  consoleError.mockRestore();
  vi.unstubAllGlobals();
});

it("resolves the lazy payload and keeps the successful module cached across remounts", async () => {
  let resolveFirst!: (value: { default: React.ComponentType }) => void;
  const first = new Promise<{ default: React.ComponentType }>((resolve) => { resolveFirst = resolve; });
  const loader = vi.fn().mockImplementationOnce(() => first);
  const Lazy = retryableLazy(loader);

  function Harness({ mounted }: { mounted: boolean }) {
    return <Suspense fallback={<div>loading</div>}>{mounted ? <Lazy /> : null}</Suspense>;
  }

  await act(async () => root.render(<Harness mounted />));
  expect(host.textContent).toBe("loading");
  await act(async () => {
    resolveFirst({ default: () => <div>first payload</div> });
    await vi.dynamicImportSettled();
  });
  expect(host.textContent).toBe("first payload");

  await act(async () => root.render(<Harness mounted={false} />));
  await act(async () => root.render(<Harness mounted />));
  expect(host.textContent).toBe("first payload");
  expect(loader).toHaveBeenCalledTimes(1);
});

it("an error-boundary retry refetches a rejected chunk instead of rethrowing its cached rejection", async () => {
  let rejectFirst!: (error: Error) => void;
  const first = new Promise<{ default: React.ComponentType }>((_, reject) => { rejectFirst = reject; });
  const loader = vi.fn()
    .mockImplementationOnce(() => first)
    .mockImplementation(async () => ({ default: () => <div>recovered payload</div> }));
  const Lazy = retryableLazy(loader);

  await act(async () => root.render(
    <ErrorBoundary source="panel:test" variant="panel">
      <Suspense fallback={<div>loading</div>}><Lazy /></Suspense>
    </ErrorBoundary>,
  ));
  expect(host.textContent).toBe("loading");
  await act(async () => {
    rejectFirst(new Error("chunk unavailable"));
    await vi.dynamicImportSettled();
  });
  expect(host.textContent).toContain("chunk unavailable");

  await act(async () => {
    [...host.querySelectorAll("button")].find((button) => button.textContent === "try again")!.click();
    await vi.dynamicImportSettled();
  });
  expect(host.textContent).toContain("recovered payload");
  expect(loader).toHaveBeenCalledTimes(2);
});

it("replaces failed lazy stylesheet links using the Vite manifest", async () => {
  const failed = document.createElement("link");
  failed.rel = "stylesheet";
  failed.href = "/assets/broken-panel.css";
  document.head.appendChild(failed);
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => ({
      "src/components/BotsPanel.tsx": { css: ["assets/broken-panel.css"] },
      "src/components/OtherPanel.tsx": { css: ["assets/other-panel.css"] },
    }),
  })));

  try {
    await recoverLazyStylesheets();
    expect(failed.isConnected).toBe(false);
    const recovered = [...document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')]
      .map((link) => link.getAttribute("href"));
    expect(recovered).toContain("/assets/broken-panel.css");
    expect(recovered).toContain("/assets/other-panel.css");
  } finally {
    for (const href of ["/assets/broken-panel.css", "/assets/other-panel.css"]) {
      document.head.querySelector(`link[href="${href}"]`)?.remove();
    }
  }
});

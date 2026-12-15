import { act, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { retryableLazy } from "./retryableLazy";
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

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ErrorBoundary } from "./ErrorBoundary";
import { clearDiagnosticEventsForTests, diagnosticEvents } from "../lib/diagnostics";

let host: HTMLDivElement;
let root: Root;
let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clearDiagnosticEventsForTests();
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

async function render(node: React.ReactNode) {
  await act(async () => root.render(node));
}

function button(text: string) {
  return [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === text);
}

it("contains a panel crash, records diagnostics, and can retry after recovery", async () => {
  let broken = true;
  function SometimesBroken() {
    if (broken) throw new Error("panel exploded");
    return <div>panel recovered</div>;
  }
  await render(<ErrorBoundary source="panel:settings" variant="panel"><SometimesBroken /></ErrorBoundary>);
  expect(host.textContent).toContain("Panel crashed");
  expect(host.textContent).toContain("panel exploded");
  expect(diagnosticEvents()).toHaveLength(1);
  expect(diagnosticEvents()[0]).toMatchObject({ source: "panel:settings", message: "panel exploded" });

  broken = false;
  await act(async () => button("try again")!.click());
  expect(host.textContent).toContain("panel recovered");
  expect(host.textContent).not.toContain("Panel crashed");
});

it("closes a crashed panel through the owning card instead of blanking the canvas", async () => {
  const close = vi.fn();
  function Broken(): React.ReactNode {
    throw new Error("bad panel");
  }
  await render(<ErrorBoundary source="panel:bots" variant="panel" onClose={close}><Broken /></ErrorBoundary>);
  await act(async () => button("close panel")!.click());
  expect(close).toHaveBeenCalledOnce();
});

it("lets an overlay failure be dismissed without unmounting siblings", async () => {
  function Broken(): React.ReactNode {
    throw new Error("bad overlay");
  }
  await render(
    <>
      <div>canvas survives</div>
      <ErrorBoundary source="overlay" variant="overlay"><Broken /></ErrorBoundary>
    </>,
  );
  expect(host.textContent).toContain("canvas survives");
  expect(host.textContent).toContain("Overlay crashed");
  await act(async () => button("dismiss")!.click());
  expect(host.textContent).toContain("canvas survives");
  expect(host.textContent).not.toContain("Overlay crashed");
});

it("shows a full recovery surface when the app root crashes", async () => {
  function Broken(): React.ReactNode {
    throw new Error("root exploded");
  }
  await render(<ErrorBoundary source="app" variant="app"><Broken /></ErrorBoundary>);
  expect(host.textContent).toContain("Siurana hit an unexpected error");
  expect(button("reload app")).toBeDefined();
});

it("exports diagnostics directly from the root recovery surface", async () => {
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  function Broken(): React.ReactNode {
    throw new Error("root exploded");
  }
  await render(<ErrorBoundary source="app" variant="app"><Broken /></ErrorBoundary>);
  await act(async () => button("copy report")!.click());
  expect(writeText).toHaveBeenCalledOnce();
  const report = JSON.parse(writeText.mock.calls[0][0]);
  expect(report.format).toBe("siurana-diagnostics");
  expect(report.events.some((event: { message: string }) => event.message === "root exploded")).toBe(true);
  expect(host.textContent).toContain("Diagnostics copied.");
});

it("closes a crashed overlay through its owner so reopening remounts it", async () => {
  const close = vi.fn();
  function Broken(): React.ReactNode {
    throw new Error("bad overlay");
  }
  await render(<ErrorBoundary source="overlay" variant="overlay" onClose={close}><Broken /></ErrorBoundary>);
  await act(async () => button("close overlay")!.click());
  expect(close).toHaveBeenCalledOnce();
});

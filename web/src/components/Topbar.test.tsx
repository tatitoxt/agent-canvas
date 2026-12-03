import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBoard } from "../store/board";
import { Topbar } from "./Topbar";

const desktop = vi.hoisted(() => ({ isTauri: vi.fn(), open: vi.fn(), invoke: vi.fn() }));
vi.mock("../daemon/tauriClient", async (importActual) => ({
  ...await importActual<typeof import("../daemon/tauriClient")>(),
  isTauri: desktop.isTauri,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: desktop.open }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: desktop.invoke }));

const initial = useBoard.getInitialState();
const tools = {
  onDigest: vi.fn(),
  onShot: vi.fn(),
  onStudio: vi.fn(),
  onDraw: vi.fn(),
  onRegion: vi.fn(),
  drawOn: false,
  regionOn: false,
};

describe("Topbar Workspaces", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    desktop.isTauri.mockReset().mockReturnValue(false);
    desktop.open.mockReset();
    desktop.invoke.mockReset();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useBoard.setState(initial, true);
    vi.unstubAllGlobals();
  });

  function openWorkspaceMenu() {
    act(() => root.render(<Topbar nav="" onNav={vi.fn()} tools={tools} />));
    act(() => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.title === "Workspaces")!.click());
  }

  function fill(input: HTMLInputElement, value: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  function projectButton() {
    return host.querySelector<HTMLButtonElement>('button[title="Open a Git checkout in its own Canvas window"]');
  }

  it("offers to open a Git project only on desktop", () => {
    openWorkspaceMenu();
    expect(projectButton()).toBeNull();
  });

  it("prevents duplicate Git project launches while choosing and opening the folder", async () => {
    desktop.isTauri.mockReturnValue(true);
    let chooseFolder!: (folder: string) => void;
    let finishOpening!: (outcome: "ready") => void;
    desktop.open.mockImplementation(() => new Promise<string>((resolve) => { chooseFolder = resolve; }));
    desktop.invoke.mockImplementation(() => new Promise<"ready">((resolve) => { finishOpening = resolve; }));
    const notify = vi.fn();
    useBoard.setState({ notify });
    openWorkspaceMenu();

    await act(async () => { projectButton()!.click(); projectButton()!.click(); });
    expect(desktop.open).toHaveBeenCalledExactlyOnceWith({
      directory: true,
      multiple: false,
      title: "Choose the root of a Git checkout",
    });
    expect(projectButton()?.disabled).toBe(true);
    expect(desktop.invoke).not.toHaveBeenCalled();

    await act(async () => { chooseFolder("/projects/Git project "); });
    await act(async () => { projectButton()!.click(); });
    expect(desktop.invoke).toHaveBeenCalledExactlyOnceWith("open_project_workspace", { workspace: "/projects/Git project " });
    expect(notify).not.toHaveBeenCalled();
    expect(projectButton()?.textContent).toBe("Opening Git project…");

    await act(async () => { finishOpening("ready"); });
    expect(notify).toHaveBeenCalledExactlyOnceWith("Git project opened in a new Canvas window.");
    expect(projectButton()?.disabled).toBe(false);
  });

  it("leaves the Add workspace form available after canceling the native picker", async () => {
    desktop.isTauri.mockReturnValue(true);
    desktop.open.mockResolvedValue(null);
    const notify = vi.fn();
    useBoard.setState({ notify });
    openWorkspaceMenu();

    await act(async () => { projectButton()!.click(); });

    expect(desktop.invoke).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(projectButton()?.disabled).toBe(false);
    expect(host.textContent).toContain("Add workspace");
  });

  it("reports a slow startup and preserves the native error on the next attempt", async () => {
    desktop.isTauri.mockReturnValue(true);
    desktop.open.mockResolvedValue("/projects/project");
    desktop.invoke.mockResolvedValueOnce("starting").mockRejectedValueOnce("Choose a Git checkout root.");
    const notify = vi.fn();
    useBoard.setState({ notify });
    openWorkspaceMenu();

    await act(async () => { projectButton()!.click(); });
    await act(async () => { projectButton()!.click(); });

    expect(notify.mock.calls).toEqual([
      ["The Git project is still opening. Check for the new Canvas window."],
      ["Could not open the Git project: Choose a Git checkout root."],
    ]);
    expect(projectButton()?.disabled).toBe(false);
  });

  it("offers a visible submit button and prevents duplicate creates while waiting", async () => {
    let finish!: (created: boolean) => void;
    const createWorkspace = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    useBoard.setState({ createWorkspace });
    openWorkspaceMenu();

    const name = host.querySelector<HTMLInputElement>('input[aria-label="Workspace name"]')!;
    const repo = host.querySelector<HTMLInputElement>('input[aria-label="Repository path"]')!;
    const submit = () => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "Add workspace" || button.textContent === "Adding workspace…")!;

    expect(submit().disabled).toBe(true);
    fill(name, "Agent Canvas");
    fill(repo, "/work/agent-canvas");
    expect(submit().disabled).toBe(false);

    act(() => { submit().click(); submit().click(); });
    expect(createWorkspace).toHaveBeenCalledExactlyOnceWith("Agent Canvas", "/work/agent-canvas");
    expect(submit().disabled).toBe(true);
    expect(submit().textContent).toBe("Adding workspace…");

    await act(async () => { finish(true); });
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Workspace name"]')).toBeNull();
  });

  it("keeps workspace details in the form when creation is rejected", async () => {
    const createWorkspace = vi.fn(async () => false);
    useBoard.setState({ createWorkspace });
    openWorkspaceMenu();
    const name = host.querySelector<HTMLInputElement>('input[aria-label="Workspace name"]')!;
    const repo = host.querySelector<HTMLInputElement>('input[aria-label="Repository path"]')!;
    fill(name, "Agent Canvas");
    fill(repo, "/work/agent-canvas");

    await act(async () => {
      [...host.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "Add workspace")!.click();
    });

    expect(createWorkspace).toHaveBeenCalledExactlyOnceWith("Agent Canvas", "/work/agent-canvas");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Workspace name"]')?.value).toBe("Agent Canvas");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Repository path"]')?.value).toBe("/work/agent-canvas");
    expect(host.textContent).toContain("Add workspace");
  });
});

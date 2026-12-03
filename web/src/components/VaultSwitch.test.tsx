import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hasDirtyVaultPins } from "../board/vaultDraftRegistry";
import { useBoard } from "../store/board";
import { MdNode } from "./MdNode";
import { VaultPanel } from "./VaultPanel";

vi.mock("@xyflow/react", () => ({ NodeResizer: () => null }));

type Message = { cmd: string; dir: string; request_id: string };

class Socket {
  static OPEN = 1;
  static CLOSED = 3;
  readyState = Socket.OPEN;
  sent: Message[] = [];
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;

  constructor() { sockets.push(this); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = Socket.CLOSED; this.onclose?.(); }
  snapshot(canvasId: string) {
    this.onmessage?.({ data: JSON.stringify({ type: "snapshot", canvas_id: canvasId, agents: [], layout: {}, features: ["vault_list_result"] }) });
  }
  listRequest() { return this.sent.filter((message) => message.cmd === "vault_list").at(-1)!; }
  reply(request: Message, entries: string[] | null, error: string | null = null) {
    this.onmessage?.({ data: JSON.stringify({
      type: "vault_list_result", dir: request.dir, request_id: request.request_id, entries, error,
    }) });
  }
}

const initial = useBoard.getInitialState();
const sockets: Socket[] = [];
const canvasId = "vault-switch-canvas";
const selectionKey = `cv-vault-selection:${canvasId}`;
const dirA = "/vault-a";
const dirB = "/vault-b";
const note = { path: "Alpha.md", text: "Alpha text" };
const denied = "could not list vault B";
const write = vi.fn(async () => false);
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("WebSocket", Socket);
  localStorage.setItem(selectionKey, JSON.stringify(dirA));
  useBoard.setState({ canvasId, vaultDir: dirA, vaultFile: note, vaultWrite: write });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => initial.connect("test-token"));
  const socket = sockets.at(-1)!;
  await act(async () => {
    socket.snapshot(canvasId);
    socket.reply(socket.listRequest(), [note.path]);
  });
  await act(async () => root.render(<VaultPanel />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useFakeTimers();
  sockets.at(-1)?.close();
  vi.useRealTimers();
  sockets.length = 0;
  useBoard.setState(initial, true);
  localStorage.removeItem(selectionKey);
  write.mockClear();
  vi.unstubAllGlobals();
});

function click(label: string) {
  [...host.querySelectorAll("button")].find((button) => button.textContent === label)!.click();
}

function type(input: HTMLInputElement | HTMLTextAreaElement, text: string) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function switchToB() {
  act(() => host.querySelector<HTMLButtonElement>('button[title="vault menu — switch vault, more actions"]')!.click());
  act(() => click("Switch vault…"));
  act(() => type(host.querySelector<HTMLInputElement>('input[placeholder="/path/to/vault"]')!, dirB));
  await act(async () => click("open"));
}

function expectVaultA() {
  expect(useBoard.getState()).toMatchObject({ vaultDir: dirA, vaultFile: note, vaultEntries: [note.path] });
  expect(localStorage.getItem(selectionKey)).toBe(JSON.stringify(dirA));
  expect(host.querySelector(".vault-file")?.textContent).toContain("Alpha");
  expect(host.textContent).toContain(note.text);
}

it("keeps the visible vault and reload preference when the requested vault is rejected", async () => {
  const socket = sockets[0];
  await switchToB();
  const request = socket.listRequest();
  expect(request).toMatchObject({ dir: dirB, request_id: expect.any(String) });
  await act(async () => socket.reply(request, null, denied));
  expectVaultA();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(denied);
  await act(async () => click("Retry"));
  const retry = socket.listRequest();
  expect(retry).toMatchObject({ dir: dirB });
  expect(retry.request_id).not.toBe(request.request_id);
  await act(async () => socket.reply(request, ["Stale.md"]));
  expectVaultA();
  await act(async () => socket.reply(retry, ["Beta.md"]));
  expect(useBoard.getState().vaultDir).toBe(dirB);
});

it("commits the requested root and listing together only after the matching confirmation", async () => {
  const socket = sockets[0];
  await switchToB();
  const request = socket.listRequest();
  await act(async () => socket.reply({ ...request, request_id: "stale" }, ["Wrong.md"]));
  expectVaultA();
  await act(async () => socket.reply(request, ["Beta.md"]));
  expect(useBoard.getState()).toMatchObject({ vaultDir: dirB, vaultFile: null, vaultEntries: ["Beta.md"] });
  expect(localStorage.getItem(selectionKey)).toBe(JSON.stringify(dirB));
  expect(host.querySelector(".vault-file")?.textContent).toContain("Beta");
  expect(host.textContent).not.toContain(note.text);
  expect(host.querySelector('input[placeholder="/path/to/vault"]')).toBeNull();
});

it("does not ask to list B when saving the active Source draft is rejected", async () => {
  const socket = sockets[0];
  const active = socket.listRequest();
  act(() => click("Source"));
  const editor = host.querySelector("textarea")!;
  const draft = "unsaved text in A";
  act(() => type(editor, draft));
  await switchToB();
  expect(write).toHaveBeenCalledExactlyOnceWith(note.path, draft, note.text, false, dirA);
  expect(socket.listRequest()).toBe(active);
  expect(useBoard.getState().vaultDir).toBe(dirA);
  expect(editor.value).toBe(draft);
  expect(editor.readOnly).toBe(false);
});

it("vetoes a confirmed vault switch if a pin in A became dirty while waiting for B", async () => {
  const socket = sockets[0];
  const pin = "md-alpha";
  const { activeBoard, canvasId } = useBoard.getState();
  await act(async () => {
    useBoard.setState({
      mdNodes: { [activeBoard]: { [pin]: note.path } },
      mdNodeVaults: { [activeBoard]: { [pin]: dirA } },
      mdContents: { [note.path]: note.text },
    });
    root.render(<>
      <VaultPanel />
      <MdNode id={pin} data={{ kind: "md", id: pin, path: note.path, vaultDir: dirA }} type="md"
        selected={false} dragging={false} draggable={true} selectable={true} deletable={true}
        isConnectable={false} positionAbsoluteX={0} positionAbsoluteY={0} zIndex={0} />
    </>);
  });

  await switchToB();
  const request = socket.listRequest();
  expect(request).toMatchObject({ dir: dirB, request_id: expect.any(String) });
  expect(useBoard.getState().vaultDir).toBe(dirA);
  expect(hasDirtyVaultPins(canvasId, activeBoard)).toBe(false);
  act(() => click("Edit"));
  const pinEditor = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit Alpha.md"]');
  const draft = "pin edited while the listing is pending";
  act(() => type(pinEditor()!, draft));
  expect(hasDirtyVaultPins(canvasId, activeBoard)).toBe(true);

  await act(async () => socket.reply(request, ["Beta.md"]));
  expectVaultA();
  expect(pinEditor()?.value).toBe(draft);
  expect(pinEditor()?.readOnly).toBe(false);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Save or cancel the current drafts");
});

it("reconnects to A after B is rejected", async () => {
  const socket = sockets[0];
  await switchToB();
  await act(async () => socket.reply(socket.listRequest(), null, denied));
  vi.useFakeTimers();
  try {
    await act(async () => {
      socket.close();
      vi.advanceTimersByTime(2_500);
    });
  } finally {
    vi.useRealTimers();
  }
  await act(async () => sockets[1].snapshot(canvasId));
  expect(sockets[1].listRequest()).toMatchObject({ dir: dirA });
  await act(async () => sockets[1].reply(sockets[1].listRequest(), [note.path]));
});

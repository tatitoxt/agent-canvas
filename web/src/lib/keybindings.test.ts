import { beforeEach, describe, expect, it } from "vitest";
import {
  comboFromKeyEvent,
  DEFAULT_SHORTCUT_BINDINGS,
  editableFieldOwnsShortcut,
  findShortcutConflict,
  isReservedShortcutCombo,
  loadShortcutBindings,
  matchesShortcut,
  SHORTCUT_STORAGE_KEY,
  shortcutLabels,
} from "./keybindings";
import { useBoard } from "../store/board";

function keyEvent(key: string, init: KeyboardEventInit = {}) {
  return new KeyboardEvent("keydown", { key, ...init });
}

describe("editable keybindings", () => {
  beforeEach(() => {
    localStorage.clear();
    useBoard.setState({ shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
  });

  it("captures Ctrl or Cmd combinations and normalizes letters", () => {
    expect(comboFromKeyEvent(keyEvent("K", { ctrlKey: true, shiftKey: true }))).toEqual({
      key: "k", mod: true, shift: true, alt: false,
    });
    expect(comboFromKeyEvent(keyEvent("`", { metaKey: true }))).toEqual({
      key: "`", mod: true, shift: false, alt: false,
    });
  });

  it("rejects bare keys and modifier-only presses", () => {
    expect(comboFromKeyEvent(keyEvent("k"))).toBeNull();
    expect(comboFromKeyEvent(keyEvent("Shift", { ctrlKey: true, shiftKey: true }))).toBeNull();
  });

  it("matches modifiers exactly", () => {
    const combo = DEFAULT_SHORTCUT_BINDINGS.commandPalette;
    expect(matchesShortcut(keyEvent("k", { ctrlKey: true }), combo)).toBe(true);
    expect(matchesShortcut(keyEvent("K", { metaKey: true }), combo)).toBe(true);
    expect(matchesShortcut(keyEvent("k", { ctrlKey: true, shiftKey: true }), combo)).toBe(false);
    expect(matchesShortcut(keyEvent("k", { ctrlKey: true, altKey: true }), combo)).toBe(false);
    expect(matchesShortcut(keyEvent("k"), combo)).toBe(false);
  });

  it("reserves modified digits for board switching", () => {
    expect(isReservedShortcutCombo({ key: "1", mod: true, shift: false, alt: false })).toBe(true);
    expect(isReservedShortcutCombo({ key: "1", mod: true, shift: true, alt: false })).toBe(true);
    expect(useBoard.getState().setShortcutBinding("commandPalette", { key: "1", mod: true, shift: false, alt: false })).toBe(false);
  });

  it("detects collisions against other editable shortcuts", () => {
    expect(findShortcutConflict(
      DEFAULT_SHORTCUT_BINDINGS,
      "searchCanvas",
      DEFAULT_SHORTCUT_BINDINGS.commandPalette,
    )).toBe("commandPalette");
    expect(findShortcutConflict(
      DEFAULT_SHORTCUT_BINDINGS,
      "commandPalette",
      DEFAULT_SHORTCUT_BINDINGS.commandPalette,
    )).toBeNull();
  });

  it("lets editable fields keep clipboard and undo key combinations", () => {
    const input = document.createElement("input");
    expect(editableFieldOwnsShortcut(keyEvent("v", { ctrlKey: true }), input)).toBe(true);
    expect(editableFieldOwnsShortcut(keyEvent("x", { ctrlKey: true }), input)).toBe(true);
    expect(editableFieldOwnsShortcut(keyEvent("z", { metaKey: true, shiftKey: true }), input)).toBe(true);
    expect(editableFieldOwnsShortcut(keyEvent("x", { ctrlKey: true, shiftKey: true }), input)).toBe(false);
    expect(editableFieldOwnsShortcut(keyEvent("v", { ctrlKey: true, altKey: true }), input)).toBe(false);
    expect(editableFieldOwnsShortcut(keyEvent("f", { ctrlKey: true }), input)).toBe(false);
    expect(editableFieldOwnsShortcut(keyEvent("v", { ctrlKey: true }), document.createElement("div"))).toBe(false);
  });

  it("loads valid saved overrides and ignores malformed entries", () => {
    localStorage.setItem(SHORTCUT_STORAGE_KEY, JSON.stringify({
      commandPalette: { key: "J", mod: true, shift: true, alt: false },
      searchCanvas: { key: "j", mod: true, shift: true, alt: false },
      popTerminal: { key: "1", mod: true, shift: false, alt: false },
      duplicateAgent: { key: "", mod: true, shift: false, alt: false },
    }));
    const loaded = loadShortcutBindings();
    expect(loaded.commandPalette).toEqual({ key: "j", mod: true, shift: true, alt: false });
    expect(loaded.searchCanvas).toEqual(DEFAULT_SHORTCUT_BINDINGS.searchCanvas);
    expect(loaded.popTerminal).toEqual(DEFAULT_SHORTCUT_BINDINGS.popTerminal);
    expect(loaded.duplicateAgent).toEqual(DEFAULT_SHORTCUT_BINDINGS.duplicateAgent);
  });

  it("loads assignments that reuse a default freed by another action", () => {
    localStorage.setItem(SHORTCUT_STORAGE_KEY, JSON.stringify({
      commandPalette: { key: "f", mod: true, shift: false, alt: false },
      searchCanvas: { key: "f", mod: true, shift: true, alt: false },
    }));
    const loaded = loadShortcutBindings();
    expect(loaded.commandPalette).toEqual({ key: "f", mod: true, shift: false, alt: false });
    expect(loaded.searchCanvas).toEqual({ key: "f", mod: true, shift: true, alt: false });
  });

  it("store updates persist and reject duplicate assignments", () => {
    const custom = { key: "j", mod: true as const, shift: true, alt: false };
    expect(useBoard.getState().setShortcutBinding("commandPalette", custom)).toBe(true);
    expect(useBoard.getState().shortcutBindings.commandPalette).toEqual(custom);
    expect(JSON.parse(localStorage.getItem(SHORTCUT_STORAGE_KEY)!).commandPalette).toEqual(custom);

    expect(useBoard.getState().setShortcutBinding("searchCanvas", custom)).toBe(false);
    expect(useBoard.getState().shortcutBindings.searchCanvas).toEqual(DEFAULT_SHORTCUT_BINDINGS.searchCanvas);
  });

  it("reset restores the default map", () => {
    useBoard.getState().setShortcutBinding("commandPalette", { key: "j", mod: true, shift: true, alt: false });
    useBoard.getState().resetShortcutBindings();
    expect(useBoard.getState().shortcutBindings.commandPalette).toEqual(DEFAULT_SHORTCUT_BINDINGS.commandPalette);
  });

  it("formats portable modifier labels", () => {
    expect(shortcutLabels({ key: "s", mod: true, shift: true, alt: false })).toEqual(["Ctrl", "Shift", "S"]);
  });
});

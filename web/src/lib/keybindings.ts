export type EditableShortcutId =
  | "commandPalette"
  | "searchCanvas"
  | "saveScreenshot"
  | "captureRegion"
  | "togglePencil"
  | "popTerminal"
  | "duplicateAgent"
  | "undoMove"
  | "redoMove";

export type ShortcutCombo = {
  key: string;
  mod: true;
  shift: boolean;
  alt: boolean;
};

export type ShortcutBindings = Record<EditableShortcutId, ShortcutCombo>;

export const SHORTCUT_STORAGE_KEY = "cv-keybindings-v1";

export const EDITABLE_SHORTCUTS: { id: EditableShortcutId; label: string; copy: string }[] = [
  { id: "commandPalette", label: "Open the command palette", copy: "Toggle the command launcher from anywhere on the canvas." },
  { id: "searchCanvas", label: "Search the canvas", copy: "Toggle local search across terminal scrollback and cards." },
  { id: "saveScreenshot", label: "Save a canvas screenshot", copy: "Write a PNG of the current canvas viewport." },
  { id: "captureRegion", label: "Capture a region", copy: "Start the region screenshot selection mode." },
  { id: "togglePencil", label: "Toggle pencil markup", copy: "Draw temporary annotations over the canvas." },
  { id: "popTerminal", label: "Pop terminal out or put it back", copy: "Move the selected agent terminal between drawer and canvas card." },
  { id: "duplicateAgent", label: "Duplicate the selected agent", copy: "Spawn the same CLI in the same workspace, offset from the selection." },
  { id: "undoMove", label: "Undo layout change", copy: "Reverse the latest card move, resize, or gather without overwriting concurrent changes." },
  { id: "redoMove", label: "Redo layout change", copy: "Reapply the latest undone card move, resize, or gather while it is still conflict-free." },
];

export const DEFAULT_SHORTCUT_BINDINGS: ShortcutBindings = {
  commandPalette: { key: "k", mod: true, shift: false, alt: false },
  searchCanvas: { key: "f", mod: true, shift: false, alt: false },
  saveScreenshot: { key: "s", mod: true, shift: true, alt: false },
  captureRegion: { key: "a", mod: true, shift: true, alt: false },
  togglePencil: { key: "p", mod: true, shift: true, alt: false },
  popTerminal: { key: "`", mod: true, shift: false, alt: false },
  duplicateAgent: { key: "d", mod: true, shift: false, alt: false },
  undoMove: { key: "z", mod: true, shift: false, alt: false },
  redoMove: { key: "z", mod: true, shift: true, alt: false },
};

function normalizeKey(key: string): string {
  return key.length === 1 ? key.toLowerCase() : key;
}

function validKey(key: string): boolean {
  return key.length === 1 || /^F(?:[1-9]|1[0-2])$/.test(key) || ["Backspace", "Delete", "Home", "End", "PageUp", "PageDown"].includes(key);
}

function validCombo(value: unknown): value is ShortcutCombo {
  if (!value || typeof value !== "object") return false;
  const combo = value as Partial<ShortcutCombo>;
  return combo.mod === true && typeof combo.key === "string" && validKey(combo.key) && typeof combo.shift === "boolean" && typeof combo.alt === "boolean";
}

export function serializeShortcut(combo: ShortcutCombo): string {
  return `mod${combo.shift ? "+shift" : ""}${combo.alt ? "+alt" : ""}+${normalizeKey(combo.key)}`;
}

export function loadShortcutBindings(): ShortcutBindings {
  try {
    const raw = localStorage.getItem(SHORTCUT_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SHORTCUT_BINDINGS };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ...DEFAULT_SHORTCUT_BINDINGS };
    const overrides = {} as Partial<Record<EditableShortcutId, ShortcutCombo>>;
    for (const { id } of EDITABLE_SHORTCUTS) {
      const value = (parsed as Record<string, unknown>)[id];
      if (validCombo(value)) {
        const combo = { key: normalizeKey(value.key), mod: true as const, shift: value.shift, alt: value.alt };
        if (!isReservedShortcutCombo(combo)) overrides[id] = combo;
      }
    }
    const next = {} as ShortcutBindings;
    for (const { id } of EDITABLE_SHORTCUTS) {
      const desired = overrides[id] ?? DEFAULT_SHORTCUT_BINDINGS[id];
      const desiredSerialized = serializeShortcut(desired);
      const conflict = (Object.entries(next) as [EditableShortcutId, ShortcutCombo][])
        .some(([, combo]) => serializeShortcut(combo) === desiredSerialized);
      next[id] = conflict ? DEFAULT_SHORTCUT_BINDINGS[id] : desired;
    }
    return next;
  } catch {
    return { ...DEFAULT_SHORTCUT_BINDINGS };
  }
}

export function comboFromKeyEvent(event: KeyboardEvent): ShortcutCombo | null {
  if (!(event.metaKey || event.ctrlKey)) return null;
  if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) return null;
  const key = normalizeKey(event.key);
  if (!validKey(key)) return null;
  return { key, mod: true, shift: event.shiftKey, alt: event.altKey };
}

export function matchesShortcut(event: KeyboardEvent, combo: ShortcutCombo): boolean {
  if (!(event.metaKey || event.ctrlKey)) return false;
  return normalizeKey(event.key) === normalizeKey(combo.key) && event.shiftKey === combo.shift && event.altKey === combo.alt;
}

export function editableFieldOwnsShortcut(event: KeyboardEvent, target: HTMLElement | null): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || !target) return false;
  const editable = target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable;
  if (!editable) return false;
  const key = normalizeKey(event.key);
  if (["c", "v", "z", "Backspace"].includes(key)) return true;
  if (["a", "x", "y"].includes(key)) return !event.shiftKey;
  return false;
}

export function isReservedShortcutCombo(combo: ShortcutCombo): boolean {
  return /^[1-9]$/.test(combo.key);
}

export function findShortcutConflict(bindings: ShortcutBindings, id: EditableShortcutId, combo: ShortcutCombo): EditableShortcutId | null {
  const serialized = serializeShortcut(combo);
  for (const candidate of EDITABLE_SHORTCUTS) {
    if (candidate.id !== id && serializeShortcut(bindings[candidate.id]) === serialized) return candidate.id;
  }
  return null;
}

function applePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

function modLabel(): string {
  return applePlatform() ? "⌘" : "Ctrl";
}

export function shortcutLabels(combo: ShortcutCombo): string[] {
  const labels = [modLabel()];
  if (combo.shift) labels.push("Shift");
  if (combo.alt) labels.push(applePlatform() ? "Option" : "Alt");
  labels.push(combo.key.length === 1 && /[a-z]/.test(combo.key) ? combo.key.toUpperCase() : combo.key);
  return labels;
}

import { useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useBoard } from "../store/board";
import {
  comboFromKeyEvent,
  EDITABLE_SHORTCUTS,
  findShortcutConflict,
  isReservedShortcutCombo,
  shortcutLabels,
  type EditableShortcutId,
} from "../lib/keybindings";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function KeybindingSettings() {
  const shortcutBindings = useBoard((s) => s.shortcutBindings);
  const setShortcutBinding = useBoard((s) => s.setShortcutBinding);
  const resetShortcutBindings = useBoard((s) => s.resetShortcutBindings);
  const [editingShortcut, setEditingShortcut] = useState<EditableShortcutId | null>(null);
  const [shortcutFeedback, setShortcutFeedback] = useState<string | null>(null);

  const captureShortcut = (event: ReactKeyboardEvent<HTMLButtonElement>, id: EditableShortcutId) => {
    if (editingShortcut !== id) return;
    if (event.key === "Tab") {
      setEditingShortcut(null);
      setShortcutFeedback(null);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      setEditingShortcut(null);
      setShortcutFeedback(null);
      return;
    }
    const combo = comboFromKeyEvent(event.nativeEvent);
    if (!combo) {
      setShortcutFeedback("Use Ctrl/⌘ plus a key. Esc cancels editing.");
      return;
    }
    const shortcut = EDITABLE_SHORTCUTS.find((item) => item.id === id);
    if (isReservedShortcutCombo(combo)) {
      setShortcutFeedback(`${shortcutLabels(combo).join(" + ")} is reserved for switching boards.`);
      return;
    }
    const conflict = findShortcutConflict(shortcutBindings, id, combo);
    if (conflict) {
      const conflictName = EDITABLE_SHORTCUTS.find((item) => item.id === conflict)?.label ?? "another shortcut";
      setShortcutFeedback(`${shortcutLabels(combo).join(" + ")} is already used by “${conflictName}”.`);
      return;
    }
    if (setShortcutBinding(id, combo)) {
      setEditingShortcut(null);
      setShortcutFeedback(`${shortcut?.label ?? "Shortcut"} is now ${shortcutLabels(combo).join(" + ")}.`);
    } else {
      setShortcutFeedback("That key combination is already assigned.");
    }
  };

  return (
    <SettingsSection title="Editable shortcuts" copy="Click edit, then press the new combination. Ctrl on Windows/Linux and ⌘ on macOS are stored as the same modifier so settings stay portable. Esc cancels recording.">
      {EDITABLE_SHORTCUTS.map((shortcut) => (
        <SettingsRow key={shortcut.id} label={shortcut.label} copy={shortcut.copy}>
          <div className="settings-keybinding-control">
            <span className="settings-shortcut-keys" aria-label={`Current shortcut: ${shortcutLabels(shortcutBindings[shortcut.id]).join(" + ")}`}>
              {shortcutLabels(shortcutBindings[shortcut.id]).map((key, index) => <kbd key={`${key}-${index}`} className="settings-key">{key}</kbd>)}
            </span>
            {editingShortcut === shortcut.id && <span className="settings-recording">press keys…</span>}
            <button
              className="glass settings-small-button"
              aria-label={`${editingShortcut === shortcut.id ? "Cancel editing" : "Edit shortcut"} for ${shortcut.label}`}
              onClick={(event) => {
                event.currentTarget.focus();
                setEditingShortcut(editingShortcut === shortcut.id ? null : shortcut.id);
                setShortcutFeedback(null);
              }}
              onBlur={() => setEditingShortcut((current) => current === shortcut.id ? null : current)}
              onKeyDownCapture={(event) => captureShortcut(event, shortcut.id)}
            >
              {editingShortcut === shortcut.id ? "cancel" : "edit"}
            </button>
          </div>
        </SettingsRow>
      ))}
      <div className="settings-keybinding-footer">
        <button
          className="glass settings-small-button"
          aria-label="Reset keyboard shortcuts"
          onClick={() => {
            resetShortcutBindings();
            setEditingShortcut(null);
            setShortcutFeedback("Editable shortcuts restored to defaults.");
          }}
        >
          restore defaults
        </button>
      </div>
      {shortcutFeedback && <div role="status" className="settings-feedback">{shortcutFeedback}</div>}
    </SettingsSection>
  );
}

import { useEffect, useRef, useState } from "react";
import { basicSetup, EditorView } from "codemirror";
import { indentMore } from "@codemirror/commands";
import { HighlightStyle, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { Prec } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { loadLanguageForPath } from "./codeLanguage";

const canvasHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--cv-accent)" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--cv-working)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--cv-minimap-node-note)" },
  { tag: tags.comment, color: "var(--cv-ink-faint)", fontStyle: "italic" },
  { tag: [tags.typeName, tags.className], color: "var(--cv-minimap-node-panel)" },
  { tag: [tags.propertyName, tags.variableName], color: "var(--cv-ink)" },
  { tag: [tags.operator, tags.punctuation], color: "var(--cv-ink-dim)" },
]);

export default function CodeEditorSurface({
  path,
  language,
  value,
  onChange,
  onSave,
  onCancel,
}: {
  path: string;
  language: string;
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onCancelRef = useRef(onCancel);
  const [cursor, setCursor] = useState({ line: 1, column: 1 });

  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onCancelRef.current = onCancel;

  useEffect(() => {
    let cancelled = false;
    void loadLanguageForPath(path).then((languageSupport) => {
      const parent = host.current;
      if (cancelled || !parent) return;
      const editor = new EditorView({
        doc: value,
        parent,
        extensions: [
          basicSetup,
          syntaxHighlighting(canvasHighlight),
          indentUnit.of("  "),
          ...(languageSupport ? [languageSupport] : []),
          Prec.highest(EditorView.domEventHandlers({
            keydown: (event) => {
              // CodeMirror's Mod-s key binding can treat Ctrl/Cmd+Shift+S as
              // save on Linux. Intercept the shifted variant before keymaps
              // run; plain Ctrl/Cmd+S still reaches the save binding below.
              if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "s") {
                event.preventDefault();
                event.stopPropagation();
                return true;
              }
              return false;
            },
          })),
          Prec.highest(keymap.of([
            { key: "Tab", run: (editor) => {
              if (editor.state.selection.ranges.some((range) => !range.empty)) return indentMore(editor);
              const range = editor.state.selection.main;
              const line = editor.state.doc.lineAt(range.head);
              const column = range.head - line.from;
              const spaces = 2 - (column % 2);
              editor.dispatch({ changes: { from: range.from, to: range.to, insert: " ".repeat(spaces) }, selection: { anchor: range.head + spaces }, userEvent: "input.indent" });
              return true;
            } },
            { key: "Mod-s", run: () => { onSaveRef.current(); return true; } },
            { key: "Escape", run: () => { onCancelRef.current(); return true; } },
          ])),
          EditorView.contentAttributes.of({
            role: "textbox",
            "aria-label": `Edit contents of ${path}`,
            "data-testid": "code-editor-input",
            spellcheck: "false",
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) onChangeRef.current(update.state.doc.toString());
            if (update.docChanged || update.selectionSet) {
              const selection = update.state.selection.main;
              const line = update.state.doc.lineAt(selection.head);
              setCursor({ line: line.number, column: selection.head - line.from + 1 });
            }
          }),
          EditorView.theme({
            "&": { height: "100%", backgroundColor: "transparent", color: "var(--cv-ink)", fontSize: "11px" },
            ".cm-scroller": { overflow: "auto", fontFamily: "var(--cv-font-mono, monospace)", lineHeight: "1.65", padding: "6px 0" },
            ".cm-gutters": { backgroundColor: "color-mix(in srgb, var(--cv-base) 32%, transparent)", color: "var(--cv-ink-faint)", borderRight: "1px solid var(--cv-glass-edge)" },
            ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--cv-accent) 6%, transparent)" },
            ".cm-activeLineGutter": { color: "var(--cv-ink)" },
            ".cm-content": { caretColor: "var(--cv-accent)" },
            ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--cv-accent)" },
          }, { dark: true }),
        ],
      });
      view.current = editor;
      parent.querySelector<HTMLElement>(".cm-content")?.setAttribute("contenteditable", "true");
    });

    return () => {
      cancelled = true;
      view.current?.destroy();
      view.current = null;
    };
    // The editor lifetime follows the file. Draft changes are synchronized
    // through EditorView.updateListener without rebuilding the view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  useEffect(() => {
    const editor = view.current;
    if (!editor || editor.state.doc.toString() === value) return;
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
  }, [value]);

  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <div
        ref={host}
        className="nodrag nowheel cv-code-editor"
        aria-label={`${language} code editor`}
        style={{ flex: 1, minHeight: 0, overflow: "hidden", font: "11px/1.65 var(--cv-font-mono, monospace)" }}
      />
      <div role="status" aria-label={`Line ${cursor.line}, column ${cursor.column}; ${language}`} style={{ height: 22, flex: "0 0 22px", display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 14, padding: "0 10px", borderTop: "1px solid var(--cv-glass-edge)", color: "var(--cv-ink-faint)", font: "10px var(--cv-font-mono, monospace)" }}>
        <span>{language}</span><span>Ln {cursor.line}, Col {cursor.column}</span>
      </div>
    </div>
  );
}

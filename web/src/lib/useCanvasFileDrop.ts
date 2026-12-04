/* OS drag & drop — a file dropped on the canvas becomes a markdown card:
 * .md keeps its text, images embed as data URLs, anything else is a
 * name + size stub. Written into the vault and pinned at the drop point.
 * Extracted from App.tsx; behavior identical. */
import { useCallback } from "react";
import { useReactFlow } from "@xyflow/react";
import { useBoard } from "../store/board";

export function useCanvasFileDrop() {
  const { screenToFlowPosition } = useReactFlow();

  return useCallback(async (e: React.DragEvent) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    const { vaultDir: dir, canvasId, activeBoard } = useBoard.getState();
    if (!dir) {
      useBoard.getState().notify("drop needs a mounted vault — open the Obsidian panel first");
      return;
    }
    const dropDestination = () => {
      const state = useBoard.getState();
      if (state.vaultDir === dir && state.canvasId === canvasId && state.activeBoard === activeBoard) return state;
      state.notify("Drop stopped: the vault, canvas, or board changed.");
      return null;
    };
    const pt = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const fmtSize = (b: number) =>
      b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`;
    const read = (f: File, as: "text" | "data") =>
      new Promise<string>((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(r.result as string);
        r.onerror = () => rej(r.error);
        if (as === "text") r.readAsText(f); else r.readAsDataURL(f);
      });
    const files = Array.from(e.dataTransfer.files);
    const createdPaths = new Set<string>();
    for (const [fi, f] of files.entries()) {
      const safe = f.name.replace(/[\\:*?"<>|\[\]]/g, "-").replace(/\.md$/i, "");
      let body: string;
      try {
        if (f.name.toLowerCase().endsWith(".md") || f.type === "text/markdown") {
          body = await read(f, "text");
        } else if (f.type.startsWith("image/") && f.size <= 3 * 1024 * 1024) {
          body = `# ${f.name}\n\n![${safe}](${await read(f, "data")})\n`;
        } else {
          body = `# ${f.name}\n\nDropped file — ${fmtSize(f.size)}${f.type ? `, ${f.type}` : ""}.\n`;
        }
      } catch {
        body = `# ${f.name}\n\nDropped file — contents could not be read.\n`;
      }
      const destination = dropDestination();
      if (!destination) return;
      let path = `${safe}.md`;
      const existing = new Set([...createdPaths, ...destination.vaultEntries.map((e) => e.toLowerCase())]);
      for (let n = 2; existing.has(path.toLowerCase()); n++) path = `${safe}-${n}.md`;
      const confirmed = await destination.vaultWrite(path, body, undefined, true, dir);
      const current = dropDestination();
      if (!current) return;
      if (confirmed) {
        createdPaths.add(path.toLowerCase());
        current.mdNodeAdd(path, undefined, { x: pt.x + fi * 28, y: pt.y + fi * 28 });
      }
    }
  }, [screenToFlowPosition]);
}

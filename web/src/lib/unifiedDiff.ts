export type DiffLineKind = "add" | "del" | "context";

export type DiffLine = {
  kind: DiffLineKind;
  text: string;
  oldLine?: number;
  newLine?: number;
};

export type DiffHunk = {
  header: string;
  lines: DiffLine[];
};

export type DiffFile = {
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  meta: string[];
};

export type ParsedDiff = {
  files: DiffFile[];
  truncated: boolean;
};

function stripGitPrefix(path: string): string {
  const trimmed = path.trim().replace(/^"|"$/g, "");
  if (trimmed === "/dev/null") return trimmed;
  return trimmed.replace(/^[ab]\//, "");
}

function parseDiffGitPaths(line: string): { oldPath?: string; newPath?: string } {
  const match = line.match(/^diff --git a\/(.+) b\/(.+)$/);
  if (!match) return {};
  return { oldPath: match[1], newPath: match[2] };
}

function hunkStart(header: string): { oldLine?: number; newLine?: number } {
  const match = header.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
  if (!match) return {};
  return { oldLine: Number(match[1]), newLine: Number(match[2]) };
}

/** Parse the unified diff emitted by `git diff` into per-file hunks. This is
 * intentionally a presentation parser, not a full git object model: exact
 * line numbers are preserved when available, while binary/rename metadata is
 * kept as quiet context instead of failing the whole view. */
export function parseUnifiedDiff(text: string): ParsedDiff {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let hunk: DiffHunk | undefined;
  let oldLine: number | undefined;
  let newLine: number | undefined;

  const finishHunk = () => {
    if (file && hunk) file.hunks.push(hunk);
    hunk = undefined;
  };
  const finishFile = () => {
    finishHunk();
    if (file) files.push(file);
    file = undefined;
  };

  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      finishFile();
      const paths = parseDiffGitPaths(line);
      file = {
        path: paths.newPath ?? paths.oldPath ?? "unknown",
        oldPath: paths.oldPath,
        status: "modified",
        additions: 0,
        deletions: 0,
        hunks: [],
        meta: [],
      };
      continue;
    }
    if (!file) continue;

    if (line.startsWith("new file mode")) {
      file.status = "added";
      file.meta.push(line);
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      file.status = "deleted";
      file.meta.push(line);
      continue;
    }
    if (line.startsWith("rename from ")) {
      file.status = "renamed";
      file.oldPath = line.slice("rename from ".length).trim();
      file.meta.push(line);
      continue;
    }
    if (line.startsWith("rename to ")) {
      file.status = "renamed";
      file.path = line.slice("rename to ".length).trim();
      file.meta.push(line);
      continue;
    }
    if (line.startsWith("--- ")) {
      const oldPath = stripGitPrefix(line.slice(4));
      if (oldPath === "/dev/null") file.status = "added";
      else file.oldPath = oldPath;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const newPath = stripGitPrefix(line.slice(4));
      if (newPath === "/dev/null") file.status = "deleted";
      else file.path = newPath;
      continue;
    }
    if (line.startsWith("@@")) {
      finishHunk();
      hunk = { header: line, lines: [] };
      const start = hunkStart(line);
      oldLine = start.oldLine;
      newLine = start.newLine;
      continue;
    }
    if (!hunk) {
      if (line.trim()) file.meta.push(line);
      continue;
    }

    if (line.startsWith("+") && !line.startsWith("+++")) {
      hunk.lines.push({ kind: "add", text: line.slice(1), newLine });
      file.additions += 1;
      if (newLine !== undefined) newLine += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      hunk.lines.push({ kind: "del", text: line.slice(1), oldLine });
      file.deletions += 1;
      if (oldLine !== undefined) oldLine += 1;
    } else if (line.startsWith(" ")) {
      hunk.lines.push({ kind: "context", text: line.slice(1), oldLine, newLine });
      if (oldLine !== undefined) oldLine += 1;
      if (newLine !== undefined) newLine += 1;
    } else if (line.startsWith("\\")) {
      hunk.lines.push({ kind: "context", text: line });
    }
  }
  finishFile();

  return { files, truncated: text.includes("diff truncated") };
}

export function diffSummary(files: DiffFile[]): { files: number; additions: number; deletions: number } {
  return {
    files: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  };
}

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

function unquoteGitPath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"') || path.length < 2) return path;
  const inner = path.slice(1, -1);
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  const pushChar = (char: string) => bytes.push(...encoder.encode(char));
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index];
    if (char !== "\\") {
      pushChar(char);
      continue;
    }
    const escaped = inner[index + 1];
    if (escaped === undefined) {
      pushChar("\\");
      continue;
    }
    if (escaped >= "0" && escaped <= "7") {
      const octal = inner.slice(index + 1, index + 4).match(/^[0-7]{1,3}/)?.[0];
      if (octal) {
        bytes.push(parseInt(octal, 8));
        index += octal.length;
        continue;
      }
    }
    index += 1;
    if (escaped === "n") bytes.push(10);
    else if (escaped === "t") bytes.push(9);
    else if (escaped === "r") bytes.push(13);
    else if (escaped === "b") bytes.push(8);
    else if (escaped === "a") bytes.push(7);
    else if (escaped === "v") bytes.push(11);
    else if (escaped === "f") bytes.push(12);
    else pushChar(escaped);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function stripGitPrefix(path: string): string {
  const trimmed = unquoteGitPath(path.trim());
  if (trimmed === "/dev/null") return trimmed;
  return trimmed.replace(/^[ab]\//, "");
}

function parseDiffGitPaths(line: string): { oldPath?: string; newPath?: string } {
  const match = line.match(/^diff --git ((?:"(?:\\.|[^"\\])*")|(?:a\/.+?)) ((?:"(?:\\.|[^"\\])*")|(?:b\/.+))$/);
  if (!match) return {};
  return { oldPath: stripGitPrefix(match[1]), newPath: stripGitPrefix(match[2]) };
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
    if (file) {
      if (file.path === "unknown" && file.oldPath) file.path = file.oldPath;
      files.push(file);
    }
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
      file.oldPath = unquoteGitPath(line.slice("rename from ".length).trim());
      file.meta.push(line);
      continue;
    }
    if (line.startsWith("rename to ")) {
      file.status = "renamed";
      file.path = unquoteGitPath(line.slice("rename to ".length).trim());
      file.meta.push(line);
      continue;
    }
    if (!hunk && line.startsWith("--- ")) {
      const oldPath = stripGitPrefix(line.slice(4));
      if (oldPath === "/dev/null") file.status = "added";
      else file.oldPath = oldPath;
      continue;
    }
    if (!hunk && line.startsWith("+++ ")) {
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

    if (line.startsWith("+")) {
      hunk.lines.push({ kind: "add", text: line.slice(1), newLine });
      file.additions += 1;
      if (newLine !== undefined) newLine += 1;
    } else if (line.startsWith("-")) {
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

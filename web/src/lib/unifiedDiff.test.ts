import { describe, expect, it } from "vitest";
import { diffSummary, parseUnifiedDiff } from "./unifiedDiff";

const SAMPLE = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,4 +1,5 @@
 const a = 1;
-old line
+new line
+another line
 const b = 2;
diff --git a/new-file.txt b/new-file.txt
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/new-file.txt
@@ -0,0 +1,2 @@
+hello
+world
`;

describe("parseUnifiedDiff", () => {
  it("parses files, hunks, line numbers and counts", () => {
    const parsed = parseUnifiedDiff(SAMPLE);
    expect(parsed.files).toHaveLength(2);
    expect(parsed.files[0]).toMatchObject({ path: "src/app.ts", status: "modified", additions: 2, deletions: 1 });
    expect(parsed.files[0].hunks[0].lines[1]).toMatchObject({ kind: "del", text: "old line", oldLine: 2 });
    expect(parsed.files[0].hunks[0].lines[2]).toMatchObject({ kind: "add", text: "new line", newLine: 2 });
    expect(parsed.files[1]).toMatchObject({ path: "new-file.txt", status: "added", additions: 2, deletions: 0 });
    expect(diffSummary(parsed.files)).toEqual({ files: 2, additions: 4, deletions: 1 });
  });

  it("tracks deleted and renamed files without dropping metadata", () => {
    const parsed = parseUnifiedDiff(`diff --git a/old.txt b/new.txt
similarity index 90%
rename from old.txt
rename to new.txt
diff --git a/deleted.txt b/deleted.txt
deleted file mode 100644
--- a/deleted.txt
+++ /dev/null
@@ -1 +0,0 @@
-gone
`);
    expect(parsed.files[0]).toMatchObject({ path: "new.txt", oldPath: "old.txt", status: "renamed" });
    expect(parsed.files[1]).toMatchObject({ path: "deleted.txt", status: "deleted", deletions: 1 });
  });

  it("keeps source lines that begin with repeated diff markers", () => {
    const parsed = parseUnifiedDiff(`diff --git a/counter.c b/counter.c
index 1111111..2222222 100644
--- a/counter.c
+++ b/counter.c
@@ -1,3 +1,3 @@
 int counter = 0;
+++counter;
---counter;
 done;
`);
    const lines = parsed.files[0].hunks[0].lines;
    expect(lines[1]).toMatchObject({ kind: "add", text: "++counter;", newLine: 2 });
    expect(lines[2]).toMatchObject({ kind: "del", text: "--counter;", oldLine: 2 });
    expect(parsed.files[0]).toMatchObject({ additions: 1, deletions: 1 });
  });

  it("decodes git-quoted UTF-8 paths and keeps deleted file anchors", () => {
    const quoted = '"a/uni\\342\\200\\223x.txt" "b/uni\\342\\200\\223x.txt"';
    const parsed = parseUnifiedDiff(`diff --git ${quoted}
index 1111111..2222222 100644
--- "a/uni\\342\\200\\223x.txt"
+++ "b/uni\\342\\200\\223x.txt"
@@ -1 +1 @@
-before
+after
diff --git "a/uni\\342\\200\\223gone.txt" "b/uni\\342\\200\\223gone.txt"
deleted file mode 100644
--- "a/uni\\342\\200\\223gone.txt"
+++ /dev/null
@@ -1 +0,0 @@
-gone
`);
    expect(parsed.files[0]).toMatchObject({ path: "uni–x.txt", oldPath: "uni–x.txt" });
    expect(parsed.files[1]).toMatchObject({ path: "uni–gone.txt", status: "deleted" });
  });

  it("marks daemon-truncated diffs", () => {
    expect(parseUnifiedDiff("… diff truncated\n").truncated).toBe(true);
  });
});

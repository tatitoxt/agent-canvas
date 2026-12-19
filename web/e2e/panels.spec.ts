import type { Locator } from "@playwright/test";
import { test, expect } from "./fixtures.mjs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execSync } from "node:child_process";
import WebSocket from "ws";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function agentHeaderGaps(terminal: Locator): Promise<number[]> {
  const [title, role, status, cli] = await Promise.all([
    terminal.getByTestId("agent-card-title").boundingBox(),
    terminal.getByTestId("agent-card-role").boundingBox(),
    terminal.getByTestId("agent-card-status").boundingBox(),
    terminal.getByTestId("agent-card-cli").boundingBox(),
  ]);
  if (!title || !role || !status || !cli) throw new Error("agent header geometry missing");
  return [
    role.x - (title.x + title.width),
    status.x - (role.x + role.width),
    cli.x - (status.x + status.width),
  ];
}

function expectConsistentHeaderGaps(gaps: number[]) {
  for (const gap of gaps) {
    expect(gap).toBeGreaterThan(2);
    expect(Math.abs(gap - gaps[0])).toBeLessThan(1.5);
  }
}

function expectHeaderGapsClose(actual: number[], expected: number[]) {
  for (let i = 0; i < expected.length; i++) {
    expect(Math.abs(actual[i] - expected[i])).toBeLessThan(1.5);
  }
}

test("offline demo mounts without a React update loop", async ({ page }) => {
  const { port } = stack();
  const depthErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && message.text().includes("Maximum update depth exceeded")) {
      depthErrors.push(message.text());
    }
  });
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(900);
  expect(depthErrors).toEqual([]);
  const card = page.locator('.react-flow__node[data-id="a1"]');
  await expect(card.getByTestId("agent-card-title")).toHaveText("Terminal 1");
  await expect(card.getByTestId("agent-card-status")).toContainText("running");
  await expect(card.getByTestId("agent-card-cli")).toContainText("Claude Code");
  await expect(card.getByTestId("agent-steering-input")).toHaveCount(0);
  const orchestrator = page.locator('.react-flow__node[data-id="orch"]');
  await expect(orchestrator).toContainText("orchestrator · 3 wired");
  await expect(orchestrator).toContainText("builder-1");
  await expect(orchestrator).toContainText("tests-2");
  await expect(orchestrator).toContainText("docs-4");
  const aider = page.locator('.react-flow__node[data-id="b1"]');
  const aiderMark = aider.getByTestId("agent-card-cli").locator('img[alt="aider"]');
  await expect(aider.getByTestId("agent-card-cli")).toContainText("Aider");
  await expect(aiderMark).toHaveAttribute("src", "/logos/aider.svg");
  await expect.poll(() => aiderMark.evaluate((image) => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0)).toBe(true);
  const identity = await card.getByTestId("agent-card-identity").boundingBox();
  const meta = await card.getByTestId("agent-card-meta").boundingBox();
  const status = await card.getByTestId("agent-card-status").boundingBox();
  // Single-line header: title, role, status and cli share one row — meta must
  // sit on the SAME line as identity, not below it.
  expect(Math.abs(meta!.y - identity!.y)).toBeLessThan(6);
  // Title, role, state, and provider keep the same rhythm between adjacent
  // items; regressions here are what made some cards look twice as spaced as
  // others even when nothing overlapped.
  const referenceGaps = await agentHeaderGaps(card);
  expectConsistentHeaderGaps(referenceGaps);
  for (const [id, role, state, provider] of [
    ["a1", "builder", "running", "Claude Code"],
    ["a2", "tests", "waiting", "Codex"],
    ["a3", "docs", "done", "Gemini CLI"],
  ]) {
    const terminal = page.locator(`.react-flow__node[data-id="${id}"]`);
    await expect(terminal.getByTestId("agent-card-role")).toHaveText(role);
    await expect(terminal.getByTestId("agent-card-status")).toContainText(state);
    await expect(terminal.getByTestId("agent-card-cli")).toContainText(provider);
    const terminalIdentity = await terminal.getByTestId("agent-card-identity").boundingBox();
    const terminalStatus = await terminal.getByTestId("agent-card-status").boundingBox();
    expect(Math.abs(terminalStatus!.y - terminalIdentity!.y)).toBeLessThan(6);
    const terminalGaps = await agentHeaderGaps(terminal);
    expectConsistentHeaderGaps(terminalGaps);
    expectHeaderGapsClose(terminalGaps, referenceGaps);
  }
  // At the minimum card width, role and state stay visible while the provider
  // collapses to its labelled icon; the compact strip keeps the same rhythm.
  const narrow = page.locator('.react-flow__node[data-id="a3"]');
  await expect(narrow.getByTestId("agent-card-role")).toHaveText("docs");
  await expect(narrow.getByTestId("agent-card-status")).toContainText("done");
  await expect(narrow.getByTestId("agent-card-cli")).toContainText("Gemini CLI");
  await narrow.evaluate((node) => {
    (node as HTMLElement).style.width = "340px";
  });
  await expect(narrow.getByTestId("agent-card-role")).toHaveText("docs");
  await expect(narrow.getByTestId("agent-card-cli")).toHaveAttribute("aria-label", "Gemini CLI");
  await expect(narrow.getByTestId("agent-card-cli")).toHaveText("");
  const narrowIdentity = await narrow.getByTestId("agent-card-identity").boundingBox();
  const narrowStatus = await narrow.getByTestId("agent-card-status").boundingBox();
  expect(Math.abs(narrowStatus!.y - narrowIdentity!.y)).toBeLessThan(6);
  const narrowGaps = await agentHeaderGaps(narrow);
  expectConsistentHeaderGaps(narrowGaps);
  expectHeaderGapsClose(narrowGaps, referenceGaps);
  const cards = await page.locator(".react-flow__node-agent").evaluateAll((nodes) =>
    nodes.map((node) => {
      const r = node.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    }),
  );
  for (let i = 0; i < cards.length; i++) {
    for (let j = i + 1; j < cards.length; j++) {
      const overlapX = Math.min(cards[i].right, cards[j].right) - Math.max(cards[i].left, cards[j].left);
      const overlapY = Math.min(cards[i].bottom, cards[j].bottom) - Math.max(cards[i].top, cards[j].top);
      expect(overlapX > 1 && overlapY > 1, `demo cards ${i + 1} and ${j + 1} should not overlap: ${JSON.stringify({ a: cards[i], b: cards[j] })}`).toBe(false);
    }
  }
  const soloFrame = await page.locator('.react-flow__node[data-id="ws-2"]').boundingBox();
  const soloCard = await page.locator('.react-flow__node[data-id="b1"]').boundingBox();
  expect(soloFrame).not.toBeNull();
  expect(soloCard).not.toBeNull();
  expect(soloCard!.x).toBeGreaterThanOrEqual(soloFrame!.x);
  expect(soloCard!.y).toBeGreaterThanOrEqual(soloFrame!.y);
  expect(soloCard!.x + soloCard!.width).toBeLessThanOrEqual(soloFrame!.x + soloFrame!.width + 1);
  expect(soloCard!.y + soloCard!.height).toBeLessThanOrEqual(soloFrame!.y + soloFrame!.height + 1);
});

test("topbar keeps connection status compact and accessible in demo mode", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  const status = page.getByTestId("daemon-status");
  await expect(status).toHaveAttribute("role", "status");
  await expect(status).toHaveAttribute("aria-label", "Canvas demo mode; daemon offline");
  await expect(status).toHaveAttribute("title", "demo mode · start canvasd to connect");
  await expect(page.locator(".cv-topbar-fuse")).not.toContainText("offline");
});

test("topbar collapses before clipping and keeps every control inside narrow viewports", async ({ page }) => {
  await boot(page);
  for (const width of [1000, 992, 900, 592]) {
    await page.setViewportSize({ width, height: 760 });
    await expect.poll(async () => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    const geometry = await page.evaluate(() => {
      const settings = document.querySelector("button[title='Settings']")?.getBoundingClientRect();
      const topbar = document.querySelector(".cv-topbar-fuse")?.getBoundingClientRect();
      return {
        settingsRight: settings?.right,
        topbarRight: topbar?.right,
        labelsVisible: [...document.querySelectorAll(".cv-topbar-label")].some((el) => getComputedStyle(el).display !== "none"),
        chevronsVisible: [...document.querySelectorAll(".cv-topbar-chevron")].some((el) => getComputedStyle(el).display !== "none"),
      };
    });
    expect(geometry.settingsRight).toBeLessThanOrEqual(width);
    expect(geometry.topbarRight).toBeLessThanOrEqual(width);
    expect(geometry.labelsVisible).toBe(width >= 992);
    expect(geometry.chevronsVisible).toBe(false);
    if (width === 992) {
      // Stress the count chips wider than a normal empty board; even then the
      // fused bar must collapse internally instead of letting Settings escape.
      const stressedRight = await page.evaluate(() => {
        for (const el of document.querySelectorAll(".cv-topbar-right .cv-chrome-count")) el.textContent = "88";
        return document.querySelector("button[title='Settings']")?.getBoundingClientRect().right;
      });
      expect(stressedRight).toBeLessThanOrEqual(width);
    }
  }
});

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault, repo } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  return { port, token, vault, repo };
}

async function moveNodes(port: number, token: string, moves: Array<readonly [string, number, number]>) {
  await new Promise<void>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    const timer = setTimeout(() => { try { ws.close(); } catch { /* closed */ } resolve(); }, 5_000);
    ws.addEventListener("open", () => {
      for (const [id, x, y] of moves) ws.send(JSON.stringify({ cmd: "move_node", agent_id: id, x, y }));
      setTimeout(() => { clearTimeout(timer); try { ws.close(); } catch { /* closed */ } resolve(); }, 500);
    });
    ws.addEventListener("error", () => { clearTimeout(timer); resolve(); });
  });
}

async function addObsidianPanel(page: import("@playwright/test").Page) {
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Obsidian to canvas" }).click();
}

/** Spawning or focusing a card runs an animated fitView (~300ms), and a drop
 * triggers a store→React Flow position sync. Any bounding box measured while
 * those are in flight is stale the moment it is read — a pointerdown aimed at
 * it lands on empty pane and the drag never starts. Wait for the rendered
 * box to stop moving across consecutive samples before grabbing it. */
async function settleNodeBox(locator: ReturnType<import("@playwright/test").Page["locator"]>) {
  let stableSamples = 0;
  let previousRect = "";
  await expect.poll(async () => {
    const rect = await locator.boundingBox();
    const current = rect ? `${rect.x.toFixed(1)}:${rect.y.toFixed(1)}:${rect.width.toFixed(1)}:${rect.height.toFixed(1)}` : "";
    stableSamples = current && current === previousRect ? stableSamples + 1 : 0;
    previousRect = current;
    return stableSamples;
  }, { intervals: [100, 100, 100, 100, 100, 100], timeout: 6_000 }).toBeGreaterThanOrEqual(4);
  return locator.boundingBox();
}

test("bottom dock shortcuts keep fixed targets, open Files separately, and expose GitHub PRs", async ({ page }) => {
  await boot(page);
  const filesButton = page.getByTestId("dock-files");
  const boundsBefore = await filesButton.boundingBox();
  expect(boundsBefore).not.toBeNull();
  await filesButton.hover();
  await expect(filesButton).toHaveAttribute("title", "Files — browse files in the current workspace");
  await expect(filesButton.locator(".cv-bottom-dock-label")).toBeHidden();
  const boundsHover = await filesButton.boundingBox();
  expect(boundsHover!.width).toBe(boundsBefore!.width);
  expect(boundsHover!.height).toBe(boundsBefore!.height);
  await filesButton.click();
  await expect(page.locator('.react-flow__node-panel > .glass-panel[data-panel="files"]')).toBeVisible();
  await expect(page.locator('.react-flow__node-panel [data-panel="vault"]')).toHaveCount(0);

  const codeButton = page.getByTestId("dock-code-editor");
  const codeBounds = await codeButton.boundingBox();
  await codeButton.hover();
  const codeHoverBounds = await codeButton.boundingBox();
  expect(codeHoverBounds!.width).toBe(codeBounds!.width);
  await page.getByTestId("dock-pull-requests").click();
  await expect(page.locator('.react-flow__node-panel [data-panel="prs"]').first()).toBeVisible();
});

for (const width of [792, 1280]) test(`opening the Command Center refits Files clear of it and the minimap at ${width}`, async ({ page }) => {
  await boot(page);
  await page.setViewportSize({ width, height: 800 });
  await page.getByTestId("dock-files").click();
  const files = page.locator('.react-flow__node[data-id="panel-files"]');
  await expect(files).toBeVisible();
  await page.getByRole("button", { name: "Toggle Command Center dock" }).click();
  await expect(page.getByTestId("command-dock")).toBeVisible();
  await expect.poll(async () => page.evaluate(() => {
    const panel = document.querySelector('.react-flow__node[data-id="panel-files"]')?.getBoundingClientRect();
    const dock = document.querySelector('[data-testid="command-dock"]')?.getBoundingClientRect();
    const minimap = document.querySelector('.react-flow__minimap')?.getBoundingClientRect();
    if (!panel || !dock || !minimap) return "missing";
    const overlap = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    if (overlap(panel, dock)) return "dock";
    if (overlap(panel, minimap)) return "minimap";
    return "clear";
  }), { timeout: 4_000 }).toBe("clear");
});

test("opening the docked Command Center refits a right-edge panel into the narrower canvas", async ({ page }) => {
  await boot(page);
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.locator(".cv-topbar-fuse").getByRole("button", { name: "Inbox", exact: true }).click();
  const inbox = page.locator('.react-flow__node[data-id="panel-inbox"]');
  await expect(inbox).toBeVisible();
  await page.getByRole("button", { name: "Toggle Command Center dock" }).click();
  await expect(page.getByTestId("command-dock")).toBeVisible();
  await expect.poll(async () => page.evaluate(() => {
    const panel = document.querySelector('.react-flow__node[data-id="panel-inbox"]')?.getBoundingClientRect();
    const dock = document.querySelector('[data-testid="command-dock"]')?.getBoundingClientRect();
    if (!panel || !dock) return "missing";
    return panel.right <= dock.left + 1 ? "clear" : "overlap";
  }), { timeout: 4_000 }).toBe("clear");
});

test("closing the compact Command Center does not stale the next resize fitting", async ({ page }) => {
  await boot(page);
  await page.setViewportSize({ width: 860, height: 800 });
  await page.locator(".cv-topbar-fuse").getByRole("button", { name: "Inbox", exact: true }).click();
  const inbox = page.locator('.react-flow__node[data-id="panel-inbox"]');
  await expect(inbox).toBeVisible();
  const toggle = page.getByRole("button", { name: "Toggle Command Center dock" });
  await toggle.click();
  await expect(page.getByTestId("command-dock")).toBeVisible();
  await toggle.click();
  await expect(page.getByTestId("command-dock")).toBeHidden();
  await page.setViewportSize({ width: 760, height: 800 });
  await expect.poll(async () => (await inbox.boundingBox())?.right ?? 0, { timeout: 4_000 }).toBeLessThanOrEqual(761);
});

test("Files and Code editor keep independent workspace listings and Files recovers after deletion", async ({ page }) => {
  const { port, token, vault } = stack();
  const makeRepo = (prefix: string, fileName: string, text: string) => {
    const dir = mkdtempSync(resolve(tmpdir(), prefix));
    writeFileSync(resolve(dir, fileName), text);
    execSync("git init -q && git config user.email e2e@test && git config user.name e2e && git add -A && git commit -qm init", { cwd: dir });
    return dir;
  };
  const repoA = makeRepo("canvas-files-a-", "only-a.txt", "alpha workspace");
  const repoB = makeRepo("canvas-files-b-", "only-b.txt", "beta workspace");
  writeFileSync(resolve(repoA, "second-a.ts"), "export const value = 42;\n");
  execSync("git add -A && git commit -qm add-second-file", { cwd: repoA });
  writeFileSync(resolve(repoA, "shared.ts"), "alpha shared file\n");
  writeFileSync(resolve(repoB, "shared.ts"), "beta shared file\n");
  const oversizedBase = `${"x".repeat(250)}\n`.repeat(1041);
  writeFileSync(resolve(repoA, "oversized.txt"), oversizedBase);
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

  // Failed CI attempts can leave shared-daemon workspaces behind before the
  // normal end-of-test cleanup runs. Clear named fixtures first so retries
  // never reopen a previous attempt's repository after page.reload().
  const clearFileWorkspaceFixtures = async () => {
    for (const name of ["Files Beta", "Files Alpha"]) {
      const matches = page.locator(".react-flow__node-workspace").filter({ hasText: name });
      while (await matches.count()) {
        const workspace = matches.first();
        await workspace.evaluate((node) => node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300, button: 2 })));
        await page.getByRole("button", { name: "delete workspace" }).click();
        await page.getByRole("button", { name: "confirm delete?" }).click();
        await expect(workspace).toHaveCount(0);
      }
    }
  };
  await clearFileWorkspaceFixtures();

  const workspacePanelButton = page.locator("button[title='Workspaces']");
  const addWorkspace = async (name: string, repo: string) => {
    await workspacePanelButton.click();
    await page.getByPlaceholder("+ workspace name").fill(name);
    const repoInput = page.getByPlaceholder("repo path (~/repos/my-app)");
    await repoInput.fill(repo);
    await repoInput.press("Enter");
    await expect(page.locator(".react-flow__node-workspace").filter({ hasText: name }).first()).toBeVisible({ timeout: 8_000 });
  };
  await addWorkspace("Files Alpha", repoA);
  await addWorkspace("Files Beta", repoB);

  await page.getByTestId("dock-files").click();
  const files = page.locator('.react-flow__node-panel [data-panel="files"]').first();
  await expect(files).toBeVisible();
  await files.getByLabel("Workspace files location").selectOption(repoB);
  await expect(files.getByRole("button", { name: "only-b.txt" })).toBeVisible({ timeout: 8_000 });
  await expect(files.getByRole("button", { name: "only-a.txt" })).toHaveCount(0);

  await page.getByTestId("dock-code-editor").click();
  const explorer = page.locator('.react-flow__node-panel [data-panel="explorer"]').first();
  await expect(explorer).toBeVisible();
  const betaDraftKey = `cv-code-draft:${JSON.stringify([repoB, "shared.ts"])}`;
  await page.evaluate(({ key, value }) => sessionStorage.setItem(key, value), {
    key: betaDraftKey,
    value: JSON.stringify({ version: 1, draft: "beta draft to preserve\n", baseText: "beta shared file\n" }),
  });
  await explorer.locator("select").selectOption(repoB);
  await expect(explorer.getByRole("button", { name: "shared.ts" })).toBeVisible();
  await explorer.getByRole("button", { name: "shared.ts" }).click();
  await expect(explorer.getByLabel("Contents of shared.ts")).toContainText("beta shared file");
  await explorer.locator("select").selectOption(repoA);
  await expect(explorer.getByRole("button", { name: "only-a.txt" })).toBeVisible({ timeout: 8_000 });
  await expect(explorer.getByRole("button", { name: "second-a.ts" })).toBeVisible();
  await explorer.getByRole("button", { name: "only-a.txt" }).click();
  await expect(explorer.getByRole("tab", { name: "only-a.txt" })).toHaveAttribute("aria-selected", "true");
  await explorer.getByRole("button", { name: "second-a.ts" }).click();
  await expect(explorer.getByRole("tab", { name: "only-a.txt" })).toBeVisible();
  await expect(explorer.getByRole("tab", { name: "second-a.ts" })).toHaveAttribute("aria-selected", "true");
  await explorer.getByRole("button", { name: "shared.ts" }).click();
  await expect(explorer.getByLabel("Contents of shared.ts")).toContainText("alpha shared file");
  await explorer.getByRole("button", { name: "Edit shared.ts" }).click();
  await explorer.locator("select").selectOption(repoB);
  await expect(explorer.locator("select")).toHaveValue(repoB);
  await expect.poll(() => page.evaluate((key) => sessionStorage.getItem(key), betaDraftKey)).toContain("beta draft to preserve");
  await explorer.locator("select").selectOption(repoA);
  await expect(explorer.locator("select")).toHaveValue(repoA);
  await explorer.getByRole("button", { name: "only-a.txt" }).click();
  await expect(explorer.getByRole("tab", { name: "only-a.txt" })).toBeVisible();
  await expect(explorer.getByRole("button", { name: "second-a.ts" })).toBeVisible();
  await explorer.getByRole("button", { name: "second-a.ts" }).click();
  await explorer.getByRole("tab", { name: "only-a.txt" }).click();
  await expect(explorer.getByLabel("Contents of only-a.txt")).toContainText("alpha workspace");
  await explorer.getByRole("tab", { name: "second-a.ts" }).click();
  await expect(explorer.getByLabel("Contents of second-a.ts")).toContainText("export const value = 42;");
  await explorer.getByRole("button", { name: "Edit second-a.ts" }).click();
  const secondEditor = explorer.getByRole("textbox", { name: "Edit contents of second-a.ts" });
  await secondEditor.fill("export const unsaved = true;\n");
  await expect(explorer.getByRole("tab", { name: /second-a\.ts.*Unsaved changes/ })).toBeVisible();
  await explorer.getByRole("tab", { name: "only-a.txt" }).click();
  const draftDialog = explorer.getByRole("alertdialog", { name: "Switch files with unsaved changes?" });
  await expect(draftDialog).toBeVisible();
  await draftDialog.getByRole("button", { name: "Keep editing" }).click();
  await expect(explorer.getByRole("tab", { name: "second-a.ts" })).toHaveAttribute("aria-selected", "true");
  await expect(explorer.getByRole("status", { name: /Line \d+, column \d+; TypeScript/ })).toBeVisible();
  await explorer.getByRole("tab", { name: "only-a.txt" }).click();
  await expect(draftDialog).toBeVisible();
  await draftDialog.getByRole("button", { name: "Discard" }).click();
  await expect(explorer.getByRole("tab", { name: "only-a.txt" })).toHaveAttribute("aria-selected", "true");
  await explorer.getByRole("tab", { name: "second-a.ts" }).click();
  await explorer.getByRole("button", { name: "Edit second-a.ts" }).click();
  await explorer.getByRole("textbox", { name: "Edit contents of second-a.ts" }).fill("export const recovered = true;\n");
  await expect(explorer.getByRole("tab", { name: /second-a\.ts.*Unsaved changes/ })).toBeVisible();
  const draftStorageKey = `cv-code-draft:${JSON.stringify([repoA, "second-a.ts"])}`;
  await expect.poll(() => page.evaluate((key) => sessionStorage.getItem(key), draftStorageKey)).toContain("export const recovered = true;");
  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  const recoveredExplorer = page.locator('.react-flow__node-panel [data-panel="explorer"]').first();
  // Workspace rows can outlive a failed prior attempt in the shared daemon;
  // explicitly reopen this attempt's repository before looking for its draft.
  await recoveredExplorer.locator("select").selectOption(repoA);
  await expect(recoveredExplorer.locator("select")).toHaveValue(repoA);
  await expect(recoveredExplorer.getByRole("button", { name: "second-a.ts" })).toBeVisible({ timeout: 8_000 });
  await recoveredExplorer.getByRole("button", { name: "second-a.ts" }).click();
  await recoveredExplorer.getByRole("button", { name: "Edit second-a.ts" }).click();
  await expect(recoveredExplorer.getByRole("textbox", { name: "Edit contents of second-a.ts" })).toContainText("export const recovered = true;");
  await expect(recoveredExplorer.getByText("RECOVERED", { exact: true })).toBeVisible();
  writeFileSync(resolve(repoA, "second-a.ts"), "export const changedOnDisk = true;\nexport const external = 1;\n");
  await recoveredExplorer.getByRole("button", { name: "Save" }).click();
  await expect(recoveredExplorer.getByText("CONFLICT", { exact: true })).toBeVisible();
  await recoveredExplorer.getByRole("button", { name: "Reload" }).click();
  await expect(recoveredExplorer.getByText("Disk version reloaded. Review it beside your draft and merge or explicitly overwrite.")).toBeVisible();
  const recoveredEditor = recoveredExplorer.getByRole("textbox", { name: "Edit contents of second-a.ts" });
  await expect(recoveredEditor).toContainText("export const recovered = true;");
  await recoveredExplorer.getByText("Current disk version", { exact: true }).click();
  await expect(recoveredExplorer.getByLabel("Disk version after reload")).toContainText("export const external = 1;");
  await expect(recoveredExplorer.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await recoveredEditor.fill("export const recovered = true;\nexport const external = 1;\n");
  await recoveredExplorer.getByRole("button", { name: "Mark draft merged" }).click();
  await recoveredExplorer.getByRole("button", { name: "Save merged draft" }).click();
  await expect(recoveredExplorer.getByLabel("Contents of second-a.ts")).toContainText("export const recovered = true;");
  await expect(recoveredExplorer.getByLabel("Contents of second-a.ts")).toContainText("export const external = 1;");
  await expect(recoveredExplorer.getByRole("button", { name: "Edit second-a.ts" })).toBeVisible();
  await recoveredExplorer.getByRole("button", { name: "only-a.txt" }).click();
  await expect(recoveredExplorer.getByRole("tab", { name: "only-a.txt" })).toBeVisible();
  const explorerAfterRecovery = recoveredExplorer;
  await explorerAfterRecovery.getByRole("tab", { name: "second-a.ts" }).click();
  await explorerAfterRecovery.getByRole("button", { name: "Edit second-a.ts" }).click();
  const secondEditorAgain = explorerAfterRecovery.getByRole("textbox", { name: "Edit contents of second-a.ts" });
  await secondEditorAgain.fill("export const unsaved = true;\n");
  await explorerAfterRecovery.getByRole("button", { name: "Close second-a.ts" }).click();
  const closeDialog = explorerAfterRecovery.getByRole("alertdialog", { name: "Close with unsaved changes?" });
  await expect(closeDialog).toBeVisible();
  await expect(explorerAfterRecovery.getByRole("tab", { name: "second-a.ts" })).toBeVisible();
  await closeDialog.getByRole("button", { name: "Save and continue" }).click();
  await expect(explorerAfterRecovery.getByRole("tab", { name: "second-a.ts" })).toHaveCount(0);
  await explorerAfterRecovery.getByRole("tab", { name: "only-a.txt" }).click();
  await explorerAfterRecovery.getByRole("button", { name: "second-a.ts" }).click();
  await expect(explorerAfterRecovery.getByRole("tab", { name: "second-a.ts" })).toBeVisible();
  await explorerAfterRecovery.getByRole("tab", { name: "second-a.ts" }).click();
  await expect(explorerAfterRecovery.getByLabel("Contents of second-a.ts")).toContainText("export const unsaved = true;");
  await explorerAfterRecovery.getByRole("button", { name: "Close only-a.txt" }).click();
  await expect(explorerAfterRecovery.getByRole("tab", { name: "only-a.txt" })).toHaveCount(0);
  await expect(explorerAfterRecovery.getByRole("tab", { name: "second-a.ts" })).toHaveAttribute("aria-selected", "true");
  await explorerAfterRecovery.getByRole("button", { name: "oversized.txt" }).click();
  await expect(explorerAfterRecovery.getByLabel("Contents of oversized.txt")).toContainText("xxxxxxxx");
  await explorerAfterRecovery.getByRole("button", { name: "Edit oversized.txt" }).click();
  const oversizedEditor = explorerAfterRecovery.getByRole("textbox", { name: "Edit contents of oversized.txt" });
  await oversizedEditor.fill(`${oversizedBase}${"y".repeat(3_000)}`);
  await explorerAfterRecovery.getByRole("button", { name: "Save" }).click();
  await expect(explorerAfterRecovery.getByText("ERROR", { exact: true })).toBeVisible();
  await explorerAfterRecovery.getByRole("button", { name: "Reload" }).click();
  await expect(explorerAfterRecovery.getByText("File reloaded. Your draft is still here; review it before saving.")).toBeVisible();
  await oversizedEditor.fill("shortened draft is ready to save\n");
  await expect(explorerAfterRecovery.getByRole("button", { name: "Save" })).toBeEnabled();
  await explorerAfterRecovery.getByRole("button", { name: "Save" }).click();
  await expect(explorerAfterRecovery.getByLabel("Contents of oversized.txt")).toContainText("shortened draft is ready to save");
  await files.getByLabel("Workspace files location").selectOption(repoB);
  await expect(files.getByRole("button", { name: "only-b.txt" })).toBeVisible();

  await page.getByTestId("dock-terminal").click();
  const terminalCard = page.locator(".agent-card").last();
  await expect(terminalCard).toBeVisible({ timeout: 15_000 });
  await terminalCard.locator("[data-testid='agent-card-header']").click();
  await terminalCard.getByRole("button", { name: "Open terminal" }).click();
  const terminalDrawer = page.locator(".terminal-drawer").first();
  await expect(terminalDrawer).toBeVisible();
  await terminalDrawer.getByTitle("files — open this agent's worktree in the repo explorer").click();
  await expect(files.getByLabel("Workspace files location")).toHaveValue(repoB);
  await expect(files.getByRole("button", { name: "only-b.txt" })).toBeVisible();
  // After manually switching the editor to Beta, clicking the same Files
  // action again must be treated as a fresh request and return to that terminal's worktree.
  await expect(explorer.locator("select")).not.toHaveValue(repoB);
  const worktreePath = await explorer.locator("select").inputValue();
  await explorer.locator("select").selectOption(repoB);
  await expect(explorer.locator("select")).toHaveValue(repoB);
  await terminalDrawer.getByTitle("files — open this agent's worktree in the repo explorer").click();
  await expect(explorer.locator("select")).toHaveValue(worktreePath);

  await explorer.locator("select").selectOption(repoA);
  await expect(explorer.locator("select")).toHaveValue(repoA);
  await expect(explorer.getByRole("button", { name: "only-a.txt" })).toBeVisible();

  const betaWorkspace = page.locator(".react-flow__node-workspace").filter({ hasText: "Files Beta" }).first();
  // Panels are draggable canvas windows and may overlap the workspace card;
  // dispatch the card's native contextmenu event directly so this test is
  // about workspace deletion and Files reconciliation, not canvas stacking.
  await betaWorkspace.evaluate((node) => node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300, button: 2 })));
  await page.getByRole("button", { name: "delete workspace" }).click();
  await page.getByRole("button", { name: "confirm delete?" }).click();
  await expect.poll(() => files.getByLabel("Workspace files location").inputValue()).toBe(repoA);
  await expect(files.getByRole("button", { name: "only-a.txt" })).toBeVisible({ timeout: 8_000 });
  await expect(files.getByRole("button", { name: "only-b.txt" })).toHaveCount(0);

  // Workspace rows persist in the shared E2E daemon. Remove the remaining
  // fixture workspace too, so later tests inherit a clean canvas.
  const alphaWorkspace = page.locator(".react-flow__node-workspace").filter({ hasText: "Files Alpha" }).first();
  await alphaWorkspace.evaluate((node) => node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300, button: 2 })));
  await page.getByRole("button", { name: "delete workspace" }).click();
  await page.getByRole("button", { name: "confirm delete?" }).click();
  await expect(alphaWorkspace).toHaveCount(0);
  rmSync(repoA, { recursive: true, force: true });
  rmSync(repoB, { recursive: true, force: true });
});

test("Files and Code editor tolerate prototype-named relative repository paths before listings arrive", async ({ page }) => {
  const { port, token, vault } = stack();
  await page.addInitScript((v) => {
    localStorage.setItem("cv-vault-dir", v);
    Object.defineProperty(Object, "hasOwn", { value: undefined, configurable: true });
  }, vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const workspacePanelButton = page.locator("button[title='Workspaces']");
  await workspacePanelButton.click();
  await page.getByPlaceholder("+ workspace name").fill("Prototype Path Workspace");
  await page.getByPlaceholder("repo path (~/repos/my-app)").fill("constructor");
  await page.getByPlaceholder("repo path (~/repos/my-app)").press("Enter");
  await expect(page.locator(".react-flow__node-workspace").filter({ hasText: "Prototype Path Workspace" })).toBeVisible({ timeout: 8_000 });

  await page.getByTestId("dock-files").click();
  const files = page.locator('.react-flow__node-panel [data-panel="files"]').first();
  await expect(files).toBeVisible();
  await files.getByLabel("Workspace files location").selectOption("constructor");
  await expect(files.getByLabel("File preview")).toBeVisible();

  await page.getByTestId("dock-code-editor").click();
  const explorer = page.locator('.react-flow__node-panel [data-panel="explorer"]').first();
  await expect(explorer).toBeVisible();
  await explorer.locator("select").selectOption("constructor");
  await expect(explorer.getByText("Choose a file to preview")).toBeVisible();
  expect(errors.filter((message) => message.includes("filter is not a function"))).toEqual([]);

  const workspace = page.locator(".react-flow__node-workspace").filter({ hasText: "Prototype Path Workspace" }).first();
  await workspace.evaluate((node) => node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300, button: 2 })));
  await page.getByRole("button", { name: "delete workspace" }).click();
  await page.getByRole("button", { name: "confirm delete?" }).click();
  await expect(workspace).toHaveCount(0);
});

test("Paper theme switches the canvas to a readable warm light palette and persists", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await expect(settings.getByRole("button", { name: "Use Obsidian theme", pressed: true })).toBeVisible();
  await settings.getByRole("button", { name: "Use Paper theme" }).click();
  await expect(settings.getByRole("button", { name: "Use Paper theme", pressed: true })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "paper");
  expect(await page.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(236, 232, 225)");
  expect(await page.locator("html").evaluate((el) => getComputedStyle(el).getPropertyValue("--cv-shadow-card"))).toContain("#3f2f19");
  expect(await page.locator("html").evaluate((el) => getComputedStyle(el).getPropertyValue("--cv-minimap-mask"))).toContain("#3f2f19");
  expect(await page.locator(".react-flow").evaluate((el) => getComputedStyle(el, "::after").opacity)).toBe("0.12");
  await expect.poll(() => page.locator(".react-flow__minimap-mask").evaluate((el) => getComputedStyle(el).fill)).toBe("rgba(63, 47, 25, 0.12)");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "paper");
  await page.locator("button[title='Settings']").click();
  await expect(page.locator(".react-flow__node-panel [data-panel='settings']").first().getByRole("button", { name: "Use Paper theme", pressed: true })).toBeVisible();
});

test("compact Settings keeps theme choices and bottom content inside the panel", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await boot(page);
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await expect(settings.getByRole("button", { name: "Use Obsidian theme", pressed: true })).toBeVisible();
  await expect.poll(() => settings.evaluate((panel) => {
    const panelRect = panel.getBoundingClientRect();
    const content = panel.querySelector(".settings-content")!.getBoundingClientRect();
    const choices = [...panel.querySelectorAll(".settings-theme-choice")].map((el) => el.getBoundingClientRect());
    return choices.every((choice) => choice.left >= content.left - 1 && choice.right <= content.right + 1) &&
      choices.some((choice, index) => index > 0 && choice.top > choices[0].top + 20) &&
      panelRect.bottom <= document.querySelector(".cv-bottom-dock-dex")!.getBoundingClientRect().top + 1;
  })).toBe(true);
  await settings.locator(".settings-content").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const font = settings.getByRole("status", { name: /Terminal font \d+ pixels/ });
  await expect(font).toBeVisible();
  await expect.poll(async () => {
    const panelRect = await settings.boundingBox();
    const fontRect = await font.boundingBox();
    return !!panelRect && !!fontRect && fontRect.y + fontRect.height <= panelRect.y + panelRect.height + 1;
  }).toBe(true);
});

test("terminal font setting applies to live terminals, clamps, and persists", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
  const card = page.locator(".agent-card").first();
  await expect(card).toBeVisible({ timeout: 8_000 });
  // Card chrome is only interactive once the card is selected — select first.
  await card.locator("[data-testid='agent-card-header']").click();
  await expect(card.locator("[title='Open terminal']")).toBeVisible();
  await card.locator("[title='Open terminal']").click();
  const terminal = page.locator(".terminal-drawer .xterm").first();
  await expect(terminal).toBeVisible({ timeout: 5_000 });

  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  const font = settings.getByRole("status", { name: "Terminal font 13 pixels" });
  await expect(font).toBeVisible();
  await settings.getByRole("button", { name: "Increase terminal font" }).click();
  await expect(settings.getByRole("status", { name: "Terminal font 14 pixels" })).toBeVisible();
  await expect.poll(() => terminal.locator(".xterm-rows").evaluate((el) => getComputedStyle(el).fontSize)).toBe("14px");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-term-font"))).toBe("14");
  for (let i = 0; i < 8; i++) await settings.getByRole("button", { name: "Increase terminal font" }).click();
  await expect(settings.getByRole("status", { name: "Terminal font 22 pixels" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Increase terminal font" })).toBeDisabled();
});

test("terminal font preference restores after reload", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("cv-term-font", "17"));
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await expect(settings.getByRole("status", { name: "Terminal font 17 pixels" })).toBeVisible();
});

test("card summary preference hides live previews and restores after reload", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  const card = page.locator(".agent-card").first();
  await expect(card.getByTestId("agent-card-task")).toBeVisible();
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await settings.getByRole("tab", { name: "Canvas" }).click();
  await settings.getByRole("button", { name: "Card summaries on" }).click();
  await expect(settings.getByRole("button", { name: "Card summaries off", pressed: false })).toBeVisible();
  await expect(card.getByTestId("agent-card-task")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-panel-summaries"))).toBe("false");
  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title='Settings']").click();
  const restored = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await restored.getByRole("tab", { name: "Canvas" }).click();
  await expect(restored.getByRole("button", { name: "Card summaries off" })).toBeVisible();
  await expect(page.locator(".agent-card").first().getByTestId("agent-card-task")).toHaveCount(0);
});

test("Settings clear action names its exited-agent scope and reports an empty result", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await settings.getByRole("tab", { name: "Canvas" }).click();
  const clear = settings.getByRole("button", { name: "Clear exited agents on this board" });
  await expect(clear).toHaveText("clear exited agents");
  await clear.click();
  await expect(settings.getByRole("button", { name: "Clear exited agents on this board" })).toHaveText("no exited agents");
});

test("Settings alignment preference persists and exports to a portable JSON file", async ({ page }) => {
  const { port, vault } = stack();
  await page.addInitScript(() => {
    if (localStorage.getItem("cv-snap-align") === null) localStorage.setItem("cv-snap-align", "false");
    sessionStorage.setItem("cv-code-draft:[\"/private/repo\",\"secret.ts\"]", JSON.stringify({ version: 1, draft: "secret unsaved source", baseText: "source" }));
  });
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await settings.getByRole("tab", { name: "Canvas" }).click();
  const snap = settings.getByRole("button", { name: "Alignment snap off" });
  await expect(snap).toHaveAttribute("aria-pressed", "false");
  await snap.click();
  await expect(settings.getByRole("button", { name: "Alignment snap on" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-snap-align"))).toBe("true");

  await settings.getByRole("tab", { name: "Data" }).click();
  const exportDownload = page.waitForEvent("download");
  await settings.getByRole("button", { name: "Export board settings as JSON" }).click();
  const download = await exportDownload;
  expect(download.suggestedFilename()).toBe("canvas-export.json");
  const exportedPath = resolve(vault, download.suggestedFilename());
  await download.saveAs(exportedPath);
  const exported = JSON.parse(readFileSync(exportedPath, "utf8"));
  expect(exported).toMatchObject({ app: "agent-canvas", v: 1, data: { "cv-snap-align": "true" } });
  expect(Object.keys(exported.data).some((key) => key.startsWith("cv-code-draft:"))).toBe(false);

  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-snap-align"))).toBe("true");
  await page.locator("button[title='Settings']").click();
  const restoredSettings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await restoredSettings.getByRole("tab", { name: "Canvas" }).click();
  await expect(restoredSettings.getByRole("button", { name: "Alignment snap on" })).toHaveAttribute("aria-pressed", "true");
});

test("Settings sections isolate controls and compact width scales proportionally", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Settings']").click();
  const settingsNode = page.locator('.react-flow__node[data-id="panel-settings"]');
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await expect(settings.getByRole("tab", { name: "Appearance", selected: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Use Obsidian theme" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Download diagnostics report" })).toHaveCount(0);

  await settings.getByRole("tab", { name: "Canvas" }).click();
  const minimap = page.locator(".react-flow__minimap").first();
  await expect(minimap).toBeVisible();
  await settings.getByRole("button", { name: "Canvas minimap on" }).click();
  await expect(settings.getByRole("button", { name: "Canvas minimap off" })).toHaveAttribute("aria-pressed", "false");
  await expect(minimap).toBeHidden();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-minimap-visible"))).toBe("false");
  await settings.getByRole("button", { name: "Canvas minimap off" }).click();
  await expect(minimap).toBeVisible();
  await settings.getByRole("button", { name: "Mouse wheel zoom off" }).click();
  await expect(settings.getByRole("button", { name: "Mouse wheel zoom on" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-zoom-on-scroll"))).toBe("true");
  await settings.getByRole("button", { name: "Mouse wheel zoom on" }).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-zoom-on-scroll"))).toBe("false");
  await settings.getByLabel("Left mouse drag action").selectOption("pan");
  await expect(settings.getByLabel("Left mouse drag action")).toHaveValue("pan");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-left-drag-action"))).toBe("pan");
  await settings.getByLabel("Left mouse drag action").selectOption("select");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-left-drag-action"))).toBe("select");
  await expect(settings.getByText("Board inventory", { exact: true })).toBeVisible();
  await expect(settings.getByText("Open agent terminals")).toBeVisible();
  await expect(settings.getByText("Open panels")).toBeVisible();

  await settings.getByRole("tab", { name: "System" }).click();
  await expect(settings.getByRole("tab", { name: "System", selected: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Download diagnostics report" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Use Obsidian theme" })).toHaveCount(0);

  await settings.getByRole("tab", { name: "Automations" }).click();
  await expect(settings.getByText("New automation defaults", { exact: true })).toBeVisible();
  await settings.getByLabel("If a command is not allowed").selectOption("deny");
  await expect(settings.getByLabel("If a command is not allowed")).toHaveValue("deny");
  await settings.getByLabel("If it stops responding").selectOption("1h");
  await expect(settings.getByLabel("If it stops responding")).toHaveValue("1h");

  await page.getByRole("button", { name: "Automations", exact: true }).click();
  const automationsPanel = page.locator("[data-panel='automations']").first();
  await expect(automationsPanel).toBeVisible();
  await automationsPanel.getByRole("button", { name: /\+ new|new automation/ }).first().click();
  await expect(automationsPanel.getByPlaceholder("hang limit (seconds of silence)")).toHaveValue("3600");
  await expect(automationsPanel.locator("select", { hasText: /on gated input/ })).toHaveValue("deny");
  await automationsPanel.getByPlaceholder("hang limit (seconds of silence)").fill("1234");
  await automationsPanel.locator("select", { hasText: /on gated input/ }).selectOption("hold");
  await settings.getByLabel("If it stops responding").selectOption("15m");
  await expect(automationsPanel.getByPlaceholder("hang limit (seconds of silence)")).toHaveValue("1234");
  await expect(automationsPanel.locator("select", { hasText: /on gated input/ })).toHaveValue("hold");
  await page.getByRole("button", { name: "Automations", exact: true }).click();

  await settings.getByRole("tab", { name: "Integrations" }).click();
  await expect(settings.getByText("Obsidian vault")).toBeVisible();
  const follow = settings.getByRole("button", { name: /Follow Obsidian note changes/ });
  await expect(follow).toHaveAttribute("aria-pressed", "false");
  await follow.click();
  await expect(settings.getByRole("button", { name: /Follow Obsidian note changes/ })).toHaveAttribute("aria-pressed", "true");

  await settings.getByRole("tab", { name: "Notifications" }).click();
  const approvalAlerts = settings.getByRole("button", { name: "Approval alerts on" });
  await expect(approvalAlerts).toHaveAttribute("aria-pressed", "true");
  await approvalAlerts.click();
  await expect(settings.getByRole("button", { name: "Approval alerts off" })).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-notify-system-approvals"))).toBe("false");
  const bubbles = settings.getByRole("button", { name: "Notification bubbles on" });
  await bubbles.click();
  await expect(settings.getByRole("button", { name: "Notification bubbles off" })).toHaveAttribute("aria-pressed", "false");
  await settings.getByLabel("Notification history size").selectOption("20");
  await expect(settings.getByLabel("Notification history size")).toHaveValue("20");
  await expect(settings.getByText("capped at 20 entries")).toBeVisible();

  await settings.getByRole("tab", { name: "Data" }).click();
  await settings.locator(".settings-content").evaluate((content) => { content.scrollTop = content.scrollHeight; });
  await settings.getByRole("tab", { name: "Appearance" }).click();
  await expect.poll(async () => settings.locator(".settings-content").evaluate((content) => content.scrollTop)).toBe(0);

  await settings.getByLabel("Search settings").fill("card summaries");
  await expect(settings.getByRole("tab", { name: "Canvas", selected: true })).toBeVisible();
  await expect(settings.getByText("Card summaries under titles")).toBeVisible();
  await settings.getByLabel("Search settings").fill("no such setting");
  await expect(settings.getByText(/No settings match/)).toBeVisible();
  await expect(settings.getByText("Card summaries under titles")).toHaveCount(0);
  await settings.getByRole("button", { name: "Clear settings search" }).click();

  await settings.getByLabel("Search settings").fill("keyboard");
  await expect(settings.getByRole("tab", { name: "Keyboard", selected: true })).toBeVisible();
  await expect(settings.getByText("Save a canvas screenshot")).toBeVisible();
  await expect(settings.getByRole("tab", { name: "Appearance" })).toHaveCount(0);
  await settings.getByRole("button", { name: "Clear settings search" }).click();
  await expect(settings.getByRole("tab", { name: "Appearance" })).toBeVisible();

  await settings.getByLabel("Search settings").fill("Canvas minimap");
  await expect(settings.getByRole("tab", { name: "Canvas", selected: true })).toBeVisible();
  await expect(settings.getByText("Canvas minimap")).toBeVisible();
  await settings.getByRole("button", { name: "Clear settings search" }).click();

  await settingsNode.evaluate((node) => {
    (node as HTMLElement).style.width = "420px";
    (node as HTMLElement).style.height = "520px";
  });
  await expect.poll(async () => settings.locator(".settings-layout").evaluate((layout) => new DOMMatrixReadOnly(getComputedStyle(layout).transform).a)).toBeLessThan(0.95);
  await expect.poll(async () => settings.locator(".settings-layout").evaluate((layout) => getComputedStyle(layout).flexDirection)).toBe("row");
  const compactGeometry = await settings.evaluate((root) => {
    const layoutElement = root.querySelector(".settings-layout")!;
    const layout = layoutElement.getBoundingClientRect();
    const measure = root.querySelector(".settings-measure")!.getBoundingClientRect();
    const nav = layoutElement.querySelector(".settings-nav")!.getBoundingClientRect();
    const main = layoutElement.querySelector(".settings-main")!.getBoundingClientRect();
    return { layoutTop: layout.top, layoutWidth: layout.width, measureWidth: measure.width, navTop: nav.top, navRight: nav.right, mainLeft: main.left };
  });
  expect(Math.abs(compactGeometry.layoutWidth - compactGeometry.measureWidth)).toBeLessThan(2);
  expect(Math.abs(compactGeometry.navTop - compactGeometry.layoutTop)).toBeLessThan(3);
  expect(compactGeometry.mainLeft).toBeGreaterThan(compactGeometry.navRight - 2);
  await settings.getByRole("tab", { name: "Agents" }).click();
  await expect(settings.getByText("CLI diagnostics", { exact: true })).toBeVisible();
  await expect.poll(async () => settings.locator(".settings-content").evaluate((content) => content.scrollWidth - content.clientWidth)).toBeLessThanOrEqual(2);
  await expect(settings.getByRole("tab", { name: "Keyboard" })).toBeVisible();
});

test("Settings proportional scaling stays unzoomed when the canvas zooms", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await expect(settings.getByRole("tab", { name: "Appearance" })).toBeVisible();
  const layoutRatio = async () => settings.evaluate((root) => {
    const measure = root.querySelector<HTMLElement>(".settings-measure")!;
    const layout = root.querySelector<HTMLElement>(".settings-layout")!;
    return layout.clientWidth / measure.clientWidth;
  });
  await expect.poll(layoutRatio).toBeLessThan(1.02);

  await page.getByTitle("Zoom in").click();
  await expect.poll(async () => page.locator(".react-flow__viewport").evaluate((viewport) => new DOMMatrixReadOnly(getComputedStyle(viewport).transform).a)).toBeGreaterThan(1.15);
  await expect.poll(layoutRatio).toBeLessThan(1.02);
});

test("Editable keyboard shortcuts rebind the command palette and reject conflicts", async ({ page }) => {
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });

  await page.locator("button[title='Settings']").click();
  const settingsNode = page.locator('.react-flow__node[data-id="panel-settings"]');
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await settings.getByRole("tab", { name: "Keyboard" }).click();
  await expect(settings.getByRole("tab", { name: "Keyboard", selected: true })).toBeVisible();
  await expect(settings.getByText("Editable shortcuts", { exact: true })).toBeVisible();

  const pressCtrlShiftK = async () => {
    await page.keyboard.down("Control");
    await page.keyboard.down("Shift");
    await page.keyboard.press("k");
    await page.keyboard.up("Shift");
    await page.keyboard.up("Control");
  };

  await settings.getByRole("button", { name: "Edit shortcut for Open the command palette" }).click();
  await expect(settings.getByText("press keys…")).toBeVisible();
  await pressCtrlShiftK();
  await expect(settings.getByText("Open the command palette is now Ctrl + Shift + K.")).toBeVisible();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("cv-keybindings-v1")!).commandPalette)).toEqual({
    key: "k", mod: true, shift: true, alt: false,
  });

  await settings.getByRole("button", { name: "Edit shortcut for Search the canvas" }).click();
  await pressCtrlShiftK();
  await expect(settings.getByText(/already used by “Open the command palette”/)).toBeVisible();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("cv-keybindings-v1")!).searchCanvas.key)).toBe("f");
  await expect(page.getByPlaceholder("type a command or search…")).toHaveCount(0);

  await settingsNode.locator('button[title="Close panel"]').click();
  await expect(settings).toHaveCount(0);
  await pressCtrlShiftK();
  await expect(page.getByPlaceholder("type a command or search…")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByPlaceholder("type a command or search…")).toHaveCount(0);

  await page.locator("button[title='Settings']").click();
  const reopenedSettings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await reopenedSettings.getByRole("tab", { name: "Keyboard" }).click();
  await reopenedSettings.getByRole("button", { name: "Reset keyboard shortcuts" }).click();
  await expect(reopenedSettings.getByText("Editable shortcuts restored to defaults.")).toBeVisible();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("cv-keybindings-v1")!).commandPalette)).toEqual({
    key: "k", mod: true, shift: false, alt: false,
  });
});

test("Rebound shortcuts keep toolbar search and text editing behavior", async ({ page }) => {
  const { port, token } = stack();
  await page.addInitScript(() => {
    localStorage.setItem("cv-keybindings-v1", JSON.stringify({
      commandPalette: { key: "v", mod: true, shift: false, alt: false },
      searchCanvas: { key: "f", mod: true, shift: true, alt: false },
    }));
  });
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });

  await page.keyboard.press("?");
  const paletteInput = page.getByPlaceholder("type a command or search…");
  await expect(paletteInput).toBeVisible();
  await page.keyboard.down("Control");
  await page.keyboard.press("v");
  await page.keyboard.up("Control");
  await expect(paletteInput).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(paletteInput).toHaveCount(0);

  await page.locator("button[title^='Search']").click();
  await expect(page.getByPlaceholder("search agent transcripts…")).toBeVisible();
});

test("Shifted custom palette shortcut still toggles inside its input", async ({ page }) => {
  const { port, token } = stack();
  await page.addInitScript(() => {
    localStorage.setItem("cv-keybindings-v1", JSON.stringify({
      commandPalette: { key: "x", mod: true, shift: true, alt: false },
    }));
  });
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });

  await page.keyboard.press("?");
  const paletteInput = page.getByPlaceholder("type a command or search…");
  await expect(paletteInput).toBeVisible();
  await page.keyboard.down("Control");
  await page.keyboard.down("Shift");
  await page.keyboard.press("x");
  await page.keyboard.up("Shift");
  await page.keyboard.up("Control");
  await expect(paletteInput).toHaveCount(0);
});

test("Mouse wheel zoom preference changes canvas wheel behavior", async ({ page }) => {
  const { port } = stack();
  await page.addInitScript(() => localStorage.setItem("cv-zoom-on-scroll", "true"));
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  const viewportScale = () => page.locator(".react-flow__viewport").evaluate((element) => {
    const transform = getComputedStyle(element).transform;
    const matrix = transform.match(/matrix\(([^)]+)\)/)?.[1]?.split(",").map(Number);
    return matrix?.[0] ?? 1;
  });
  await expect.poll(viewportScale).toBeGreaterThan(0);
  const before = await viewportScale();
  await page.mouse.move(1120, 320);
  await page.mouse.wheel(0, -240);
  await expect.poll(viewportScale).toBeGreaterThan(before);
});

test("Left mouse drag preference switches marquee selection and canvas panning", async ({ page }) => {
  const { port, token } = stack();
  const viewportTranslate = () => page.locator(".react-flow__viewport").evaluate((element) => {
    const transform = getComputedStyle(element).transform;
    const matrix = transform.match(/matrix\(([^)]+)\)/)?.[1]?.split(",").map(Number);
    return { x: matrix?.[4] ?? 0, y: matrix?.[5] ?? 0 };
  });
  const dragEmptyCanvas = async () => {
    await page.mouse.move(560, 340);
    await page.mouse.down();
    await page.mouse.move(680, 420, { steps: 6 });
    await page.mouse.up();
  };

  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  const selectBefore = await viewportTranslate();
  await dragEmptyCanvas();
  await page.waitForTimeout(150);
  const selectAfter = await viewportTranslate();
  expect(Math.abs(selectAfter.x - selectBefore.x)).toBeLessThan(1);
  expect(Math.abs(selectAfter.y - selectBefore.y)).toBeLessThan(1);

  await page.evaluate(() => localStorage.setItem("cv-left-drag-action", "pan"));
  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  const panBefore = await viewportTranslate();
  await dragEmptyCanvas();
  await expect.poll(async () => {
    const after = await viewportTranslate();
    return Math.hypot(after.x - panBefore.x, after.y - panBefore.y);
  }).toBeGreaterThan(20);
});

test("Left-drag pan mode does not hijack drags inside locked panels", async ({ page }) => {
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  const viewportTranslate = () => page.locator(".react-flow__viewport").evaluate((element) => {
    const transform = getComputedStyle(element).transform;
    const matrix = transform.match(/matrix\(([^)]+)\)/)?.[1]?.split(",").map(Number);
    return { x: matrix?.[4] ?? 0, y: matrix?.[5] ?? 0 };
  });

  await page.locator("button[title='Settings']").click();
  const settingsNode = page.locator('.react-flow__node[data-id="panel-settings"]');
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await settings.getByRole("tab", { name: "Canvas" }).click();
  await settings.getByLabel("Left mouse drag action").selectOption("pan");
  await expect(settings.getByLabel("Left mouse drag action")).toHaveValue("pan");

  await settingsNode.click({ button: "right", position: { x: 24, y: 24 } });
  await page.getByRole("button", { name: "Lock position" }).click();
  await expect.poll(() => settingsNode.evaluate((node) => node.classList.contains("draggable"))).toBe(false);

  const box = await settingsNode.boundingBox();
  expect(box).not.toBeNull();
  const before = await viewportTranslate();
  await page.mouse.move(box!.x + 420, box!.y + 140);
  await page.mouse.down();
  await page.mouse.move(box!.x + 520, box!.y + 210, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  const after = await viewportTranslate();
  expect(Math.abs(after.x - before.x)).toBeLessThan(1);
  expect(Math.abs(after.y - before.y)).toBeLessThan(1);
});

test("Settings Agents page edits workspace fallback chains", async ({ page }) => {
  const { port, token } = stack();
  const repo = mkdtempSync(resolve(tmpdir(), "canvas-agent-settings-"));
  writeFileSync(resolve(repo, "README.md"), "fallback chain fixture\n");
  execSync("git init -q && git config user.email e2e@test && git config user.name e2e && git add -A && git commit -qm init", { cwd: repo });
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

  const name = `Fallback Settings ${Date.now()}`;
  await page.locator("button[title='Workspaces']").click();
  await page.getByPlaceholder("+ workspace name").fill(name);
  const repoInput = page.getByPlaceholder("repo path (~/repos/my-app)");
  await repoInput.fill(repo);
  await repoInput.press("Enter");
  const workspace = page.locator(".react-flow__node-workspace").filter({ hasText: name }).first();
  await expect(workspace).toBeVisible({ timeout: 8_000 });

  await page.locator("button[title='Settings']").click();
  const settingsNode = page.locator('.react-flow__node[data-id="panel-settings"]');
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await settings.getByRole("tab", { name: "Agents" }).click();
  await expect(settings.getByText("CLI diagnostics", { exact: true })).toBeVisible();
  await expect(settings.getByText("No CLI activity or local sign-in detected yet.")).toBeVisible();
  await expect(settings.getByText(name, { exact: true })).toBeVisible();
  await expect(settings.locator(".settings-chain-control .settings-value")).toHaveText("automatic detection");

  const addCli = settings.getByLabel(`Add fallback CLI for ${name}`);
  await addCli.selectOption("codex");
  await expect(settings.locator(".settings-chain-name")).toHaveText(["1. codex"]);
  await addCli.selectOption("claude");
  await expect(settings.locator(".settings-chain-name")).toHaveText(["1. codex", "2. claude"]);
  await settings.getByRole("button", { name: `Move claude earlier in ${name} fallback chain` }).click();
  await expect(settings.locator(".settings-chain-name")).toHaveText(["1. claude", "2. codex"]);
  await settings.getByRole("button", { name: `Remove codex from ${name} fallback chain` }).click();
  await expect(settings.locator(".settings-chain-name")).toHaveText(["1. claude"]);

  for (const cli of ["gemini", "aider", "goose", "amp", "opencode", "cursor-agent"]) {
    await addCli.selectOption(cli);
  }
  await settingsNode.evaluate((node) => {
    const element = node as HTMLElement;
    element.style.width = "480px";
    element.style.height = "620px";
  });
  const chainControl = settings.locator(".settings-chain-control");
  await chainControl.scrollIntoViewIfNeeded();
  const geometry = await chainControl.evaluate((element) => {
    const control = element.getBoundingClientRect();
    const row = element.closest(".settings-row")!.getBoundingClientRect();
    const childRights = [...element.querySelectorAll("button,select")].map((child) => child.getBoundingClientRect().right);
    return {
      controlRight: control.right,
      rowRight: row.right,
      maxChildRight: Math.max(...childRights),
    };
  });
  expect(geometry.controlRight).toBeLessThanOrEqual(geometry.rowRight + 1);
  expect(geometry.maxChildRight).toBeLessThanOrEqual(geometry.controlRight + 1);

  await settings.getByRole("button", { name: `Use automatic fallback chain for ${name}` }).click();
  await expect(settings.locator(".settings-chain-name")).toHaveCount(0);
  await expect(settings.locator(".settings-chain-control .settings-value")).toHaveText("automatic detection");

  await workspace.evaluate((node) => node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300, button: 2 })));
  await page.getByRole("button", { name: "delete workspace" }).click();
  await page.getByRole("button", { name: "confirm delete?" }).click();
  await expect(workspace).toHaveCount(0);
});

test("Automation create, run, and delete drives a real harmless shell prompt", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Automations to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='automations']").first();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "+ new", exact: true }).click();

  const name = `automation-e2e-${Date.now()}`;
  const marker = `automation-run-${Date.now()}`;
  await panel.getByPlaceholder("name — e.g. nightly audit").fill(name);
  await panel.getByPlaceholder("prompt the agent receives on run").fill(`printf '%s\\n' '${marker}'`);
  await panel.getByRole("combobox").nth(0).selectOption("bash");
  await panel.getByRole("button", { name: "save automation" }).click();

  const heading = panel.getByText(name, { exact: true });
  await expect(heading).toBeVisible();
  const row = heading.locator("xpath=..");
  await row.getByRole("button", { name: "run", exact: true }).click();
  // Distinguish the execution timestamp from the phrase “never ran”.
  await expect.poll(async () => (await row.innerText()).includes("· ran ") && !(await row.innerText()).includes("never ran"), { timeout: 8_000 }).toBe(true);
  const agent = page.locator(".agent-card").filter({ hasText: name });
  await expect(agent).toBeVisible({ timeout: 10_000 });
  await agent.locator("[data-testid='agent-card-header']").click();
  await agent.locator("[title='Open terminal']").click();
  const terminalRows = page.locator(".terminal-drawer .xterm-rows").first();
  await expect(terminalRows).toContainText(marker, { timeout: 12_000 });

  await row.getByRole("button", { name: "delete", exact: true }).click();
  await expect(heading).toBeHidden();
});

test("Loops create, run, pause, resume, and delete through the connected daemon", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
  const card = page.locator(".agent-card").first();
  await expect(card).toBeVisible({ timeout: 8_000 });
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Loops to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='loops']").first();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "+ new", exact: true }).click();

  const marker = `loop-run-${Date.now()}`;
  await panel.getByPlaceholder("the instruction the agent receives").fill(`printf '%s\\n' '${marker}'`);
  await panel.getByRole("combobox").nth(0).selectOption({ label: "Terminal" });
  await panel.getByRole("combobox").nth(1).selectOption("interval");
  await panel.getByRole("button", { name: "start loop" }).click();

  const instruction = panel.getByText(`printf '%s\\n' '${marker}'`, { exact: true });
  await expect(instruction).toBeVisible({ timeout: 8_000 });
  const row = instruction.locator("xpath=../..");
  await row.getByRole("button", { name: "run now" }).click();
  await expect.poll(async () => (await row.innerText()).includes("· fired ") && !(await row.innerText()).includes("never fired"), { timeout: 8_000 }).toBe(true);

  await expect(card.getByTestId("agent-terminal-preview")).toContainText(marker, { timeout: 8_000 });
  await row.getByRole("button", { name: "pause", exact: true }).click();
  await expect(row.getByRole("button", { name: "resume", exact: true })).toBeVisible();
  await row.getByRole("button", { name: "resume", exact: true }).click();
  await expect(row.getByRole("button", { name: "pause", exact: true })).toBeVisible();
  await row.getByRole("button", { name: "delete", exact: true }).click();
  await expect(instruction).toBeHidden();
});

test("board settings import rejects malformed data without partial writes", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("cv-theme", "obsidian"));
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title='Settings']").click();
  const panel = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await panel.getByRole("tab", { name: "Data" }).click();
  await panel.getByLabel("Import board settings JSON").setInputFiles({ name: "invalid.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ app: "agent-canvas", v: 1, data: { "cv-theme": "paper", bad: "injected" } })) });
  await expect(panel.getByRole("status").last()).toHaveText("The export contains invalid settings.");
  expect(await page.evaluate(() => localStorage.getItem("cv-theme"))).toBe("obsidian");
});

test("board settings import restores a valid exported theme", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title='Settings']").click();
  const panel = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await panel.getByRole("tab", { name: "Data" }).click();
  await panel.getByLabel("Import board settings JSON").setInputFiles({ name: "canvas-export.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ app: "agent-canvas", v: 1, data: { "cv-theme": "paper" } })) });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "paper");
});

test("Tools opens as a dock and collapses to panel icons", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await expect(dock).toBeVisible();
  await expect(dock.getByText("Apps & panels", { exact: true })).toBeVisible();
  const inboxRow = await dock.getByRole("button", { name: "Inbox", exact: true }).boundingBox();
  const boardActions = await dock.getByRole("button", { name: "New orchestrator" }).boundingBox();
  expect(inboxRow!.y).toBeLessThan(boardActions!.y);
  await expect(dock.getByText("Board", { exact: true })).toBeVisible();
  await dock.getByRole("button", { name: "Collapse Tools panel" }).click();
  await expect(dock.getByRole("button", { name: "Inbox" })).toBeVisible();
  await expect(dock.getByRole("button", { name: "Expand Tools panel" })).toBeVisible();
  await dock.getByRole("button", { name: "Expand Tools panel" }).click();
  await expect(dock.getByText("Board", { exact: true })).toBeVisible();
  await dock.getByRole("button", { name: "Close Tools panel" }).click();
  await expect(dock).toBeHidden();
});

test("Tools dock scrolls to the lower library items in a short viewport", async ({ page }) => {
  await boot(page);
  await page.setViewportSize({ width: 800, height: 620 });
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  const scroll = dock.locator(".cv-menu-scroll");
  const sizes = await scroll.evaluate((el) => ({ client: el.clientHeight, total: el.scrollHeight }));
  expect(sizes.total).toBeGreaterThan(sizes.client);
  await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(dock.getByRole("button", { name: /Mission Map/ }).first()).toBeVisible();
  await expect(dock.getByRole("button", { name: /Issues/ }).first()).toBeVisible();
});

test("Library expands horizontally to labeled tools without a flyout", async ({ page }) => {
  await boot(page);
  const expand = page.getByRole("button", { name: "Expand Library" });
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  const library = page.locator("nav.glass").filter({ has: expand });
  const before = await library.boundingBox();
  await expand.click();
  const collapse = page.getByRole("button", { name: "Collapse Library" });
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  // The expanded Library is the same rail nav grown wider — a header row
  // plus one scrollable column of labeled rows, never a separate flyout.
  const rail = page.locator("nav.glass").filter({ has: collapse });
  const scroll = rail.locator(".cv-menu-scroll");
  await expect(scroll.getByRole("button", { name: "Source Control" })).toBeVisible();
  await expect(scroll.getByRole("button", { name: "Obsidian" })).toBeVisible();
  await expect(scroll.getByRole("button", { name: "Clave Tickets" })).toBeVisible();
  await expect(scroll.getByRole("button", { name: "GitHub Actions" })).toBeVisible();
  const after = await rail.boundingBox();
  expect(after!.width).toBeGreaterThan(before!.width * 2);
  // Labels share the row with their icons — the rail expands horizontally
  // rather than opening a popup panel beside it.
  const label = scroll.getByRole("button", { name: "Obsidian" });
  const labelBox = await label.boundingBox();
  expect(labelBox!.x).toBeLessThan(after!.x + after!.width);
  expect(labelBox!.width).toBeGreaterThan(60);
  await scroll.getByRole("button", { name: "Obsidian" }).click();
  await expect(page.locator(".react-flow__node-panel [data-panel='vault']").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Collapse Library" })).toBeVisible();
});

test("Extras opens GitHub Actions as a live canvas panel", async ({ page }) => {
  await boot(page);
  await page.route("**/api/github/repos/canvas-e2e/sample/actions/runs?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ workflow_runs: [
        { id: 7, name: "Build and test", run_number: 18, status: "completed", conclusion: "success", event: "push", head_branch: "main", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/7" },
        { id: 8, name: "Preview deploy", run_number: 19, status: "in_progress", conclusion: null, event: "pull_request", head_branch: "feature/ui", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/8" },
        { id: 9, name: "Cancelled preview", run_number: 20, status: "completed", conclusion: "cancelled", event: "pull_request", head_branch: "feature/old", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/9" },
        { id: 10, name: "Docs only", run_number: 21, status: "completed", conclusion: "skipped", event: "push", head_branch: "docs/readme", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/10" },
        { id: 11, name: "Broken build", run_number: 22, status: "completed", conclusion: "failure", event: "push", head_branch: "feature/broken", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/11" },
        { id: 12, name: "Runner startup error", run_number: 23, status: "completed", conclusion: "startup_failure", event: "push", head_branch: "feature/startup", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/12" },
        { id: 13, name: "Unknown run", run_number: 24, status: null, conclusion: null, event: "workflow_dispatch", head_branch: "feature/unknown", updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/actions/runs/13" },
      ] }),
    });
  });
  await page.locator("button[title^='Extras —']").click();
  await page.getByRole("button", { name: "GitHub Actions" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='actions']").first();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Build and test");
  await expect(panel).toContainText("Succeeded");
  await expect(panel).toContainText("Preview deploy");
  await expect(panel).toContainText("Running");
  await expect(panel).toContainText("feature/ui");
  await expect(panel).toContainText("Cancelled preview");
  await expect(panel).toContainText("Cancelled");
  await expect(panel).toContainText("Docs only");
  await expect(panel).toContainText("Skipped");
  await expect(panel).toContainText("Broken build");
  await expect(panel).toContainText("Failed");
  await expect(panel).toContainText("Runner startup error");
  await expect(panel).toContainText("Failed to start");
  await expect(panel).toContainText("Unknown run");
  await expect(panel).toContainText("Unknown");
  await expect(page.locator(".cv-menu")).toHaveCount(0);
});

test("Extras opens Code Editor without advertising unavailable integrations", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Extras —']").click();
  const menu = page.locator(".cv-menu").filter({ hasText: "Extras" }).first();
  await expect(menu.getByRole("button", { name: /Discord bridge/ })).toHaveCount(0);
  await expect(menu).not.toContainText("soon");

  await menu.getByRole("button", { name: "Code Editor" }).click();
  await expect(page.locator(".react-flow__node-panel [data-panel='explorer']").first()).toBeVisible();
  await expect(page.locator(".cv-menu")).toHaveCount(0);
});

test("every visible Library button opens its matching live panel on the board", async ({ page }) => {
  await boot(page);
  // This fixture has no GitHub remote, so the repo-dependent Pull requests
  // and Issues entries are intentionally absent. Every other Library row is
  // traversed by a real click, then its live canvas window is closed before
  // moving on to catch both routing mistakes and stale active state.
  const expand = page.getByRole("button", { name: "Expand Library" });
  if (await expand.isVisible()) await expand.click();
  const rail = page.locator("nav.glass").filter({ has: page.getByRole("button", { name: "Collapse Library" }) });
  const scroll = rail.locator(".cv-menu-scroll");
  const rows = [
    ["Obsidian", "vault"],
    ["Clave Tickets", "tickets"],
    ["Notes", "notes"],
    ["Artifacts", "artifacts"],
    ["Loops", "loops"],
  ] as const;

  for (const [label, panelKey] of rows) {
    // Badge counts join the button's accessible name ("Artifacts 3") once
    // the shared daemon holds items, so match the label as a name prefix.
    const row = scroll.getByRole("button", { name: new RegExp(`^${label}`) });
    await expect(row).toBeVisible();
    await row.click();
    const panel = page.locator(`.react-flow__node-panel [data-panel='${panelKey}']`).first();
    await expect(panel, `${label} should route to the ${panelKey} panel`).toBeVisible();
    // Select the canvas card before using its header controls; React Flow
    // intentionally reveals card chrome only for the selected window.
    await panel.click({ position: { x: 48, y: 14 } });
    await panel.getByRole("button", { name: "Close panel" }).click();
    await expect(page.locator(`.react-flow__node-panel [data-panel='${panelKey}']`)).toHaveCount(0);
  }
});

test("topbar Tasks, Worktrees, Search, and Extras actions reach their destinations", async ({ page }) => {
  await boot(page);
  const worktrees = page.locator("button[title^='Worktrees']");
  await worktrees.click();
  await expect(page.locator(".cv-menu-scroll").filter({ hasText: "Worktrees" }).getByText("no worktrees", { exact: true })).toBeVisible();
  await page.locator(".cv-menu-scroll").getByRole("button", { name: "＋ spawn an agent" }).click();
  await expect(page.locator("button[title='Terminal']")).toBeVisible();

  // Close the spawn chooser with Escape, then exercise the empty Tasks path
  // and its route into task history.
  await page.keyboard.press("Escape");
  await page.locator("button[title^='Tasks']").click();
  const tasks = page.locator(".cv-menu-scroll").filter({ hasText: "Tasks" });
  await expect(tasks.getByRole("button", { name: "no tasks in flight" })).toBeVisible();
  await tasks.getByRole("button", { name: "Open task history" }).click();
  await expect(page.locator(".react-flow__node-panel [data-panel='history']").first()).toBeVisible();

  await page.locator("button[title^='Search —']").click();
  await expect(page.getByPlaceholder(/search/i).first()).toBeVisible();
  await page.keyboard.press("Escape");

  await page.locator("button[title^='Extras —']").click();
  await page.getByRole("button", { name: "Obsidian vault" }).click();
  await expect(page.locator(".react-flow__node-panel [data-panel='vault']").first()).toBeVisible();
});



test("topbar is one continuous navigation bar without hover fusion", async ({ page }) => {
  await boot(page);
  const showChrome = page.getByTitle("Show panels and menus");
  if (await showChrome.isVisible().catch(() => false)) await showChrome.click();
  const bar = page.locator(".cv-topbar-fuse");
  const leftCluster = bar.locator(":scope > .glass-pill");
  await expect(bar).toBeVisible();
  const before = await bar.evaluate((el) => ({
    shadow: getComputedStyle(el).boxShadow,
    background: getComputedStyle(el).backgroundColor,
    radius: getComputedStyle(el).borderRadius,
  }));
  expect(before.shadow).not.toBe("none");
  expect(before.background).not.toBe("rgba(0, 0, 0, 0)");
  await expect(leftCluster).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await leftCluster.hover();
  await expect.poll(() => bar.evaluate((el) => getComputedStyle(el).boxShadow)).toBe(before.shadow);
  await bar.locator(".cv-fuse-gap").hover();
  await expect.poll(() => bar.evaluate((el) => getComputedStyle(el).boxShadow)).toBe(before.shadow);
});

test("machine menu marks This Mac as selected without exposing a dead action", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Machine — where agents run']").click();
  const menu = page.locator(".cv-menu").filter({ hasText: "Machine" }).first();
  await expect(menu.getByRole("status", { name: "This Mac selected; agents run locally" })).toBeVisible();
  await expect(menu.getByRole("button", { name: "This Mac" })).toHaveCount(0);
  await expect(menu.getByRole("button", { name: /Cloud box/ })).toHaveCount(0);
  await expect(menu).not.toContainText("soon");
  const phone = menu.getByRole("button", { name: "Phone" });
  await expect(phone).toBeEnabled();
  await phone.click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await expect(settings).toBeVisible();
  await expect(settings.getByRole("tab", { name: "Mobile", selected: true })).toBeVisible();
  await expect(settings).toContainText("Phone triage");
});

test("topbar labels Panels and opens Mission Map from its live summary", async ({ page }) => {
  await boot(page);
  await page.locator("button[title*='New task']").first().click();
  await page.getByRole("button", { name: "Advanced spawn" }).click();
  await page.locator("button[title='Terminal']").click();
  await page.locator("button", { hasText: "+ spawn" }).last().click();
  await expect(page.locator(".react-flow__node-agent").first()).toBeVisible({ timeout: 10_000 });
  const panelsButton = page.getByRole("button", { name: /Panels/ });
  await expect(panelsButton).toBeVisible();
  await panelsButton.click();
  const panelsMenu = page.locator(".cv-menu-scroll").filter({ hasText: "Panels ·" }).first();
  await expect(panelsMenu).toBeVisible();
  await expect(panelsMenu.getByRole("button", { name: /Terminal/ }).first()).toBeVisible();
  await panelsButton.click();
  const mission = page.getByRole("button", { name: /Mission Map.*live/ });
  await expect(mission).toBeVisible();
  await mission.click();
  const panel = page.locator(".react-flow__node-panel").filter({ hasText: "Mission Map" }).first();
  await expect(panel).toBeVisible();
  await expect(panel.getByText(/terminals · .*active/)).toBeVisible();
  // Labels are icon-only at rest at any viewport; the name floats in as an
  // overlay tooltip on hover without shifting layout.
  const automationsBtn = page.locator(".cv-topbar-fuse").getByRole("button", { name: "Automations", exact: true });
  await expect(automationsBtn).toHaveCSS("width", "34px");
  await expect(automationsBtn.locator(".cv-topbar-tip")).toBeHidden();
  await automationsBtn.hover();
  await expect(automationsBtn.locator(".cv-topbar-tip")).toBeVisible();
  await expect(automationsBtn.locator(".cv-topbar-tip")).toHaveText("Automations");
  const inboxBtn = page.locator(".cv-topbar-fuse").getByRole("button", { name: "Inbox", exact: true });
  await inboxBtn.hover();
  await expect(inboxBtn.locator(".cv-topbar-tip")).toBeVisible();
  await expect(inboxBtn.locator(".cv-topbar-tip")).toContainText("Inbox");
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(automationsBtn).toHaveCSS("width", "34px");
});

test("Tools Add shape creates each supported shape from its live menu", async ({ page }) => {
  await boot(page);
  for (const kind of ["rect", "ellipse", "diamond", "sticky"] as const) {
    await page.locator("button[title^='Tools —']").click();
    const dock = page.getByRole("dialog", { name: "Tools panel" });
    await dock.getByRole("button", { name: "Add shape" }).click();
    const shapeChoice = dock.locator(`button[title='${kind}']`);
    await expect(shapeChoice).toBeVisible();
    const previousCount = await page.locator(`.react-flow__node-shape svg ${kind === "rect" || kind === "sticky" ? "rect" : kind === "diamond" ? "polygon" : "ellipse"}`).count();
    await shapeChoice.click();
    await expect(dock).toBeHidden();
    const primitive = kind === "rect" || kind === "sticky" ? "rect" : kind === "diamond" ? "polygon" : "ellipse";
    await expect(page.locator(`.react-flow__node-shape svg ${primitive}`)).toHaveCount(previousCount + 1);
    if (kind === "sticky") await expect(page.locator(".react-flow__node-shape textarea[placeholder='note…']")).toBeVisible();
  }
});

test("Team Builder role counters clamp at zero and expose an accessible CLI chooser", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Team builder" }).click();
  await expect(tools).toBeHidden();
  const team = page.getByRole("dialog", { name: "Team builder" });
  await expect(team).toBeVisible();
  const frontendCount = team.getByLabel("Frontend agents", { exact: true });
  await expect(frontendCount).toHaveText("0");
  await expect(team.getByRole("button", { name: "Spawn", exact: true })).toBeDisabled();
  await team.getByRole("button", { name: "Remove one Frontend agent" }).click();
  await expect(frontendCount).toHaveText("0");
  await team.getByRole("button", { name: "Add one Frontend agent" }).click();
  await team.getByRole("button", { name: "Add one Frontend agent" }).click();
  await expect(frontendCount).toHaveText("2");
  await expect(team.getByRole("button", { name: "Spawn 2" })).toBeEnabled();
  await team.getByRole("combobox", { name: "CLI for every member" }).selectOption("claude");
  await team.getByRole("button", { name: "Close Team builder" }).click();
  await expect(team).toBeHidden();
});

test("Team Builder spawns the selected number of live shell agents into the waiting shell state", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Team builder" }).click();
  const team = page.getByRole("dialog", { name: "Team builder" });
  await team.getByRole("button", { name: "Add one Frontend agent" }).click();
  await team.getByRole("button", { name: "Add one Frontend agent" }).click();
  await team.getByRole("combobox", { name: "CLI for every member" }).selectOption("bash");
  await team.getByRole("button", { name: "Spawn 2" }).click();
  await expect(team).toBeHidden();

  const first = page.locator(".react-flow__node-agent").filter({ hasText: "frontend-1" });
  const second = page.locator(".react-flow__node-agent").filter({ hasText: "frontend-2" });
  await expect(first).toBeVisible({ timeout: 10_000 });
  await expect(second).toBeVisible({ timeout: 10_000 });
  // A spawned bash shell reaches its prompt and waits for input. `running`
  // is not an AgentStatus; waiting is the correct ready-for-command state.
  await expect(first.getByTestId("agent-card-status")).toContainText("waiting");
  await expect(second.getByTestId("agent-card-status")).toContainText("waiting");
  const one = await first.boundingBox();
  const two = await second.boundingBox();
  expect(one).not.toBeNull();
  expect(two).not.toBeNull();
  expect(Math.abs(one!.x - two!.x) + Math.abs(one!.y - two!.y)).toBeGreaterThan(40);
});

test("Pencil markup can be activated, cleared, and exited from its own controls", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Pencil markups" }).click();
  await expect(dock).toBeHidden();
  await expect(page.getByText("drag to mark up the canvas")).toBeVisible();
  const box = await page.locator(".react-flow__pane").boundingBox();
  expect(box).toBeTruthy();
  await page.mouse.move(box!.x + 220, box!.y + 250);
  await page.mouse.down();
  await page.mouse.move(box!.x + 300, box!.y + 290, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator("svg polyline")).toHaveCount(1);
  await page.locator("button[title='Clear every stroke']").click();
  await expect(page.locator("svg polyline")).toHaveCount(0);
  await page.locator("button[title^='Turn off pencil']").click();
  await expect(page.getByText("drag to mark up the canvas")).toBeHidden();
});

test("Capture tools export the canvas and a selected region as PNG downloads", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  let dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add shape" }).click();
  await dock.locator("button[title='rect']").click();
  const node = page.locator(".react-flow__node-shape").last();
  await expect(node).toBeVisible();
  const bounds = await node.boundingBox();
  expect(bounds).toBeTruthy();

  const canvasShot = page.waitForEvent("download");
  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Canvas shot" }).click();
  const fullCanvas = await canvasShot;
  expect(fullCanvas.suggestedFilename()).toMatch(/^canvas-.*\.png$/);

  const regionShot = page.waitForEvent("download");
  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Region shot" }).click();
  await page.mouse.move(bounds!.x - 8, bounds!.y - 8);
  await page.mouse.down();
  await page.mouse.move(bounds!.x + bounds!.width + 8, bounds!.y + bounds!.height + 8, { steps: 5 });
  await page.mouse.up();
  const selectedRegion = await regionShot;
  expect(selectedRegion.suggestedFilename()).toMatch(/^canvas-region-.*\.png$/);
});

test("Session digest and Studio doc open, display content, and export a Markdown file", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  let dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Session digest" }).click();
  await expect(dock).toBeHidden();
  const digest = page.getByRole("dialog", { name: "Session digest" });
  await expect(digest).toBeVisible();
  await expect(digest.locator("pre")).toContainText("# Session digest");
  await digest.getByRole("button", { name: "Close session digest" }).click();
  await expect(digest).toBeHidden();

  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Studio doc" }).click();
  await expect(dock).toBeHidden();
  const studio = page.getByRole("dialog", { name: "Studio doc" });
  await expect(studio).toBeVisible({ timeout: 10_000 });
  await expect(studio.locator("pre")).toContainText(/README\.md|Repository/);
  const markdown = page.waitForEvent("download");
  await studio.getByRole("button", { name: "▤ .md" }).click();
  expect((await markdown).suggestedFilename()).toMatch(/^studio-.*\.md$/);
  await studio.getByRole("button", { name: "Close Studio doc" }).click();
  await expect(studio).toBeHidden();
});

test("Tools can add each of the four canvas shape types", async ({ page }) => {
  await boot(page);
  for (const kind of ["rect", "ellipse", "diamond", "sticky"]) {
    await page.locator("button[title^='Tools —']").click();
    const dock = page.getByRole("dialog", { name: "Tools panel" });
    await dock.getByRole("button", { name: "Add shape" }).click();
    await dock.locator(`button[title='${kind}']`).click();
    await expect(dock).toBeHidden();
  }
  await expect(page.locator(".react-flow__node-shape")).toHaveCount(4);
  const savedKinds = await page.evaluate(() => {
    const all = window.__cvStore("cv-shapes") ?? {};
    return Object.values(all.main ?? {}).map((shape: any) => shape.kind).sort();
  });
  expect(savedKinds).toEqual(["diamond", "ellipse", "rect", "sticky"]);
});

test("Tools Panel summaries toggle exposes state and persists after reload", async ({ page }) => {
  await boot(page);
  await page.evaluate(() => localStorage.setItem("cv-panel-summaries", "false"));
  await page.reload();

  const openTools = async () => {
    await page.locator("button[title^='Tools —']").click();
    return page.getByRole("dialog", { name: "Tools panel" });
  };

  let dock = await openTools();
  let summaries = dock.getByRole("button", { name: "Panel summaries" });
  await expect(summaries).toHaveAttribute("aria-pressed", "false");
  await summaries.click();
  await expect(dock.getByRole("button", { name: "Panel summaries" })).toHaveAttribute("aria-pressed", "true");

  await page.reload();
  dock = await openTools();
  summaries = dock.getByRole("button", { name: "Panel summaries" });
  await expect(summaries).toHaveAttribute("aria-pressed", "true");
  await summaries.click();
  await expect(summaries).toHaveAttribute("aria-pressed", "false");
});

test("Tools capture and documentation actions produce usable outputs", async ({ page }) => {
  const { repo } = await boot(page);

  // Canvas shot must export a real image rather than merely dismissing Tools.
  await page.locator("button[title^='Tools —']").click();
  let dock = page.getByRole("dialog", { name: "Tools panel" });
  const shotDownload = page.waitForEvent("download");
  await dock.getByRole("button", { name: "Canvas shot" }).click();
  const shot = await shotDownload;
  expect(shot.suggestedFilename()).toMatch(/^canvas-.*\.png$/);
  await expect(dock).toBeHidden();

  // Digest is backed by the live daemon and offers the documented copy,
  // PDF/artifact, memory, and dismiss actions.
  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Session digest" }).click();
  const digest = page.getByRole("dialog", { name: "Session digest" });
  await expect(digest).toBeVisible({ timeout: 10_000 });
  const digestDialog = digest;
  await expect(digestDialog.locator("pre")).toContainText("# Session digest");
  await expect(digestDialog.getByRole("button", { name: "copy" })).toBeVisible();
  const pdfDownload = page.waitForEvent("download");
  await digestDialog.getByRole("button", { name: "→ PDF" }).click();
  expect((await pdfDownload).suggestedFilename()).toMatch(/\.pdf$/);
  await digestDialog.getByRole("button", { name: "→ board memory" }).click();
  await expect(page.getByRole("dialog", { name: "Session digest" })).toHaveCount(0);

  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Memory to canvas" }).click();
  const memory = page.locator(".react-flow__node-panel [data-panel='memory']").first();
  await memory.getByRole("button", { name: "memory.md" }).click();
  await expect(memory.getByPlaceholder(/Shared project notes injected as CANVAS_MEMORY/)).toHaveValue(/# Session digest/);
  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const artifacts = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(artifacts).toBeVisible();
  await expect(artifacts.getByText("PDF — Session digest", { exact: true })).toBeVisible({ timeout: 10_000 });

  // Studio doc is generated from the configured repository and downloads as
  // Markdown, with the repo dossier's expected sections.
  await page.locator("button[title^='Tools —']").click();
  dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Studio doc" }).click();
  const studioTitle = page.getByText("studio doc", { exact: true });
  await expect(studioTitle).toBeVisible({ timeout: 10_000 });
  const studioDialog = page.locator(".glass").filter({ has: studioTitle }).last();
  await expect(studioDialog.locator("pre")).toContainText("# Studio — repo dossier");
  await expect(studioDialog.locator("pre")).toContainText("## Tree");
  await expect(studioDialog.locator("pre")).toContainText(repo.split("/").at(-1)!);
  const mdDownload = page.waitForEvent("download");
  await studioDialog.getByRole("button", { name: "▤ .md" }).click();
  expect((await mdDownload).suggestedFilename()).toMatch(/^studio-.*\.md$/);
  await studioDialog.getByRole("button").last().click();
  await expect(studioTitle).toHaveCount(0);
});

test("Tools creates an Orchestrator and Team builder spawns a configured shell member", async ({ page }) => {
  await boot(page);

  const openTools = async () => {
    await page.locator("button[title^='Tools —']").click();
    return page.getByRole("dialog", { name: "Tools panel" });
  };

  let dock = await openTools();
  await dock.getByRole("button", { name: "New orchestrator" }).click();
  await expect(page.locator(".react-flow__node[data-id^='orch-']")).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => Object.keys(window.__cvStore("canvas:orchestrators") ?? {}).length)).toBe(1);

  dock = await openTools();
  await dock.getByRole("button", { name: "Team builder" }).click();
  const team = page.getByRole("dialog", { name: "Team builder" });
  await expect(team).toBeVisible();
  const spawn = team.getByRole("button", { name: "Spawn" });
  await expect(spawn).toBeDisabled();
  await team.getByRole("combobox", { name: "CLI for every member" }).selectOption("bash");
  await team.getByRole("button", { name: "Add one Frontend" }).click();
  await expect(team.getByRole("button", { name: "Spawn 1" })).toBeEnabled();
  await team.getByRole("button", { name: "Remove one Frontend" }).click();
  await expect(team.getByRole("button", { name: "Spawn" })).toBeDisabled();
  await team.getByRole("button", { name: "Add one Frontend" }).click();
  await team.getByRole("button", { name: "Spawn 1" }).click();

  const member = page.locator(".agent-card").filter({ hasText: "frontend-1" });
  await expect(member).toBeVisible({ timeout: 10_000 });
  await expect(member.getByTestId("agent-card-cli")).toContainText("Terminal");
  await expect(team).toHaveCount(0);
});

test("Pencil and Region shot modes have working visible and Escape exits", async ({ page }) => {
  const { port } = stack();
  await page.goto(`http://127.0.0.1:${port}/`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });

  const openTools = async () => {
    await page.locator("button[title^='Tools —']").click();
    return page.getByRole("dialog", { name: "Tools panel" });
  };

  const tools = await openTools();
  await tools.getByRole("button", { name: "Pencil markups" }).click();
  await expect(page.getByTestId("pencil-overlay")).toBeVisible();
  await expect(page.getByRole("button", { name: /Turn off pencil/ })).toBeVisible();
  await page.getByRole("button", { name: /Turn off pencil/ }).click();
  await expect(page.getByTestId("pencil-overlay")).toHaveCount(0);

  const toolsAgain = await openTools();
  await toolsAgain.getByRole("button", { name: "Pencil markups" }).click();
  await expect(page.getByTestId("pencil-overlay")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("pencil-overlay")).toHaveCount(0);

  const toolsForRegion = await openTools();
  await toolsForRegion.getByRole("button", { name: "Region shot" }).click();
  await expect(page.getByTestId("region-shot-overlay")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("region-shot-overlay")).toHaveCount(0);
});

test("Tools creates every supported shape", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  for (const kind of ["ellipse", "diamond", "sticky"] as const) {
    await dock.getByRole("button", { name: "Add shape" }).click();
    await dock.locator(`button[title='${kind}']`).click();
    await expect.poll(() => page.evaluate((expected) => {
      const all = window.__cvStore("cv-shapes") ?? {};
      return Object.values(all.main ?? {}).filter((shape: any) => shape.kind === expected).length;
    }, kind)).toBe(1);
    await page.locator("button[title^='Tools —']").click();
  }
});

test("Team Builder has named controls and spawns the selected role", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Team builder" }).click();

  const team = page.locator(".glass-panel").filter({ hasText: "Team builder" }).last();
  await expect(team).toBeVisible();
  await expect(team.getByRole("button", { name: "Close Team builder" })).toBeVisible();
  await expect(team.getByRole("button", { name: "Decrease General count" })).toBeVisible();
  const spawn = team.getByRole("button", { name: "Spawn", exact: true });
  await expect(spawn).toBeDisabled();
  await team.getByRole("button", { name: "Increase General count" }).click();
  const spawnOne = team.getByRole("button", { name: "Spawn 1", exact: true });
  await expect(spawnOne).toBeEnabled();
  await spawnOne.click();

  await expect(team).toHaveCount(0);
  const card = page.locator(".agent-card").filter({ hasText: "general-1" }).first();
  await expect(card).toBeVisible({ timeout: 12_000 });
});

test("Pause all and Resume all return process outcomes without error notices", async ({ page }) => {
  const { port, token } = await boot(page);
  await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
  await expect(page.locator(".agent-card").first()).toBeVisible({ timeout: 8_000 });
  const agentId = await page.locator(".agent-card").first().evaluate((el) =>
    el.closest(".react-flow__node")?.getAttribute("data-id"),
  );
  expect(agentId).toBeTruthy();

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  const frames: any[] = [];
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      try { frames.push(JSON.parse(event.data)); } catch { /* binary or partial */ }
    }
  });
  await new Promise<void>((resolve) => ws.addEventListener("open", () => resolve(), { once: true }));
  await new Promise<void>((resolve) => {
    const onMessage = (event: MessageEvent) => {
      if (typeof event.data !== "string") return;
      const msg = JSON.parse(event.data);
      if (msg.type === "snapshot") { ws.removeEventListener("message", onMessage); resolve(); }
    };
    ws.addEventListener("message", onMessage);
  });
  ws.send(JSON.stringify({ cmd: "pause_all", board_id: "main" }));
  await expect.poll(() => frames.find((m) => m.type === "agent_processes_paused")?.count).toBeGreaterThan(0);
  expect(frames.some((m) => m.type === "error" && /paused/.test(m.message))).toBe(false);
  ws.send(JSON.stringify({ cmd: "resume_all", board_id: "main" }));
  await expect.poll(() => frames.find((m) => m.type === "agent_processes_resumed")?.count).toBeGreaterThan(0);
  expect(frames.some((m) => m.type === "error" && /paused|resumed/.test(m.message))).toBe(false);
  ws.close();
});

test("Canvas shot exports a PNG download", async ({ page }) => {
  await boot(page);
  await page.evaluate(() => localStorage.setItem("cv-panelnodes", JSON.stringify({ main: { "panel-inbox": { panel: "inbox", x: 120, y: 160, w: 460, h: 320 } } })));
  await page.reload();
  await expect(page.locator(".react-flow__node-panel > .glass-panel[data-panel='inbox']")).toBeVisible();
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  const download = page.waitForEvent("download");
  await dock.getByRole("button", { name: "Canvas shot" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^canvas-.*\.png$/);
  const png = readFileSync(await file.path());
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(png.readUInt32BE(16)).toBeGreaterThan(0);
  expect(png.readUInt32BE(20)).toBeGreaterThan(0);
});

test("Session digest and Studio doc render real daemon content", async ({ page }) => {
  await boot(page);
  await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
  await expect(page.locator(".agent-card").first()).toBeVisible({ timeout: 8_000 });
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Session digest" }).click();
  const digest = page.getByRole("dialog", { name: "Session digest" });
  await expect(digest).toBeVisible({ timeout: 8_000 });
  await expect(page.locator("pre").filter({ hasText: /Terminal.*—/ }).last()).toBeVisible();
  await digest.getByRole("button", { name: "Close session digest" }).click();
  await page.locator("button[title^='Tools —']").click();
  const studioReady = page.waitForResponse((response) => response.ok()).catch(() => null);
  await dock.getByRole("button", { name: "Studio doc" }).click();
  await studioReady;
  await expect(page.getByText("studio doc", { exact: true })).toBeVisible({ timeout: 8_000 });
  await expect(page.locator("pre").filter({ hasText: "README.md" })).toBeVisible();
});







test("Add to canvas closes Tools and mounts a live Inbox panel", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await expect(dock).toBeVisible();
  await dock.getByRole("button", { name: "Add Inbox to canvas" }).click();
  await expect(dock).toBeHidden();
  await expect(page.locator(".react-flow__node-panel [data-panel='inbox']").first()).toBeVisible();
});

test("Tools finds and restores the same minimized panel in either layout", async ({ page }) => {
  await boot(page);
  const tools = page.locator("button[title^='Tools —']");
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await tools.click();
  await dock.getByRole("button", { name: "Add Inbox to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel:has([data-panel=inbox])");
  await panel.click({ position: { x: 60, y: 14 } });
  await panel.getByRole("button", { name: "Minimize panel" }).click();
  await tools.click();
  await expect(dock.getByRole("button", { name: "Restore Inbox on canvas" })).toBeVisible();
  await dock.getByRole("button", { name: "Collapse Tools panel" }).click();
  await dock.getByRole("button", { name: "Inbox", exact: true, pressed: true }).click();
  await expect(panel.locator(".nodrag.nowheel")).toBeVisible();
  await tools.click();
  await dock.getByRole("button", { name: "Expand Tools panel" }).click();
  await dock.getByRole("button", { name: "Go to Inbox on canvas" }).click();
  await expect(panel).toHaveCount(1);
  await expect(dock).toBeHidden();
});

test("inbox opens wide enough above the minimap beside an overlay Command Center", async ({ page }) => {
  await boot(page);
  await page.setViewportSize({ width: 800, height: 800 });
  await page.getByRole("button", { name: "Toggle Command Center dock" }).click();
  await expect(page.getByTestId("command-dock")).toBeVisible();
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Inbox to canvas" }).click();
  const inbox = page.locator('.react-flow__node[data-id="panel-inbox"]');
  await expect(inbox).toBeVisible();
  const [panelWidth, overlapsDock, overlapsMinimap] = await page.evaluate(() => {
    const panel = document.querySelector('.react-flow__node[data-id="panel-inbox"]')!.getBoundingClientRect();
    const dock = document.querySelector('[data-testid="command-dock"]')!.getBoundingClientRect();
    const minimap = document.querySelector('.react-flow__minimap')!.getBoundingClientRect();
    const overlap = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    return [panel.width, overlap(panel, dock), overlap(panel, minimap)];
  });
  expect(panelWidth).toBeGreaterThanOrEqual(280);
  expect(overlapsDock).toBe(false);
  expect(overlapsMinimap).toBe(false);
});

test("dense panel openings use free viewport slots without covering each other", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await boot(page);
  const panels = [
    ["Inbox", "inbox"],
    ["Automations", "automations"],
    ["Loops", "loops"],
  ] as const;
  for (const [label, key] of panels) {
    await page.locator("button[title^='Tools —']").click();
    const dock = page.getByRole("dialog", { name: "Tools panel" });
    await expect(dock).toBeVisible();
    await dock.getByRole("button", { name: `Add ${label} to canvas` }).click();
    await expect(page.locator(`.react-flow__node-panel [data-panel='${key}']`).first()).toBeVisible();
  }
  const boxes: Record<string, NonNullable<Awaited<ReturnType<typeof settleNodeBox>>>> = {};
  for (const [, key] of panels) {
    const box = await settleNodeBox(page.locator(`.react-flow__node-panel:has([data-panel='${key}'])`).first());
    expect(box).not.toBeNull();
    boxes[key] = box!;
  }
  for (let i = 0; i < panels.length; i++) {
    for (let j = i + 1; j < panels.length; j++) {
      const a = boxes[panels[i][1]];
      const b = boxes[panels[j][1]];
      const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      expect(overlapX > 1 && overlapY > 1, `${panels[i][1]} and ${panels[j][1]} overlap: ${JSON.stringify({ a, b })}`).toBe(false);
    }
  }

  for (const chromeSelector of [".react-flow__minimap", ".cv-minimap-resize"]) {
    const chrome = await page.locator(chromeSelector).boundingBox();
    expect(chrome).not.toBeNull();
    for (const [, key] of panels) {
      const box = boxes[key];
      const overlapX = Math.min(box.x + box.width, chrome!.x + chrome!.width) - Math.max(box.x, chrome!.x);
      const overlapY = Math.min(box.y + box.height, chrome!.y + chrome!.height) - Math.max(box.y, chrome!.y);
      expect(overlapX > 1 && overlapY > 1, `${key} overlaps ${chromeSelector}`).toBe(false);
    }
  }
});

test("a crowded board shrinks a new panel into a clear slot instead of overlapping", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 859 });
  const { port, token } = await boot(page);
  const spawn = page.locator("button[title='Terminal — spawn a plain shell']").first();
  await spawn.click();
  await expect(page.locator(".agent-card")).toHaveCount(1);
  await spawn.click();
  await expect(page.locator(".agent-card")).toHaveCount(2);
  await spawn.click();
  await expect(page.locator(".agent-card")).toHaveCount(3);
  const agentIds = await page.evaluate(() =>
    [...document.querySelectorAll(".agent-card")].map((el) => el.closest(".react-flow__node")?.getAttribute("data-id")).filter((id): id is string => !!id),
  );
  expect(agentIds).toHaveLength(3);
  await moveNodes(port, token, [
    [agentIds[0], 98, 96],
    [agentIds[1], 646, 96],
    [agentIds[2], 98, 873],
  ]);
  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".agent-card")).toHaveCount(3);

  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Source Control to canvas" }).click();
  await expect(page.locator('.react-flow__node[data-id="panel-sc"]')).toBeVisible();
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith("cv-panelnodes")) continue;
      const panels = JSON.parse(localStorage.getItem(key) ?? "{}");
      for (const board of Object.keys(panels)) {
        if (panels[board]?.["panel-sc"]) {
          panels[board]["panel-sc"] = { ...panels[board]["panel-sc"], x: 451, y: 347, w: 340, h: 440 };
        }
      }
      localStorage.setItem(key, JSON.stringify(panels));
    }
  });
  await page.reload();
  await expect(page.locator('.react-flow__node[data-id="panel-sc"]')).toBeVisible({ timeout: 15_000 });

  await page.locator("button[title^='Tools —']").click();
  const toolsAgain = page.getByRole("dialog", { name: "Tools panel" });
  await toolsAgain.getByRole("button", { name: "Add Files to canvas" }).click();
  const files = page.locator('.react-flow__node[data-id="panel-files"]');
  await expect(files).toBeVisible();
  const result = await page.evaluate(() => {
    const rect = (selector: string) => [...document.querySelectorAll(selector)].map((el) => el.getBoundingClientRect());
    const overlap = (a: DOMRect, b: DOMRect) => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
    const files = rect('.react-flow__node[data-id="panel-files"]')[0];
    const obstacles = [
      ...rect('.react-flow__node[data-id="panel-sc"]'),
      ...rect('.agent-card'),
      ...rect('.react-flow__minimap'),
    ];
    return {
      width: files.width,
      height: files.height,
      overlaps: obstacles.filter((other) => overlap(files, other)).length,
      files,
      obstacles,
    };
  });
  expect(result.overlaps, JSON.stringify(result)).toBe(0);
  expect(result.width < 420 || result.height < 480).toBe(true);
});

test("Memory panel saves and reloads shared repo context", async ({ page }) => {
  const { repo } = await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await expect(dock).toBeVisible();
  await dock.getByRole("button", { name: "Add Memory to canvas" }).click();
  const memory = page.locator(".react-flow__node-panel [data-panel='memory']").first();
  await expect(memory).toBeVisible();
  await memory.getByRole("button", { name: "memory.md" }).click();
  const editor = memory.getByPlaceholder(/Shared project notes injected as CANVAS_MEMORY/);
  const note = "# Canvas E2E memory\n\nKeep this repo's release PR reviewable.\n";
  await editor.fill(note);
  await memory.getByRole("button", { name: "save" }).click();
  await expect(memory.getByRole("status")).toHaveText("saved");
  await expect.poll(() => {
    try { return readFileSync(resolve(repo, ".canvas/memory.md"), "utf8"); } catch { return ""; }
  }).toBe(note);

  // A fresh panel read must display the file-backed value, not just the draft.
  await memory.locator("textarea").fill("temporary unsaved draft");
  await page.reload();
  const restoredPanel = page.locator(".react-flow__node-panel [data-panel='memory']").first();
  await restoredPanel.getByRole("button", { name: "memory.md" }).click();
  const restored = restoredPanel.locator("textarea").first();
  await expect(restored).toHaveValue(note, { timeout: 8_000 });
});

test("Memory panel keeps the draft when the daemon rejects a save", async ({ page }) => {
  const { repo } = await boot(page);
  const memoryPath = resolve(repo, ".canvas/memory.md");
  rmSync(memoryPath, { recursive: true, force: true });
  mkdirSync(memoryPath, { recursive: true });

  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Memory to canvas" }).click();
  const memory = page.locator(".react-flow__node-panel [data-panel='memory']").first();
  await memory.getByRole("button", { name: "memory.md" }).click();
  const editor = memory.getByPlaceholder(/Shared project notes injected as CANVAS_MEMORY/);
  const note = "Keep this draft after a failed write.";
  await editor.fill(note);
  await memory.getByRole("button", { name: "save" }).click();

  await expect(memory.getByRole("status")).toHaveText("not saved — retry");
  await expect(editor).toHaveValue(note);
  await expect(memory.getByRole("button", { name: "save" })).toBeEnabled();
});

test("typed memory cards persist by repo scope independently from memory.md", async ({ page }) => {
  const { repo, vault } = await boot(page);
  rmSync(resolve(repo, ".canvas/memory.md"), { recursive: true, force: true });
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Memory to canvas" }).click();
  const memory = page.locator(".react-flow__node-panel [data-panel='memory']").first();
  await memory.getByLabel("Memory category").selectOption("Gotchas");
  await memory.getByLabel("Optional title").fill("Release guard");
  await memory.getByLabel("Memory content").fill("Keep this change on a reviewable PR branch.");
  await memory.getByRole("button", { name: "save card" }).click();
  await expect(memory.getByRole("status")).toHaveText("saved");
  await expect(memory.getByText("Release guard", { exact: true })).toBeVisible();
  await memory.getByRole("button", { name: "Place on board" }).click();
  const placed = page.locator(".react-flow__node-shape").filter({ hasText: "Gotchas · Release guard" });
  await expect(placed).toBeVisible();
  await expect(placed.locator(".cv-memory-pin-body")).toHaveText("Keep this change on a reviewable PR branch.");
  expect(existsSync(resolve(repo, ".canvas/memory.md"))).toBe(false);

  await page.reload();
  const restored = page.locator(".react-flow__node-panel [data-panel='memory']").first();
  await expect(restored.getByText("Release guard", { exact: true })).toBeVisible({ timeout: 8_000 });
  await expect(restored.getByText("Keep this change on a reviewable PR branch.")).toBeVisible();
  const restoredPin = page.locator(".react-flow__node-shape").filter({ hasText: "Gotchas · Release guard" });
  await expect(restoredPin.locator(".cv-memory-pin-body")).toHaveText("Keep this change on a reviewable PR branch.");
  const restoredCard = restored.locator("article").filter({ hasText: "Release guard" });
  await restoredCard.getByRole("button", { name: "edit" }).click();
  await restored.getByLabel("Optional title").fill("Updated release guard");
  await restored.getByLabel("Memory content").fill("Updated in the memory panel; reflected live on the board.");
  await restored.getByRole("button", { name: "update card" }).click();
  await expect(restored.getByRole("status")).toHaveText("saved");
  const updatedPin = page.locator(".react-flow__node-shape").filter({ hasText: "Gotchas · Updated release guard" });
  await expect(updatedPin.locator(".cv-memory-pin-body")).toHaveText("Updated in the memory panel; reflected live on the board.");
  await restored.getByRole("button", { name: "Close panel" }).click();
  await updatedPin.getByRole("button", { name: "append this note to your Obsidian vault" }).click();
  await expect.poll(() => {
    try { return readFileSync(resolve(vault, "Canvas/Gotchas · Updated release guard.md"), "utf8"); } catch { return ""; }
  }, { timeout: 8_000 }).toContain("Updated in the memory panel; reflected live on the board.");
});

test("typed memory Push waits for confirmation before sending bytes to a connected CLI", async ({ page }) => {
  const ptyFrames: Buffer[] = [];
  page.on("websocket", (socket) => socket.on("framesent", (frame) => {
    if (typeof frame.payload !== "string") ptyFrames.push(Buffer.from(frame.payload));
  }));
  const { token } = await boot(page);
  const agentId = await page.evaluate(async (sessionToken) => new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(`ws://${location.host}/ws?token=${sessionToken}`);
    const timer = window.setTimeout(() => reject(new Error("timed out spawning the memory target")), 8_000);
    ws.onopen = () => ws.send(JSON.stringify({ cmd: "spawn_agent", name: "memory-cli", command: "claude", cwd: ".", permission: "auto" }));
    ws.onerror = () => reject(new Error("memory target websocket failed"));
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data);
      if (message.type === "spawned" && message.name === "memory-cli") {
        window.clearTimeout(timer); ws.close(); resolve(message.agent_id);
      } else if (message.type === "error") {
        window.clearTimeout(timer); ws.close(); reject(new Error(message.message));
      }
    };
  }), token);
  expect(agentId).toBeTruthy();
  await page.evaluate((id) => localStorage.setItem("canvas:orchestrators", JSON.stringify({
    "orch-memory-e2e": { name: "Memory team", board: "main", wired: [id] },
  })), agentId);
  await page.reload();
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Memory to canvas" }).click();
  const memory = page.locator(".react-flow__node-panel [data-panel='memory']").first();
  await expect(memory.locator("label").filter({ hasText: "Memory team · group (1)" })).toBeVisible();
  await memory.locator("label").filter({ hasText: "Memory team · group (1)" }).locator("input").check();
  const payload = `Push confirmation ${Date.now()}`;
  await memory.getByLabel("Optional title").fill("Push test");
  await memory.getByLabel("Memory content").fill(payload);
  await memory.getByRole("button", { name: "save card" }).click();
  await expect(memory.getByRole("status")).toHaveText("saved");
  const card = memory.locator("article").filter({ hasText: "Push test" });
  await expect(card.getByText("Connected: Memory team (1)")).toBeVisible();
  await card.getByRole("button", { name: "Place on board" }).click();
  await expect(page.locator('.react-flow__edge[data-id^="memory-"][data-id$="orch-memory-e2e"]')).toHaveCount(1, { timeout: 3_000 });
  await card.getByRole("button", { name: "Push" }).click();
  await expect(card.getByText(/Send this card once/)).toBeVisible();
  expect(ptyFrames.some((frame) => frame.toString("utf8").includes(payload))).toBe(false);
  await card.getByRole("button", { name: "confirm push" }).click();
  await expect.poll(() => ptyFrames.some((frame) => frame.toString("utf8").includes(payload))).toBe(true);
});

test("Add Obsidian to canvas closes Tools and mounts the live vault explorer", async ({ page }) => {
  const { vault } = await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await expect(dock).toBeVisible();
  await dock.getByRole("button", { name: "Add Obsidian to canvas" }).click();
  await expect(dock).toBeHidden();
  const vaultPanel = page.locator(".react-flow__node-panel [data-panel='vault']").first();
  await expect(vaultPanel).toBeVisible();
  await expect(vaultPanel.getByText("Vault Explorer")).toBeVisible();
  await expect(page.locator(".react-flow__node-panel").first()).toHaveCSS("width", /680px/);
  expect(vault).toContain("canvas-e2e-vault-");
});

test("vault row actions are keyboard-focusable buttons without opening the note", async ({ page }) => {
  const { vault } = stack();
  writeFileSync(resolve(vault, "keyboard-accessibility.md"), "# Keyboard accessibility\n");
  await boot(page);
  await addObsidianPanel(page);
  const panel = page.locator(".react-flow__node-panel [data-panel='vault']").first();
  const row = panel.locator(".vault-file").filter({ hasText: "keyboard-accessibility" }).first();
  await expect(row).toBeVisible({ timeout: 8_000 });
  const actions = row.locator(".vault-file-actions");
  await expect(actions).toHaveCSS("opacity", "0");

  const bookmark = row.getByRole("button", { name: "bookmark keyboard-accessibility.md" });
  await bookmark.focus();
  await expect(actions).toHaveCSS("opacity", "1");
  await page.keyboard.press("Enter");
  await expect(row.getByRole("button", { name: "unbookmark keyboard-accessibility.md" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Reading", exact: true })).toHaveCount(0);
});

test("vault attachment drops pace large frames and report each saved file", async ({ page }) => {
  const { vault } = await boot(page);
  await addObsidianPanel(page);
  const panel = page.locator(".react-flow__node-panel [data-panel='vault']").first();
  await expect(panel).toBeVisible();
  const names = ["e2e-large-attachment-a.bin", "e2e-large-attachment-b.bin"];
  for (const name of names) rmSync(resolve(vault, name), { force: true });

  await panel.getByTestId("vault-file-dropzone").evaluate((target, fileNames) => {
    const transfer = new DataTransfer();
    for (const name of fileNames) {
      transfer.items.add(new File([new Uint8Array(4 * 1024 * 1024).fill(0x5a)], name, { type: "application/octet-stream" }));
    }
    target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  }, names);

  await expect(page.getByText("2 attachments saved", { exact: false })).toBeVisible({ timeout: 20_000 });
  for (const name of names) {
    await expect.poll(() => existsSync(resolve(vault, name))).toBe(true);
    expect(readFileSync(resolve(vault, name)).byteLength).toBe(4 * 1024 * 1024);
  }
  await expect(page.getByTestId("daemon-status")).toHaveAttribute("aria-label", "Canvas daemon connected");
  for (const name of names) rmSync(resolve(vault, name), { force: true });
});

test("vault renders PDF, audio, and generic attachments through authenticated streaming", async ({ page }) => {
  const { vault } = stack();
  mkdirSync(resolve(vault, "assets"), { recursive: true });
  writeFileSync(resolve(vault, "assets/spec.pdf"), Buffer.from("%PDF-1.4\n%e2e-pdf\n"));
  writeFileSync(resolve(vault, "assets/voice.mp3"), Buffer.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0]));
  writeFileSync(resolve(vault, "assets/archive.zip"), Buffer.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]));
  writeFileSync(resolve(vault, "Attachment embeds.md"), [
    "# Attachment embeds",
    "",
    "![Spec](assets/spec.pdf)",
    "",
    "![[assets/voice.mp3]]",
    "",
    "![[assets/archive.zip]]",
    "",
  ].join("\n"));
  await boot(page);
  await addObsidianPanel(page);
  const explorer = page.locator(".react-flow__node-panel [data-panel='vault']").first();
  const row = explorer.locator(".vault-file").filter({ hasText: "Attachment embeds" });
  await expect(row).toBeVisible({ timeout: 8_000 });
  await row.click();
  const reader = page.locator(".react-flow__node-panel [data-panel='vault']").last();
  await expect(reader.locator("object[type='application/pdf']")).toHaveAttribute("data", /^blob:/, { timeout: 8_000 });
  await expect(reader.locator("audio")).toHaveAttribute("src", /^blob:/);
  await expect(reader.locator("a[download='archive.zip']")).toHaveAttribute("href", /^blob:/);

  await reader.getByRole("button", { name: "Graph" }).click();
  await expect(reader.locator("svg text").filter({ hasText: "voice.mp3" })).toHaveCount(0);
  await expect(reader.locator("svg text").filter({ hasText: "archive.zip" })).toHaveCount(0);

  const archiveRow = explorer.locator(".vault-file").filter({ hasText: "archive.zip" });
  await archiveRow.click();
  const closePreview = page.getByRole("button", { name: "Close attachment preview" });
  await expect(closePreview).toBeVisible({ timeout: 8_000 });
  const closeBox = await closePreview.boundingBox();
  const viewport = page.viewportSize();
  expect(closeBox).not.toBeNull();
  expect(closeBox!.x).toBeGreaterThanOrEqual(0);
  expect(closeBox!.x + closeBox!.width).toBeLessThanOrEqual(viewport!.width);
  expect(closeBox!.y).toBeGreaterThanOrEqual(0);
  expect(closeBox!.y + closeBox!.height).toBeLessThanOrEqual(viewport!.height);
  await closePreview.click();
  await expect(closePreview).toHaveCount(0);

  await archiveRow.click({ button: "right" });
  const openAttachment = page.getByRole("button", { name: "Open attachment" });
  await expect(openAttachment).toBeVisible();
  const menuBox = await openAttachment.boundingBox();
  expect(menuBox).not.toBeNull();
  expect(menuBox!.x).toBeGreaterThanOrEqual(0);
  expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(viewport!.width);
  expect(menuBox!.y).toBeGreaterThanOrEqual(0);
  expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(viewport!.height);
});

test("pinned Obsidian note edits and saves back to the real vault", async ({ page }) => {
  const { vault } = await boot(page);
  // The vault is shared by the whole run (one daemon) — a retry of this test
  // would otherwise read the half-saved content the previous attempt left
  // behind. Re-seed the note so every attempt starts from the same bytes.
  writeFileSync(resolve(vault, "Canvas E2E note.md"), "# Canvas E2E note\n\nOriginal vault text.\n");
  await addObsidianPanel(page);
  const explorer = page.locator(".react-flow__node-panel [data-panel='vault']").first();
  await expect(explorer).toBeVisible();
  // The pre-seeded vault file arrives over a daemon scan roundtrip — assert
  // it listed before clicking so a scan failure surfaces HERE (with the
  // panel state in the error context) instead of as an opaque test timeout
  // inside a bare click().
  const fileRow = explorer.locator(".vault-file").filter({ hasText: "Canvas E2E note" });
  await expect(fileRow).toBeVisible({ timeout: 10_000 });
  await fileRow.click();
  const reader = page.locator(".react-flow__node-panel [data-panel='vault']").filter({ hasText: "Canvas E2E note" }).last();
  await expect(reader.getByRole("button", { name: "Add to Board" })).toBeVisible();
  await reader.getByRole("button", { name: "Add to Board" }).click();
  const note = page.locator(".react-flow__node[data-id^='md-']");
  await expect(note).toBeVisible();
  const editButton = note.getByRole("button", { name: "Edit Canvas E2E note.md" });
  await expect(editButton).toBeVisible();
  await editButton.click();
  const editor = note.getByRole("textbox", { name: "Edit Canvas E2E note.md" });
  await expect(editor).toContainText("Original vault text.");
  await editor.fill("# Local draft\n\nThis draft must not overwrite Obsidian.\n");
  writeFileSync(resolve(vault, "Canvas E2E note.md"), "# External edit\n\nChanged in Obsidian.\n");
  await expect(note.getByRole("status")).toHaveText("CHANGED IN OBSIDIAN", { timeout: 8_000 });
  await expect(note.getByRole("button", { name: "Save" })).toBeDisabled();
  await note.getByRole("button", { name: "Reload" }).click();
  await editor.fill("# Canvas E2E note\n\nSaved from the live board window.\n");
  await note.getByRole("button", { name: "Save" }).click();
  await expect(note.getByText("Saved from the live board window.")).toBeVisible();
  await expect.poll(() => readFileSync(resolve(vault, "Canvas E2E note.md"), "utf8")).toContain("Saved from the live board window.");
});

test("Obsidian creates, opens, renames, and trashes a note from Files", async ({ page }) => {
  test.setTimeout(20_000);
  const { vault } = await boot(page);
  await addObsidianPanel(page);
  const panels = page.locator(".react-flow__node-panel [data-panel='vault']");
  const explorer = panels.first();
  await expect(explorer).toBeVisible();

  const noteName = `Vault-created-${Date.now()}`;
  await explorer.getByTitle("new note in this vault").click();
  await explorer.getByPlaceholder("folder/note name").fill(noteName);
  await explorer.getByRole("button", { name: "create", exact: true }).click();
  await expect.poll(() => {
    try { return readFileSync(resolve(vault, `${noteName}.md`), "utf8"); } catch { return ""; }
  }).toContain(`# ${noteName}`);

  const row = explorer.locator(".vault-file").filter({ hasText: noteName });
  await expect(row).toBeVisible({ timeout: 8_000 });
  await row.click();
  const reader = panels.last();
  await expect(reader.locator("span[title='click to rename / move (use folder/name)']")).toHaveText(noteName, { timeout: 5_000 });
  await expect(reader.locator("#vh-0")).toContainText(noteName);

  const title = reader.locator("span[title='click to rename / move (use folder/name)']");
  await expect(title).toBeVisible();
  const rename = reader.locator("input").first();
  // Opening the reader runs an animated fitView — a click measured during
  // the camera flight can land off the title and never engage rename mode.
  // Retry click→input-visible until the rename field actually appears.
  await expect(async () => {
    if (!(await rename.isVisible())) {
      await title.click({ timeout: 2_000 });
      await expect(rename).toBeVisible({ timeout: 2_000 });
    }
  }).toPass({ timeout: 10_000 });
  // Wait beyond the VaultPanel refresh cadence so a background poll cannot
  // detach the rename draft while the user is typing.
  await page.waitForTimeout(2_100);
  await rename.fill(`${noteName}-renamed`);
  // The board can re-render the secondary reader while the rename is being
  // committed. `fill()` leaves this input focused, so press Enter through
  // the page key path and wait on the protocol effect instead of resolving
  // the input locator again during the commit render.
  await page.keyboard.press("Enter");
  const renamedPath = `${noteName}-renamed.md`;
  await expect.poll(() => {
    try { return readFileSync(resolve(vault, renamedPath), "utf8"); } catch { return ""; }
  }, { timeout: 8_000 }).toContain(`# ${noteName}`);
  await expect.poll(() => existsSync(resolve(vault, `${noteName}.md`))).toBe(false);

  const renamedRow = explorer.locator(".vault-file").filter({ hasText: `${noteName}-renamed` });
  await expect(renamedRow).toBeVisible();
  await renamedRow.hover();
  const armDelete = renamedRow.getByTitle("delete this note (moves it to .trash)");
  await expect(armDelete).toBeVisible({ timeout: 2_000 });
  await armDelete.click({ timeout: 2_000 });
  const confirmDelete = renamedRow.getByTitle("click again to delete for real");
  await expect(confirmDelete).toBeVisible({ timeout: 2_000 });
  await confirmDelete.click({ timeout: 2_000 });
  await expect.poll(() => existsSync(resolve(vault, renamedPath))).toBe(false);
  await expect.poll(() => existsSync(resolve(vault, ".trash", renamedPath))).toBe(true);
});

test("Obsidian blur does not rename an untouched title containing punctuation", async ({ page }) => {
  const { vault } = stack();
  const original = "Projects: Q4.md";
  writeFileSync(resolve(vault, original), "# Keep this path\n");
  await boot(page);
  await addObsidianPanel(page);
  const panel = page.locator(".react-flow__node-panel [data-panel='vault']").first();
  const row = panel.locator(".vault-file").filter({ hasText: "Projects: Q4" });
  await row.click();
  const reader = page.locator(".react-flow__node-panel [data-panel='vault']").last();
  const title = reader.locator("span[title='click to rename / move (use folder/name)']");
  await expect(title).toHaveText("Projects: Q4");
  await title.click();
  const rename = reader.locator("input").first();
  await expect(rename).toBeVisible();
  // The input intentionally unmounts synchronously on blur. Dispatch blur on
  // the current element instead of asking Playwright to keep re-resolving a
  // locator that the expected state transition removes.
  await rename.evaluate((input: HTMLInputElement) => input.blur());
  await expect.poll(() => existsSync(resolve(vault, original))).toBe(true);
  await expect.poll(() => existsSync(resolve(vault, "Projects- Q4.md"))).toBe(false);
});

test("Obsidian reading tabs wrap inside the panel instead of clipping outline", async ({ page }) => {
  const { vault } = stack();
  writeFileSync(resolve(vault, "Tab wrap note.md"), "# Tab wrap note\n\n## Target section\n\nBody.\n");
  await boot(page);
  await addObsidianPanel(page);
  const explorer = page.locator(".react-flow__node-panel [data-panel='vault']").first();
  const row = explorer.locator(".vault-file").filter({ hasText: "Tab wrap note" });
  await expect(row).toBeVisible({ timeout: 8_000 });
  await row.click();
  const reader = page.locator(".react-flow__node-panel [data-panel='vault']").last();
  await expect(reader.locator("[id^='vh-']").filter({ hasText: "Target section" }).first()).toBeVisible();
  const readerBox = await reader.boundingBox();
  expect(readerBox).not.toBeNull();
  for (const name of ["Reading", "Source", "Split", "Graph"]) {
    const box = await reader.getByRole("button", { name, exact: true }).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(readerBox!.x - 1);
    expect(box!.x + box!.width).toBeLessThanOrEqual(readerBox!.x + readerBox!.width + 1);
  }
  const outline = await reader.getByTitle("Outline — jump to a heading (Obsidian's Outline panel)").boundingBox();
  expect(outline).not.toBeNull();
  expect(outline!.x).toBeGreaterThanOrEqual(readerBox!.x - 1);
  expect(outline!.x + outline!.width).toBeLessThanOrEqual(readerBox!.x + readerBox!.width + 1);
});

test("vault graphs scale inside narrow reading cards", async ({ page }) => {
  const { vault } = stack();
  for (const entry of readdirSync(vault)) rmSync(resolve(vault, entry), { recursive: true, force: true });
  writeFileSync(resolve(vault, "Canvas E2E note.md"), "# Canvas E2E note\n\nSee [[Linked note]].\n");
  writeFileSync(resolve(vault, "Linked note.md"), "# Linked note\n\nBacklink.\n");
  await page.setViewportSize({ width: 640, height: 800 });
  await boot(page);
  await addObsidianPanel(page);

  const panels = page.locator(".react-flow__node-panel [data-panel='vault']");
  const explorer = panels.first();
  await explorer.locator(".vault-file").filter({ hasText: "Canvas E2E note" }).first().click();
  const reader = panels.last();
  await reader.getByRole("button", { name: "Graph", exact: true }).click();

  const expectGraphInside = async (testId: string) => {
    const graph = reader.getByTestId(testId);
    await expect(graph).toBeVisible({ timeout: 8_000 });
    await expect.poll(async () => (await graph.boundingBox())?.width ?? 1000, { timeout: 5_000 }).toBeLessThan(500);
    const graphBox = await graph.boundingBox();
    const readerBox = await reader.boundingBox();
    expect(graphBox).toBeTruthy();
    expect(readerBox).toBeTruthy();
    expect(graphBox!.x).toBeGreaterThanOrEqual(readerBox!.x - 1);
    expect(graphBox!.x + graphBox!.width).toBeLessThanOrEqual(readerBox!.x + readerBox!.width + 1);
    expect(graphBox!.y).toBeGreaterThanOrEqual(readerBox!.y - 1);
    expect(graphBox!.y + graphBox!.height).toBeLessThanOrEqual(readerBox!.y + readerBox!.height + 1);
    const overflow = await graph.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
    expect(overflow.scrollHeight).toBeLessThanOrEqual(overflow.clientHeight + 1);
  };

  await expectGraphInside("vault-local-graph");
  await reader.getByTitle("whole-vault graph — every note and every [[link]] between them").click();
  await expectGraphInside("vault-global-graph");
});

test("vault graph remains reachable in a short compact panel", async ({ page }) => {
  const { vault } = stack();
  for (const entry of readdirSync(vault)) rmSync(resolve(vault, entry), { recursive: true, force: true });
  writeFileSync(resolve(vault, "Canvas E2E note.md"), "# Canvas E2E note\n\nSee [[Linked note]].\n");
  writeFileSync(resolve(vault, "Linked note.md"), "# Linked note\n\nBacklink.\n");
  await page.setViewportSize({ width: 640, height: 520 });
  await boot(page);
  await addObsidianPanel(page);

  const panels = page.locator(".react-flow__node-panel [data-panel='vault']");
  await panels.first().locator(".vault-file").filter({ hasText: "Canvas E2E note" }).first().click();
  const reader = panels.last();
  await reader.getByRole("button", { name: "Graph", exact: true }).click();
  const graph = reader.getByTestId("vault-local-graph");
  await expect(graph).toBeVisible({ timeout: 8_000 });
  await expect.poll(async () => (await graph.boundingBox())?.height ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(140);

  const scroll = await reader.evaluate((el) => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }));
  const overflow = scroll.scrollHeight - scroll.clientHeight;
  if (overflow > 8) {
    const before = await graph.boundingBox();
    await reader.evaluate((el, top) => { el.scrollTop = top; }, overflow);
    await expect.poll(async () => (await graph.boundingBox())?.y ?? 0, { timeout: 5_000 }).toBeLessThan(before!.y - 4);
  } else {
    const graphBox = await graph.boundingBox();
    const readerBox = await reader.boundingBox();
    expect(graphBox!.y + graphBox!.height).toBeLessThanOrEqual(readerBox!.y + readerBox!.height + 1);
  }
});

test("vault explorer collapses to a rail in narrow panels and reopens", async ({ page }) => {
  const { vault } = stack();
  for (const entry of readdirSync(vault)) rmSync(resolve(vault, entry), { recursive: true, force: true });
  writeFileSync(resolve(vault, "Canvas E2E note.md"), "# Canvas E2E note\n\nSee [[Linked note]].\n");
  writeFileSync(resolve(vault, "Linked note.md"), "# Linked note\n\nBacklink.\n");
  await page.setViewportSize({ width: 800, height: 700 });
  await boot(page);
  await addObsidianPanel(page);

  const panels = page.locator(".react-flow__node-panel [data-panel='vault']");
  const outer = panels.first();
  const panelNode = page.locator(".react-flow__node-panel").first();
  const panelId = await panelNode.getAttribute("data-id");
  expect(panelId).toBeTruthy();

  // Resize like a user: direct DOM widths are transient test manipulation and
  // React Flow correctly restores the controlled store width on the next render.
  await settleNodeBox(panelNode);
  await panelNode.click({ position: { x: 90, y: 18 } });
  await expect(panelNode).toHaveClass(/\bselected\b/);
  const grip = panelNode.locator(".react-flow__resize-control.line.right");
  const gripBox = await grip.boundingBox();
  expect(gripBox).toBeTruthy();
  await page.mouse.move(gripBox!.x + gripBox!.width / 2, gripBox!.y + gripBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(gripBox!.x + gripBox!.width / 2 - 250, gripBox!.y + gripBox!.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => page.evaluate((id) => (window.__cvStore("cv-panelnodes") ?? {}).main?.[id]?.w ?? 999, panelId), { timeout: 5_000 }).toBeLessThan(560);

  await outer.locator(".vault-file").filter({ hasText: "Canvas E2E note" }).first().click();

  const rail = outer.getByTestId("vault-explorer-collapsed");
  await expect(rail).toBeVisible({ timeout: 5_000 });
  await expect.poll(async () => (await rail.boundingBox())?.width ?? 0).toBeLessThanOrEqual(36);
  const reader = panels.last();
  await expect.poll(async () => (await reader.boundingBox())?.width ?? 0).toBeGreaterThan(240);
  await expect(reader).toContainText("Canvas E2E note");

  const tabBoxes = [];
  for (const name of ["Reading", "Source", "Split", "Graph", "Outline"]) {
    const tab = reader.getByRole("button", { name, exact: true });
    await expect(tab).toBeVisible();
    tabBoxes.push(await tab.boundingBox());
  }
  const tabTopDelta = Math.max(...tabBoxes.map((box) => box!.y)) - Math.min(...tabBoxes.map((box) => box!.y));
  expect(tabTopDelta).toBeLessThanOrEqual(2);

  await expect(reader.getByText(/\d+ characters/)).toHaveCount(0);
  const noteActions = outer.getByTitle("Note actions");
  await noteActions.click();
  await expect(outer.getByRole("menuitem", { name: "Pin to board" })).toBeVisible();
  await expect(outer.getByRole("menuitem", { name: "Spawn task" })).toBeVisible();
  await expect(outer.getByRole("menuitem", { name: "Export PDF" })).toBeVisible();
  const backlinksItem = outer.getByRole("menuitem", { name: /Show backlinks \(0\)/ });
  await expect(backlinksItem).toBeVisible();
  await expect(backlinksItem).toContainText("1 link");
  await backlinksItem.click();
  await expect(reader.getByText("Linked mentions", { exact: true })).toBeVisible();
  await noteActions.click();
  await expect(outer.getByRole("menuitem", { name: /Hide backlinks \(0\)/ })).toBeVisible();
  await noteActions.click();
  await expect(outer.getByRole("menuitem", { name: "Pin to board" })).toBeHidden();

  await outer.getByTitle("Show vault explorer").click();
  await expect(reader).toBeHidden();
  await expect.poll(async () => (await outer.locator("[data-panel='vault-explorer']").boundingBox())?.width ?? 0).toBeGreaterThan(240);
  await expect(outer.locator(".vault-file").filter({ hasText: "Linked note" }).first()).toBeVisible();
  const activeRow = outer.locator(".vault-file.vp-active").first();
  const activeActions = activeRow.locator(".vault-file-actions");
  await expect(activeActions).toHaveCSS("opacity", "0");
  await activeRow.hover();
  await expect(activeActions).toHaveCSS("opacity", "1");
  // Narrow rows reserve their right edge for hover actions; click the file
  // glyph/name area rather than the row center where those actions sit.
  await outer.locator(".vault-file").filter({ hasText: "Linked note" }).first().click({ position: { x: 24, y: 8 } });
  await expect(reader).toBeVisible();
  await expect(reader.locator("span[title='click to rename / move (use folder/name)']")).toHaveText("Linked note");
  await expect(rail).toBeVisible();
});

test("Obsidian reading tools support bookmarks, outline, graphs, backlinks, export, and board pinning", async ({ page }) => {
  const { vault } = stack();
  // The E2E stack shares one throwaway vault across tests. Start from a known
  // graph so the expected nodes and links do not depend on which tests ran first.
  for (const entry of readdirSync(vault)) rmSync(resolve(vault, entry), { recursive: true, force: true });
  writeFileSync(resolve(vault, "Canvas E2E note.md"), "# Canvas E2E note\n\n## Linked section\n\nSee [[Linked note]].\n");
  writeFileSync(resolve(vault, "Linked note.md"), "# Linked note\n\nMention Canvas E2E note here.\n");
  await boot(page);

  await addObsidianPanel(page);
  const panels = page.locator(".react-flow__node-panel [data-panel='vault']");
  const explorer = panels.first();
  const file = (name: string) => explorer.locator(".vault-file").filter({ hasText: name }).first();
  await expect(file("Canvas E2E note")).toBeVisible({ timeout: 8_000 });
  await expect(file("Linked note")).toBeVisible({ timeout: 8_000 });

  const primaryFile = file("Canvas E2E note");
  await primaryFile.hover();
  await primaryFile.getByTitle("bookmark — pin to the top").click();
  await expect(explorer.getByText("Bookmarks", { exact: true })).toBeVisible();
  await expect(explorer.getByRole("button", { name: "Canvas E2E note" }).first()).toBeVisible();
  await primaryFile.click();

  const reader = panels.last();
  await expect(reader.locator("[id^='vh-']").filter({ hasText: "Linked section" }).first()).toBeVisible();
  await reader.getByTitle("Outline — jump to a heading (Obsidian's Outline panel)").click();
  const outline = reader.getByRole("button", { name: "Linked section", exact: true });
  await expect(outline).toBeVisible();
  await outline.click();
  await expect(reader.locator("#vh-2")).toBeInViewport();

  await reader.getByRole("button", { name: "Graph", exact: true }).click();
  await expect(reader.locator("svg g[style*='cursor: pointer']")).toHaveCount(1);
  await reader.getByTitle("whole-vault graph — every note and every [[link]] between them").click();
  await expect(reader.getByText("2 notes · 1 links", { exact: true })).toBeVisible({ timeout: 8_000 });

  // Backlink/stat chrome belongs to the reading pane; graph uses that
  // vertical space for the graph itself.
  await reader.getByRole("button", { name: "Reading", exact: true }).click();
  await reader.getByTitle("Linked mentions — notes that link to this one").click();
  await expect(reader.getByRole("button", { name: "Linked note" })).toBeVisible({ timeout: 8_000 });
  await expect(reader.getByRole("button", { name: /Linked note:3.*Mention Canvas E2E note here/ })).toBeVisible();

  await reader.getByTitle("Export as PDF (saved to artifacts)").click();
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const artifactPanel = page.locator(".react-flow__node-panel:has([data-panel='artifacts'])").first();
  // The artifact library is shared across the E2E daemon, so retries can
  // leave another copy of the same exported PDF behind.
  await expect(artifactPanel.getByText("PDF — Canvas E2E note", { exact: true }).first()).toBeVisible({ timeout: 8_000 });
  // Window ordering is intentional now: the artifacts window stays above the
  // vault until it is closed or the vault is raised. Card chrome is hidden
  // until the window is active, so select the artifacts window before closing
  // it and driving the vault row actions underneath.
  await artifactPanel.click({ position: { x: 60, y: 16 } });
  await artifactPanel.getByTitle("Close panel").click();
  await expect(artifactPanel).toHaveCount(0);

  const linkedFile = file("Linked note");
  // Opening the row makes it the active vault file, which keeps its row
  // actions visible without depending on transient mouse hover state.
  await linkedFile.click();
  await expect(linkedFile.getByTitle("pin as live card on the board")).toBeVisible();
  await linkedFile.getByTitle("pin as live card on the board").click();
  await expect(page.locator(".react-flow__node[data-id^='md-']")).toBeVisible();
});




test("Add Artifacts to canvas closes Tools and mounts the interactive artifact library", async ({ page }) => {
  const { vault } = await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await expect(dock).toBeVisible();
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  await expect(dock).toBeHidden();
  const artifacts = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(artifacts).toBeVisible();
  const search = artifacts.getByPlaceholder("Search artifacts and board notes");
  await expect(search).toBeVisible();
  await expect(artifacts.getByRole("button", { name: "+ new" })).toBeVisible();

  const question = `Dex question ${Date.now()}`;
  await search.fill(question);
  await search.press("Enter");
  await expect(artifacts.getByText("No matches")).toBeVisible();
  await artifacts.getByRole("button", { name: "Ask Clave" }).click();
  await expect(page.locator(".react-flow__node-panel [data-panel='artifacts']")).toHaveCount(0);
  await expect(page.locator(".react-flow__node-panel [data-panel='thread']")).toContainText(question);
  // Return to the artifact panel to exercise creation and Add to Board too.
  await page.locator("button[title^='Tools —']").click();
  const reopenedDock = page.getByRole("dialog", { name: "Tools panel" });
  await reopenedDock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  await expect(reopenedDock).toBeHidden();
  const artifactPanel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  const reopenedSearch = artifactPanel.getByPlaceholder("Search artifacts and board notes");

  const title = `Canvas artifact ${Date.now()}`;
  const body = `artifact-body-${"x".repeat(400)}`;
  await artifactPanel.getByRole("button", { name: "+ new" }).click();
  await artifactPanel.getByPlaceholder("title").fill(title);
  await artifactPanel.getByPlaceholder("contents (optional)").fill(body);
  await artifactPanel.getByRole("button", { name: "create" }).click();
  // Creation is asynchronous through the live canvas daemon. Wait until its
  // snapshot reaches the library before filtering, or Enter can look like a
  // no-result Dex query and unmount the panel on a loaded runner.
  await expect(artifactPanel.getByText(title, { exact: true })).toBeVisible();
  // The artifact library is daemon-backed and shared across the whole e2e
  // run — retries of this test leave their created rows behind. An unscoped
  // "Add to Board" click then violates strict mode (or worse, silently pins
  // a previous attempt's artifact). Filter the library down to exactly this
  // artifact through the panel's own search before clicking its row action.
  await reopenedSearch.fill(title);
  await reopenedSearch.press("Enter");
  await expect(reopenedSearch).toBeVisible(); // matching results stay in the artifact library
  const addToBoard = artifactPanel.locator("button[title^='Add to Board']");
  await expect(addToBoard).toHaveCount(1);
  const vaultFile = resolve(vault, "Canvas", "Artifacts", `${title}.md`);
  await artifacts.locator("button[title^='save to your Obsidian vault']").click();
  await expect.poll(() => {
    try { return readFileSync(vaultFile, "utf8"); } catch { return ""; }
  }).toBe(`## ${title}\n\n${body}\n`);
  unlinkSync(vaultFile);
  await addToBoard.click();

  await expect(page.locator(".react-flow__node-panel [data-panel='artifacts']")).toHaveCount(0);
  const card = page.locator(".react-flow__node-shape").filter({ hasText: title });
  await expect(card).toBeVisible();
  await card.click({ position: { x: 80, y: 20 }, force: true });
  await expect(card.getByTestId("artifact-window-kind")).toHaveText("note");
  await expect(card.getByTestId("artifact-window-content")).toHaveText(body);
  await expect(card.getByRole("button", { name: "save this artifact window to your Obsidian vault" })).toBeVisible();
  // The vault-save toast stacks top-right over the card; dismiss it so the
  // pointer hit-test below reaches the resize zone, not the notification.
  await page.locator(".cv-toast-in").first().click().catch(() => {});
  await expect(page.locator(".cv-toast-in")).toHaveCount(0, { timeout: 8_000 });
  await expect(card.locator(".react-flow__resize-control.line.right")).toBeAttached();
  await expect(card.locator(".react-flow__resize-control.line.right")).toHaveCSS("opacity", "0");
  const shapeId = await card.getAttribute("data-id");
  expect(shapeId).toMatch(/^artifact-/);
  const saved = await page.evaluate((id) => (window.__cvStore("cv-shapes") ?? {}).main?.[id], shapeId);
  expect(saved).toMatchObject({ artifactId: expect.any(String), artifactKind: "note", title, text: body });
  const originalShape = await page.evaluate((id) => {
    const all = window.__cvStore("cv-shapes") ?? {};
    return all.main?.[id] ?? null;
  }, shapeId);
  const grip = card.locator(".react-flow__resize-control.line.right");
  const original = await card.boundingBox();
  const handle = await grip.boundingBox();
  expect(original).not.toBeNull();
  expect(handle).not.toBeNull();
  const handleIsHitTarget = await page.evaluate(({ x, y }) => {
    const target = document.elementFromPoint(x, y);
    return !!target?.closest(".react-flow__resize-control.line.right");
  }, { x: handle!.x + handle!.width / 2, y: handle!.y + handle!.height / 2 });
  expect(handleIsHitTarget, "the invisible right-edge resize zone must receive the pointer").toBe(true);
  await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + handle!.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle!.x + handle!.width / 2 + 50, handle!.y + handle!.height / 2, { steps: 6 });
  await page.mouse.up();
  const afterRightShape = await page.evaluate((id) => {
    const all = window.__cvStore("cv-shapes") ?? {};
    return all.main?.[id] ?? null;
  }, shapeId);
  await expect.poll(async () => page.evaluate((id) => {
    const all = window.__cvStore("cv-shapes") ?? {};
    return all.main?.[id]?.w ?? 0;
  }, shapeId)).toBeGreaterThan(originalShape.w + 20);
  await expect.poll(async () => (await card.boundingBox())?.width ?? 0).toBeGreaterThan(original!.width + 20);

  // Resizing from the corner should grow both dimensions while anchoring the
  // opposite (top-left) edge. The hit zone is invisible but still interactive.
  const afterRightEdge = await card.boundingBox();
  const corner = card.locator(".react-flow__resize-control.handle.bottom.right");
  await expect(corner).toHaveCSS("opacity", "0");
  const cornerBox = await corner.boundingBox();
  expect(afterRightEdge).not.toBeNull();
  expect(cornerBox).not.toBeNull();
  // The right-edge drag can move this newly pinned card past the viewport's
  // right edge. Fit the canvas before checking the corner so its invisible
  // hit area is actually on-screen; resizing the corner must then preserve
  // the new screen-space top-left, not its pre-fit position.
  await page.getByRole("button", { name: "Zoom to fit — frame the whole board" }).click();
  let fitSamples = 0;
  let previousFitRect = "";
  await expect.poll(async () => {
    const rect = await card.boundingBox();
    const current = rect ? `${rect.x.toFixed(1)}:${rect.y.toFixed(1)}:${rect.width.toFixed(1)}:${rect.height.toFixed(1)}` : "";
    fitSamples = current && current === previousFitRect ? fitSamples + 1 : 0;
    previousFitRect = current;
    return fitSamples;
  }, { intervals: [100, 100, 100, 100, 100], timeout: 3_000 }).toBeGreaterThanOrEqual(3);
  const cornerAnchor = await card.boundingBox();
  const fittedCornerBox = await corner.boundingBox();
  expect(cornerAnchor).not.toBeNull();
  expect(fittedCornerBox).not.toBeNull();
  const visibleCorner = await page.evaluate((id) => {
    const node = document.querySelector(`.react-flow__node-shape[data-id="${id}"]`);
    const zone = node?.querySelector(".react-flow__resize-control.handle.bottom.right");
    if (!zone) return false;
    const r = zone.getBoundingClientRect();
    return r.x + r.width / 2 >= 0 && r.x + r.width / 2 < innerWidth &&
      r.y + r.height / 2 >= 0 && r.y + r.height / 2 < innerHeight;
  }, shapeId);
  expect(visibleCorner, "the invisible bottom-right corner must be in the viewport before hit-testing").toBe(true);
  // Measure and hit-test in ONE evaluate: splitting them lets a React
  // re-render commit between the two CDP roundtrips and the point lands
  // where the corner zone was a frame ago — a pure measurement race.
  await expect.poll(async () => page.evaluate((id) => {
    const node = document.querySelector(`.react-flow__node-shape[data-id="${id}"]`);
    const zone = node?.querySelector(".react-flow__resize-control.handle.bottom.right");
    if (!zone) return false;
    const r = zone.getBoundingClientRect();
    const target = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return !!target?.closest(".react-flow__resize-control.handle.bottom.right");
  }, shapeId), { timeout: 4_000, message: "the invisible bottom-right corner zone must win over both edge zones" }).toBe(true);
  await page.mouse.move(fittedCornerBox!.x + fittedCornerBox!.width / 2, fittedCornerBox!.y + fittedCornerBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(fittedCornerBox!.x + fittedCornerBox!.width / 2 + 55, fittedCornerBox!.y + fittedCornerBox!.height / 2 + 45, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => page.evaluate((id) => {
    const all = window.__cvStore("cv-shapes") ?? {};
    return all.main?.[id]?.w ?? 0;
  }, shapeId)).toBeGreaterThan(afterRightShape.w + 30);
  await expect.poll(async () => page.evaluate((id) => {
    const all = window.__cvStore("cv-shapes") ?? {};
    return all.main?.[id]?.h ?? 0;
  }, shapeId)).toBeGreaterThan(afterRightShape.h + 30);
  const afterCorner = await card.boundingBox();
  expect(afterCorner).not.toBeNull();
  expect(Math.abs(afterCorner!.x - cornerAnchor!.x)).toBeLessThan(4);
  expect(Math.abs(afterCorner!.y - cornerAnchor!.y)).toBeLessThan(4);
  const savedShape = await page.evaluate((id) => {
    const all = window.__cvStore("cv-shapes") ?? {};
    return all.main?.[id] ?? null;
  }, shapeId);
  expect(savedShape.w).toBeGreaterThan(originalShape.w + 40);
  expect(savedShape.h).toBeGreaterThan(originalShape.h + 30);
  // The daemon is shared across the E2E run and may have several live PTYs;
  // wait for the app document, then let the node assertion verify restoration
  // instead of waiting for every embedded page and terminal to finish loading.
  await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
  const restoredCard = page.locator(`.react-flow__node-shape[data-id="${shapeId}"]`);
  await expect(restoredCard).toBeVisible();
  await expect(restoredCard.getByTestId("artifact-window-content")).toHaveText(body);
  await expect.poll(async () => restoredCard.evaluate((el) => Number.parseFloat(getComputedStyle(el).width))).toBe(savedShape.w);
  await expect.poll(async () => restoredCard.evaluate((el) => Number.parseFloat(getComputedStyle(el).height))).toBe(savedShape.h);
  const pinnedNote = resolve(vault, "Canvas", `${title}.md`);
  await restoredCard.locator("button[title^='save this artifact window to your Obsidian vault']").click();
  await expect.poll(() => {
    try { return readFileSync(pinnedNote, "utf8"); } catch { return ""; }
  }).toBe(`## ${title}\n\n${body}\n`);
  unlinkSync(pinnedNote);
});

test("Artifacts actions save to Obsidian, publish, download PDFs, and delete", async ({ page }) => {
  const { vault } = await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "+ new" }).click();
  const title = `Artifact PDF ${Date.now()}`;
  const body = `e2e artifact contents ${Date.now()}`;
  await panel.getByRole("combobox").selectOption("pdf");
  await panel.getByPlaceholder("title").fill(title);
  await panel.getByPlaceholder("contents (optional)").fill(body);
  await panel.getByRole("button", { name: "create" }).click();
  const heading = panel.getByText(title, { exact: true });
  await expect(heading).toBeVisible();
  const row = panel.locator("[data-artifact-row]", { hasText: title }).first();
  const obsidian = row.locator("button[title^='save to your Obsidian vault']");
  await obsidian.click();
  await expect.poll(() => {
    try { return readFileSync(resolve(vault, "Canvas", "Artifacts", `${title}.md`), "utf8"); }
    catch { return ""; }
  }).toContain(body);

  const publish = row.locator("button[title^='publish']");
  const shareResponse = page.waitForResponse((response) => response.url().endsWith("/api/share") && response.request().method() === "POST");
  await publish.click();
  const response = await shareResponse;
  if (!response.ok()) throw new Error(`Artifact share failed: ${response.status()} ${await response.text()}`);
  await expect(row.locator("button[title^='link copied']")).toBeVisible();
  await expect(page.getByText("Published link copied. It remains available while this app is running.")).toBeVisible();

  const pdfDownload = page.waitForEvent("download");
  await row.locator("button[title='download PDF again']").click();
  expect((await pdfDownload).suggestedFilename()).toMatch(/^Artifact-PDF-.*\.pdf$/);

  await row.locator("button[title='delete artifact']").click();
  await expect(heading).toBeHidden();
});

test("Artifacts surface a capacity rejection instead of silently failing", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "+ new" }).click();
  await panel.getByRole("combobox").selectOption("pdf");
  await panel.getByPlaceholder("title").fill("Capacity test artifact");
  await panel.getByPlaceholder("contents (optional)").fill("capacity test body");
  await panel.getByRole("button", { name: "create" }).click();
  const row = panel.locator("[data-artifact-row]", { hasText: "Capacity test artifact" }).first();
  await page.route("**/api/share", async (route) => route.fulfill({ status: 429, body: "share storage limit reached" }));
  await row.locator("button[title^='publish']").click();
  await expect(page.getByText(/Share capacity reached \(128 links \/ 64 MiB\)/)).toBeVisible();
});

test("Artifacts PDF menu exports each board document template and custom prompt", async ({ page }) => {
  await boot(page);

  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(panel).toBeVisible();

  const pdfMenu = panel.getByRole("button", { name: "⎙ pdf" });
  const templates = [
    { label: "Project overview" },
    { label: "Onboarding guide" },
    { label: "Architecture" },
  ];
  for (const template of templates) {
    await pdfMenu.click();
    const download = page.waitForEvent("download");
    await panel.getByRole("button", { name: new RegExp(template.label) }).click();
    const downloaded = await download;
    expect(downloaded.suggestedFilename()).toContain(template.label.replaceAll(" ", "-"));
    const pdfPath = await downloaded.path();
    expect(pdfPath).not.toBeNull();
    expect(readFileSync(pdfPath!).subarray(0, 8).toString()).toBe("%PDF-1.4");
    await expect(panel.getByRole("button", { name: "+ new" })).toBeVisible();
  }

  await pdfMenu.click();
  const question = `E2E custom PDF ${Date.now()}`;
  const ask = panel.getByPlaceholder("Ask for anything…");
  // Controlled input — retry the fill until the value sticks so the submit
  // doesn't read a momentarily-reverted empty field.
  await expect(async () => {
    await ask.fill(question);
    await expect(ask).toHaveValue(question);
  }).toPass();
  const customDownload = page.waitForEvent("download");
  await panel.getByTitle("Write a PDF about this from the board's state").click();
  const customFile = await customDownload;
  expect(customFile.suggestedFilename()).toContain(question.slice(0, 40).replaceAll(" ", "-"));
  const customPath = await customFile.path();
  expect(customPath).not.toBeNull();
  expect(readFileSync(customPath!).subarray(0, 8).toString()).toBe("%PDF-1.4");
  await expect(panel.getByRole("button", { name: "+ new" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "+ new" })).toBeVisible();
});

test("Artifacts draft stays with its canvas database across a Clave handoff and reload", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();

  const panel = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await panel.getByRole("button", { name: "+ new" }).click();
  const title = `Unsaved artifact ${Date.now()}`;
  const body = `private draft ${Date.now()}`;
  await panel.getByPlaceholder("title").fill(title);
  await panel.getByPlaceholder("contents (optional)").fill(body);

  const search = panel.getByPlaceholder("Search artifacts and board notes");
  await search.fill(`ask Clave ${Date.now()}`);
  await panel.getByRole("button", { name: "Ask Clave" }).click();
  await expect(panel.getByPlaceholder("title")).toHaveValue(title);
  await expect(panel.getByPlaceholder("contents (optional)")).toHaveValue(body);

  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  await page.locator("button[title^='Tools —']").click();
  const reopenedDock = page.getByRole("dialog", { name: "Tools panel" });
  await reopenedDock.getByRole("button", { name: "Go to Artifacts on canvas" }).click();
  const restored = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(restored.getByPlaceholder("title")).toHaveValue(title);
  await expect(restored.getByPlaceholder("contents (optional)")).toHaveValue(body);
  const draftKeys = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("cv-artifact-draft:")));
  expect(draftKeys).toHaveLength(1);
  expect(draftKeys[0]).toMatch(/^cv-artifact-draft:[^:]+:main$/);
});

test("web preview windows resize and keep their dimensions after reload", async ({ page }) => {
  await page.route("https://example.com/**", (route) => route.fulfill({
    status: 200,
    contentType: "text/html; charset=utf-8",
    body: "<!doctype html><html><body style='margin:0;background:#f5f1e8;color:#24211d;font:16px system-ui;padding:32px'><small>LIVE PREVIEW</small><h1>Canvas workspace</h1><p>A responsive web window beside your agents.</p><button>Preview action</button></body></html>",
  }));
  await boot(page);
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  if (!(await tools.isVisible())) await page.locator("button[title^='Tools —']").click({ timeout: 5_000 });
  await expect(tools).toBeVisible({ timeout: 5_000 });
  await tools.getByRole("button", { name: "Open a page" }).click({ timeout: 5_000 });
  const launcher = page.getByRole("dialog", { name: "Open a page" });
  const address = launcher.getByPlaceholder("address — example.com or localhost:3000");
  await address.fill("example.com", { timeout: 5_000 });
  await address.press("Enter", { timeout: 5_000 });

  const web = page.locator(".react-flow__node[data-id^='web-']").last();
  await expect(web).toBeVisible();
  await expect(web.frameLocator("iframe").getByText("Canvas workspace")).toBeVisible();
  const webId = await web.getAttribute("data-id");
  await web.click({ position: { x: 90, y: 18 } });
  const cornerHandles = web.locator(".react-flow__resize-control.handle");
  await expect(cornerHandles).toHaveCount(4);
  for (const handle of await cornerHandles.all()) await expect(handle).toHaveCSS("opacity", "0");
  const edgeZones = web.locator(".react-flow__resize-control.line");
  await expect(edgeZones).toHaveCount(4);
  for (const line of await edgeZones.all()) await expect(line).toHaveCSS("opacity", "0");
  const grip = web.locator(".react-flow__resize-control.line.bottom");
  await expect(grip).toBeAttached();
  // Opening a page requests a fitView; the invisible resize zones hug the
  // card edge, so the drag must wait for the viewport animation to settle —
  // same stability wait the artifact resize flow uses.
  let stableSamples = 0;
  let previousRect = "";
  await expect.poll(async () => {
    const rect = await web.boundingBox();
    const current = rect ? `${rect.x.toFixed(1)}:${rect.y.toFixed(1)}:${rect.width.toFixed(1)}:${rect.height.toFixed(1)}` : "";
    stableSamples = current && current === previousRect ? stableSamples + 1 : 0;
    previousRect = current;
    return stableSamples;
  }, { intervals: [100, 100, 100, 100, 100, 100], timeout: 3_000 }).toBeGreaterThanOrEqual(4);
  const original = await web.boundingBox();
  expect(original).not.toBeNull();
  const originalSize = await web.evaluate((el) => ({
    width: Number.parseFloat(getComputedStyle(el).width),
    height: Number.parseFloat(getComputedStyle(el).height),
  }));
  const dragInvisibleEdge = async (edge: "top" | "right" | "bottom" | "left", dx: number, dy: number, dimension: "width" | "height") => {
    const bounds = await web.boundingBox();
    expect(bounds).not.toBeNull();
    // Start three screen pixels inside the visible card boundary. Measuring
    // from the card (rather than the resize strip) prevents the test from
    // passing if a shifted strip silently leaves a dead band at the edge.
    const x = edge === "left"
      ? bounds!.x + 3
      : edge === "right"
        ? bounds!.x + bounds!.width - 3
        : bounds!.x + bounds!.width / 2;
    const y = edge === "top"
      ? bounds!.y + 3
      : edge === "bottom"
        ? bounds!.y + bounds!.height - 3
        : bounds!.y + bounds!.height / 2;
    const before = await web.boundingBox();
    expect(before).not.toBeNull();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => (await web.boundingBox())?.[dimension] ?? 0).toBeGreaterThan(before![dimension] + 25);
  };

  // All four invisible edge hit areas must resize the live web node. Drag
  // outward for top/left so xyflow grows from the opposite anchored edge.
  await dragInvisibleEdge("bottom", 0, 60, "height");
  await dragInvisibleEdge("top", 0, -45, "height");
  await dragInvisibleEdge("right", 55, 0, "width");
  await dragInvisibleEdge("left", -45, 0, "width");
  const savedHeight = await page.evaluate((id) => {
    const sizes = window.__cvStore("cv-webnodesizes") ?? {};
    return sizes[`main:${id}`]?.h ?? 0;
  }, webId);
  const savedWidth = await page.evaluate((id) => {
    const sizes = window.__cvStore("cv-webnodesizes") ?? {};
    return sizes[`main:${id}`]?.w ?? 0;
  }, webId);
  expect(savedHeight).toBeGreaterThan(originalSize.height + 25);
  expect(savedWidth).toBeGreaterThan(originalSize.width + 25);
  if (process.env.CANVAS_PREVIEW_PATH) {
    await page.screenshot({ path: process.env.CANVAS_PREVIEW_PATH, animations: "disabled" });
    const detail = await web.boundingBox();
    if (detail) {
      const x = Math.max(0, detail.x - 18);
      const y = Math.max(0, detail.y - 18);
      await page.screenshot({
        path: process.env.CANVAS_DETAIL_PATH ?? process.env.CANVAS_PREVIEW_PATH.replace(/\.png$/i, "-web-window.png"),
        clip: { x, y, width: Math.min(detail.width + 36, 1440 - x), height: Math.min(detail.height + 36, 900 - y) },
        animations: "disabled",
      });
    }
  }
  // The daemon is shared across the E2E run and may have several live PTYs;
  // wait for the app document, then let the node assertion verify restoration
  // instead of waiting for every embedded page and terminal to finish loading.
  await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
  const restored = page.locator(`.react-flow__node[data-id="${webId}"]`);
  await expect(restored).toBeVisible();
  // fitView changes screen-space dimensions on reload, so compare the node's
  // own CSS size with the persisted flow-space size rather than its bbox.
  await expect.poll(async () => restored.evaluate((el) => Number.parseFloat(getComputedStyle(el).height))).toBe(savedHeight);
  await expect.poll(async () => restored.evaluate((el) => Number.parseFloat(getComputedStyle(el).width))).toBe(savedWidth);
});

test("Add to canvas closes Tools even when the dock is pinned", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Pin Tools panel" }).click();
  await dock.getByRole("button", { name: "Add Automations to canvas" }).click();
  await expect(dock).toBeHidden();
  await expect(page.locator(".react-flow__node-panel [data-panel='automations']").first()).toBeVisible();
});

test("automation creation survives reload and can be deleted", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Automations to canvas" }).click();
  await expect(dock).toBeHidden();

  const panel = page.locator(".react-flow__node-panel [data-panel='automations']").first();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "+ new", exact: true }).click();
  const automationName = `E2E automation ${Date.now()}`;
  await panel.getByPlaceholder("name — e.g. nightly audit").fill(automationName);
  await panel.getByPlaceholder("prompt the agent receives on run").fill("Report the current repository branch and stop.");
  await panel.getByRole("button", { name: "save automation" }).click();
  await expect(panel.getByText(automationName, { exact: true })).toBeVisible();
  await expect(panel.getByText("Report the current repository branch and stop.", { exact: true })).toBeVisible();

  await page.reload();
  const restoredPanel = page.locator(".react-flow__node-panel [data-panel='automations']").first();
  await expect(restoredPanel).toBeVisible();
  const savedAutomation = restoredPanel.locator("div").filter({ hasText: automationName }).filter({ has: page.getByRole("button", { name: "delete" }) }).last();
  await expect(savedAutomation).toContainText("Report the current repository branch and stop.");
  await savedAutomation.getByRole("button", { name: "delete" }).click();
  await expect(restoredPanel.getByText(automationName, { exact: true })).toHaveCount(0);
});

test("loop creation, pause, resume, persistence, and delete work from the canvas panel", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Loops to canvas" }).click();
  await expect(dock).toBeHidden();

  const panel = page.locator(".react-flow__node-panel [data-panel='loops']").first();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "+ new", exact: true }).click();
  const instruction = `E2E loop ${Date.now()}: record status only`;
  await panel.getByPlaceholder("the instruction the agent receives").fill(instruction);
  await panel.getByRole("combobox").nth(1).selectOption("match");
  const pattern = `E2E_NEVER_MATCH_${Date.now()}`;
  await panel.getByPlaceholder('text to watch for — e.g. "FAILED" or "DO YOU WANT"').fill(pattern);
  await panel.getByRole("button", { name: "start loop" }).click();
  await expect(panel.getByText(instruction, { exact: true })).toBeVisible();
  await expect(panel).toContainText(`on "${pattern}"`);
  await expect(panel.getByRole("button", { name: "pause" })).toBeVisible();

  await panel.getByRole("button", { name: "pause" }).click();
  await expect(panel.getByRole("button", { name: "resume" })).toBeVisible();
  await panel.getByRole("button", { name: "resume" }).click();
  await expect(panel.getByRole("button", { name: "pause" })).toBeVisible();

  await page.reload();
  const restoredPanel = page.locator(".react-flow__node-panel [data-panel='loops']").first();
  await expect(restoredPanel.getByText(instruction, { exact: true })).toBeVisible();
  await restoredPanel.getByRole("button", { name: "delete" }).click();
  await expect(restoredPanel.getByText(instruction, { exact: true })).toHaveCount(0);
});

test("panel chrome minimizes, restores, and closes with accessible controls", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Inbox to canvas" }).click();
  const panel = page.locator(".react-flow__node-panel").filter({ has: page.locator("[data-panel='inbox']") }).first();
  await expect(panel).toBeVisible();
  // Panel chrome reveals once the card is selected — click first, then the
  // keyboard flow operates the now-visible controls.
  await panel.click({ position: { x: 60, y: 14 } });
  await expect(panel).toHaveClass(/selected/);
  // Selection reveals the chrome in the same task, but Chromium needs the
  // resulting style/layout frame before a freshly revealed button is reliably
  // focusable. Real users cannot beat that frame; fast automation can.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
  const minimize = panel.getByRole("button", { name: "Minimize panel" });
  await expect(minimize).toBeVisible();
  await minimize.press("Enter");
  await expect(panel.locator(".nodrag.nowheel")).toBeHidden();
  await panel.hover({ position: { x: 60, y: 14 } });
  const expand = panel.getByRole("button", { name: "Expand panel" });
  await expect(expand).toBeVisible();
  await expand.press("Enter");
  await expect(panel.locator(".nodrag.nowheel")).toBeVisible();
  const original = await panel.boundingBox();
  const maximize = panel.getByRole("button", { name: "Maximize panel" });
  await maximize.press("Enter");
  await expect(panel.getByRole("button", { name: "Restore panel size" })).toBeVisible();
  await expect.poll(async () => {
    const rect = await panel.boundingBox();
    return rect!.width * rect!.height;
  }).toBeGreaterThan(original!.width * original!.height * 2);
  const maximizedOverlaps = await page.evaluate(() => {
    const cardRect = document.querySelector(".react-flow__node-panel")?.getBoundingClientRect();
    if (!cardRect) return null;
    const overlap = (a: DOMRect, b: DOMRect) =>
      Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
      * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    return Object.fromEntries([
      ".cv-topbar-fuse",
      ".cv-left-rail > nav",
      ".cv-right-rail > nav",
      ".cv-bottom-dock-actions",
      ".cv-bottom-dock-dex-wrap",
      ".react-flow__controls",
      ".react-flow__minimap",
      ".cv-minimap-empty",
      ".cv-minimap-resize",
    ].map((selector) => [
      selector,
      Array.from(document.querySelectorAll<HTMLElement>(selector)).reduce((sum, el) => sum + overlap(cardRect, el.getBoundingClientRect()), 0),
    ]));
  });
  expect(maximizedOverlaps).toBeTruthy();
  for (const [selector, area] of Object.entries(maximizedOverlaps!)) {
    expect(area, `${selector} must stay clear of the maximized panel`).toBe(0);
  }
  const restore = panel.getByRole("button", { name: "Restore panel size" });
  await restore.press("Enter");
  await expect(panel.getByRole("button", { name: "Maximize panel" })).toBeVisible();
  await expect.poll(async () => {
    const rect = await panel.boundingBox();
    return Math.abs(rect!.width - original!.width) + Math.abs(rect!.height - original!.height);
  }).toBeLessThan(6);
  const restored = await panel.boundingBox();
  expect(Math.abs(restored!.width - original!.width)).toBeLessThan(3);
  expect(Math.abs(restored!.height - original!.height)).toBeLessThan(3);
  await panel.getByRole("button", { name: "Close panel" }).click();
  await expect(panel).toBeHidden();
});

test("compact maximize fills the safe area without collapsing width", async ({ page }) => {
  await page.setViewportSize({ width: 560, height: 700 });
  await boot(page);
  await page.locator("button[title='Settings']").click();
  const panel = page.locator(".react-flow__node-panel").first();
  await expect(panel).toBeVisible({ timeout: 8_000 });
  await panel.getByRole("button", { name: "Maximize panel" }).press("Enter");
  await expect(panel.getByRole("button", { name: "Restore panel size" })).toBeVisible();
  const geometry = await page.evaluate(() => {
    const cardRect = document.querySelector(".react-flow__node-panel")?.getBoundingClientRect();
    if (!cardRect) return null;
    const overlap = (a: DOMRect, b: DOMRect) =>
      Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
      * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    const overlaps = Object.fromEntries([
      ".cv-topbar-fuse",
      ".cv-left-rail > nav",
      ".cv-right-rail > nav",
      ".cv-bottom-dock-actions",
      ".cv-bottom-dock-dex-wrap",
    ].map((selector) => [
      selector,
      Array.from(document.querySelectorAll<HTMLElement>(selector)).reduce((sum, el) => sum + overlap(cardRect, el.getBoundingClientRect()), 0),
    ]));
    return { width: cardRect.width, overlaps };
  });
  expect(geometry).toBeTruthy();
  expect(geometry!.width).toBeGreaterThan(300);
  for (const [selector, area] of Object.entries(geometry!.overlaps)) {
    expect(area, `${selector} must stay clear of the compact maximized panel`).toBe(0);
  }
});

test("expanded Library does not squeeze maximized card controls away", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await boot(page);
  await page.getByRole("button", { name: "Expand Library" }).click();
  await page.locator("button[title='Settings']").click();
  const panel = page.locator(".react-flow__node-panel").first();
  await expect(panel).toBeVisible({ timeout: 8_000 });
  await panel.getByRole("button", { name: "Maximize panel" }).press("Enter");
  await expect(panel.getByRole("button", { name: "Restore panel size" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Expand Library" })).toBeVisible();
  await panel.getByRole("tab", { name: "Agents" }).click();
  await expect(panel.getByRole("tab", { name: "Agents" })).toHaveAttribute("aria-selected", "true");
  const card = await panel.boundingBox();
  expect(card).toBeTruthy();
  expect(card!.width).toBeGreaterThan(220);
  const railRight = await page.locator(".cv-left-rail > nav").first().evaluate((rail) => rail.getBoundingClientRect().right);
  expect(card!.x).toBeGreaterThanOrEqual(railRight + 9);
  const cornerOverlap = await panel.evaluate((cardElement) => {
    const corner = document.querySelector(".cv-left-rail-corner")!.getBoundingClientRect();
    const rect = cardElement.getBoundingClientRect();
    return Math.max(0, Math.min(corner.right, rect.right) - Math.max(corner.left, rect.left))
      * Math.max(0, Math.min(corner.bottom, rect.bottom) - Math.max(corner.top, rect.top));
  });
  expect(cornerOverlap).toBe(0);
  const close = panel.getByRole("button", { name: "Close panel" });
  await expect(close).toBeVisible();
  const closeHit = await close.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)?.closest("button") === button;
  });
  expect(closeHit).toBe(true);
});

test("bottom Files opens its own workspace browser while Code editor and Obsidian stay separate", async ({ page }) => {
  await boot(page);
  const filesButton = page.locator("button[title='Files — browse files in the current workspace']");
  await expect(filesButton).toBeVisible();
  await filesButton.click();
  await expect(page.locator(".react-flow__node-panel [data-panel='files']").first()).toBeVisible();
  await expect(page.locator(".react-flow__node-panel [data-panel='vault']")).toHaveCount(0);
  const toolsButton = page.locator("button[title^='Tools —']");
  await toolsButton.click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Obsidian to canvas" }).click();
  await expect(page.locator(".react-flow__node-panel [data-panel='vault']").first()).toBeVisible();
  await toolsButton.click();
  await expect(dock).toBeVisible();
  await expect(dock.getByRole("button", { name: "Go to Obsidian on canvas" })).toBeVisible();
  await page.locator("button[title='Code editor — open the workspace file tree and code viewer']").click();
  const codeEditor = page.locator(".react-flow__node-panel").filter({ has: page.locator("[data-panel='explorer']") });
  await expect(codeEditor).toHaveCount(1);
  await expect(codeEditor.getByText("Code Editor", { exact: true })).toBeVisible();
  await expect(codeEditor.locator("[data-panel='explorer']")).toBeVisible();
  await expect(page.locator(".react-flow__node-panel [data-panel='files']")).toHaveCount(1);
  await expect(page.getByLabel("1 open code editor")).toBeVisible();
});

test("Files first open places its window in the visible canvas after a large pan", async ({ page }) => {
  await boot(page);
  const start = { x: 940, y: 460 };
  const isPane = await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    return !!el?.closest(".react-flow__pane");
  }, start);
  expect(isPane).toBe(true);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(120, start.y, { steps: 8 });
  await page.mouse.up();

  await page.locator("button[title='Files — browse files in the current workspace']").click();
  const files = page.locator(".react-flow__node-panel [data-panel='files']").first();
  await expect(files).toBeVisible();
  const rect = await files.boundingBox();
  expect(rect).not.toBeNull();
  expect(rect!.x).toBeGreaterThanOrEqual(0);
  expect(rect!.x + rect!.width).toBeLessThanOrEqual(1280);
  expect(rect!.y).toBeGreaterThanOrEqual(0);
  expect(rect!.y + rect!.height).toBeLessThanOrEqual(720);

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(120, start.y, { steps: 8 });
  await page.mouse.up();
  await page.locator("button[title='Files — browse files in the current workspace']").click();
  await expect.poll(async () => {
    const focused = await files.boundingBox();
    return focused && focused.x >= 0 && focused.x + focused.width <= 1280
      && focused.y >= 0 && focused.y + focused.height <= 720;
  }).toBe(true);
});

test("bottom GitHub shortcut opens the connected repository pull requests panel", async ({ page }) => {
  await boot(page);
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.route("**/api/github/repos/canvas-e2e/sample/pulls?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        { number: 42, title: "Dock polish", state: "open", draft: false, user: { login: "fausto" }, head: { ref: "ui/dock" }, base: { ref: "main" }, updated_at: new Date().toISOString(), html_url: "https://github.com/canvas-e2e/sample/pull/42" },
      ]),
    });
  });
  const shortcut = page.getByRole("button", { name: "Pull requests" });
  await expect(shortcut).toBeVisible();
  const shortcutDock = await page.locator(".cv-bottom-dock-actions").boundingBox();
  const dex = await page.locator("[title^='Ask Clave']").boundingBox();
  expect(shortcutDock).not.toBeNull();
  expect(dex).not.toBeNull();
  expect(shortcutDock!.x + shortcutDock!.width).toBeLessThanOrEqual(dex!.x);
  await page.setViewportSize({ width: 490, height: 768 });
  const narrowDock = await page.locator(".cv-bottom-dock-actions").boundingBox();
  const narrowDex = await page.locator("[title^='Ask Clave']").boundingBox();
  const thread = await page.locator("button[title='Open the Clave thread']").boundingBox();
  expect(narrowDock).not.toBeNull();
  expect(narrowDex).not.toBeNull();
  expect(thread).not.toBeNull();
  expect(narrowDock!.x + narrowDock!.width).toBeLessThanOrEqual(narrowDex!.x);
  expect(narrowDex!.x).toBeGreaterThanOrEqual(0);
  expect(narrowDex!.x + narrowDex!.width).toBeLessThanOrEqual(490);
  expect(thread!.x + thread!.width).toBeLessThanOrEqual(490);
  await shortcut.click();
  const panel = page.locator(".react-flow__node-panel [data-panel='prs']").first();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Dock polish");
  await expect(panel).toContainText("#42");
});

test("Clave command input stays usable at 320px when speech recognition is available", async ({ page }) => {
  await page.addInitScript(() => {
    class MockSpeechRecognition {
      continuous = false;
      interimResults = false;
      onresult: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      start() {}
      stop() { this.onend?.(); }
    }
    Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: MockSpeechRecognition });
  });
  await boot(page);
  await page.setViewportSize({ width: 320, height: 700 });

  const dex = page.locator(".cv-bottom-dock-dex");
  const input = dex.getByRole("textbox", { name: "Ask Clave…" });
  const bounds = await dex.boundingBox();
  const inputBounds = await input.boundingBox();
  expect(bounds).not.toBeNull();
  expect(inputBounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320);
  expect(inputBounds!.width).toBeGreaterThanOrEqual(64);
  await expect(dex.getByRole("button", { name: /Dictate/ })).toBeVisible();
  await expect(dex.getByRole("button", { name: "Open the Clave thread" })).toBeVisible();
  await input.fill("check mobile input");
  await expect(input).toHaveValue("check mobile input");
});

test("bottom dock scales before the zoom rail can overlap it", async ({ page }) => {
  await boot(page);
  for (const width of [641, 683, 700, 701]) {
    await page.setViewportSize({ width, height: 768 });
    const geometry = await page.evaluate(() => {
      const zoom = document.querySelector("button[title='Zoom out']")?.closest("nav")?.getBoundingClientRect();
      const dex = document.querySelector(".cv-bottom-dock-dex")?.getBoundingClientRect();
      if (!zoom || !dex) return null;
      return {
        overlapX: Math.max(0, Math.min(zoom.right, dex.right) - Math.max(zoom.left, dex.left)),
        overlapY: Math.max(0, Math.min(zoom.bottom, dex.bottom) - Math.max(zoom.top, dex.top)),
      };
    });
    expect(geometry, `zoom rail missing at ${width}px`).not.toBeNull();
    await expect.poll(async () => {
      const current = await page.evaluate(() => {
        const zoom = document.querySelector("button[title='Zoom out']")?.closest("nav")?.getBoundingClientRect();
        const dex = document.querySelector(".cv-bottom-dock-dex")?.getBoundingClientRect();
        if (!zoom || !dex) return false;
        const overlapX = Math.max(0, Math.min(zoom.right, dex.right) - Math.max(zoom.left, dex.left));
        const overlapY = Math.max(0, Math.min(zoom.bottom, dex.bottom) - Math.max(zoom.top, dex.top));
        return overlapX === 0 || overlapY === 0;
      });
      return current;
    }, `zoom rail overlaps Ask Clave at ${width}px`).toBe(true);
  }
});

test("mobile bottom dock stays clear of the spawn and group control band", async ({ page }) => {
  await boot(page);
  await page.setViewportSize({ width: 490, height: 768 });
  const dock = page.locator(".cv-bottom-dock-actions");
  const dex = page.locator(".cv-bottom-dock-dex");
  const spawn = page.getByTestId("spawn-bar");
  const dockRect = await dock.boundingBox();
  const dexRect = await dex.boundingBox();
  const spawnRect = await spawn.boundingBox();
  expect(dockRect).not.toBeNull();
  expect(dexRect).not.toBeNull();
  expect(spawnRect).not.toBeNull();
  expect(dockRect!.x + dockRect!.width).toBeLessThanOrEqual(dexRect!.x);
  expect(spawnRect!.y + spawnRect!.height).toBeLessThanOrEqual(dexRect!.y + 1);
  const hitTargets = await page.evaluate(() => {
    const dock = document.querySelector(".cv-bottom-dock-actions")!.getBoundingClientRect();
    const dex = document.querySelector(".cv-bottom-dock-dex")!.getBoundingClientRect();
    return [
      document.elementFromPoint(dock.left + dock.width / 2, dock.top + dock.height / 2)?.closest(".cv-bottom-dock-actions") != null,
      document.elementFromPoint(dex.left + dex.width / 2, dex.top + dex.height / 2)?.closest(".cv-bottom-dock-dex") != null,
    ];
  });
  expect(hitTargets).toEqual([true, true]);

  await page.setViewportSize({ width: 320, height: 480 });
  const shortDock = await dock.boundingBox();
  const shortDex = await dex.boundingBox();
  const shortSpawn = await spawn.boundingBox();
  expect(shortDock).not.toBeNull();
  expect(shortDex).not.toBeNull();
  expect(shortSpawn).not.toBeNull();
  expect(shortDock!.y).toBeGreaterThanOrEqual(0);
  expect(shortSpawn!.y + shortSpawn!.height).toBeLessThanOrEqual(shortDex!.y + 1);
  expect(shortDex!.y + shortDex!.height).toBeLessThanOrEqual(480);
});

test("short landscape spawn choices stay clickable above the dock", async ({ page }) => {
  await boot(page);
  await page.setViewportSize({ width: 600, height: 375 });

  const spawn = page.getByTestId("spawn-bar");
  const newTask = page.getByRole("button", { name: "New task" });
  await newTask.click();
  await page.getByRole("button", { name: "Advanced spawn" }).click();
  const claude = spawn.getByRole("button", { name: "Claude Code" });
  const claudeBox = await claude.boundingBox();
  expect(claudeBox).not.toBeNull();
  expect(claudeBox!.y + claudeBox!.height).toBeLessThanOrEqual(375);
  await claude.click();
  await expect(claude).toHaveAttribute("title", /selected/);

});

test("bottom dock shortcut names remain overlays and targets do not move", async ({ page }) => {
  await boot(page);
  await page.setViewportSize({ width: 1024, height: 768 });
  const terminal = page.locator(".cv-bottom-dock-actions button[title^='Terminal']");
  const files = page.locator(".cv-bottom-dock-actions button[title^='Files']");
  const editor = page.locator(".cv-bottom-dock-actions button[title^='Code editor']");
  await terminal.scrollIntoViewIfNeeded();
  const buttons = [
    page.locator(".cv-bottom-dock-actions button[title^='New task']"),
    files,
    terminal,
    editor,
  ];
  const before = await Promise.all(buttons.map((button) => button.boundingBox()));
  expect(before.every(Boolean)).toBe(true);
  await expect(terminal).toHaveAttribute("title", "Terminal — spawn a plain shell");
  await expect(terminal).toHaveAttribute("aria-label", "Terminal");
  await expect(terminal).toHaveCSS("width", "32px");
  await expect(terminal.locator(".cv-bottom-dock-label")).toBeHidden();
  const terminalTooltip = terminal.locator(".cv-dock-tooltip");
  await expect(terminalTooltip).toHaveText("Terminal — spawn a plain shell");
  await expect(terminalTooltip).toBeHidden();
  await terminal.hover();
  await expect(terminalTooltip).toBeVisible();
  await expect(terminalTooltip).toHaveCSS("position", "absolute");
  for (const button of [files, editor]) {
    await button.hover();
    await expect(button.locator(".cv-dock-tooltip")).toHaveText(button === files
      ? "Files — browse files in the current workspace"
      : "Code editor — open the workspace file tree and code viewer");
    await expect(button.locator(".cv-dock-tooltip")).toBeVisible();
    await expect(button.locator(".cv-bottom-dock-label")).toBeHidden();
    await expect(button).toHaveCSS("width", "32px");
  }
  await files.hover();
  const after = await Promise.all(buttons.map((button) => button.boundingBox()));
  for (let i = 0; i < before.length; i++) {
    expect(after[i]!.x).toBeCloseTo(before[i]!.x, 1);
    expect(after[i]!.width).toBe(before[i]!.width);
  }
  await page.mouse.move(0, 0);
  await terminal.focus();
  await page.keyboard.press("Tab");
  const keyboardTarget = page.locator(".cv-bottom-dock-actions > button:focus-visible");
  await expect(keyboardTarget).toBeVisible();
  await expect(keyboardTarget).toHaveAttribute("title", /Code editor/);
  const filesBox = await files.boundingBox();
  await page.mouse.move(filesBox!.x + filesBox!.width / 2, filesBox!.y + filesBox!.height / 2);
  await expect(files).toBeVisible();
  await expect(files).toHaveAttribute("aria-label", "Files");
  await expect(files.locator(".cv-bottom-dock-label")).toBeHidden();
  await files.click();
  await expect(page.locator(".react-flow__node-panel [data-panel='files']").first()).toBeVisible();

  const editorBox = await editor.boundingBox();
  const terminalBox = await terminal.boundingBox();
  await page.mouse.move(editorBox!.x + editorBox!.width / 2, editorBox!.y + editorBox!.height / 2, { steps: 10 });
  await expect(editor.locator(".cv-bottom-dock-label")).toBeHidden();
  await expect(editor.locator(".cv-dock-tooltip")).toBeVisible();
  const editorHover = await editor.boundingBox();
  expect(editorHover!.width).toBe(editorBox!.width);
  await page.mouse.move(terminalBox!.x + terminalBox!.width / 2, terminalBox!.y + terminalBox!.height / 2, { steps: 10 });
  await expect(terminal).toBeVisible();
  await expect(terminalTooltip).toBeVisible();
  const terminalHover = await terminal.boundingBox();
  expect(terminalHover!.width).toBe(terminalBox!.width);
  const filesAfterTraversal = await files.boundingBox();
  expect(filesAfterTraversal).not.toBeNull();
  expect(Math.abs(filesAfterTraversal!.x - filesBox!.x)).toBeLessThan(0.5);
  expect(filesAfterTraversal!.width).toBe(filesBox!.width);
  await page.mouse.move(filesBox!.x + filesBox!.width / 2, filesBox!.y + filesBox!.height / 2, { steps: 8 });
  await expect(files.locator(".cv-dock-tooltip")).toBeVisible();
  await expect(files.locator(".cv-dock-tooltip")).toHaveText("Files — browse files in the current workspace");
  const filesHover = await files.boundingBox();
  expect(filesHover!.x).toBeCloseTo(filesBox!.x, 1);
  expect(filesHover!.width).toBe(filesBox!.width);
  await terminal.click();
  await expect(page.locator(".agent-card").last()).toBeVisible({ timeout: 8_000 });
  await page.locator(".react-flow__pane").first().hover({ position: { x: 200, y: 200 } });
  await expect(terminal.locator(".cv-bottom-dock-label")).toBeHidden();
});

test("double-click empty canvas opens the spawn chooser (spawn-at-click)", async ({ page }) => {
  await boot(page);
  const pane = page.locator(".react-flow__pane").first();
  const bounds = await pane.boundingBox();
  const nodeBoxes = await Promise.all((await page.locator(".react-flow__node").all()).map((n) => n.boundingBox()));
  const candidates = [
    [0.78, 0.78], [0.78, 0.58], [0.62, 0.78], [0.38, 0.78], [0.78, 0.35],
    [0.58, 0.58], [0.38, 0.58], [0.62, 0.35], [0.38, 0.35], [0.5, 0.78],
  ];
  const point = candidates.map(([rx, ry]) => ({ x: bounds!.x + bounds!.width * rx, y: bounds!.y + bounds!.height * ry }))
    .find((p) => !nodeBoxes.some((b) => b && p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height));
  expect(point, "find an unobstructed point on the canvas").toBeTruthy();
  await page.mouse.dblclick(point!.x, point!.y);
  await expect(page.getByTestId("spawn-bar").getByText("Spawn an agent", { exact: true })).toBeVisible({ timeout: 8_000 });
});

test("panel card drags to a new position", async ({ page }) => {
  await boot(page);
  await page.locator("button[title*='your real vault']").first().click();
  const node = page.locator(".react-flow__node-panel").first();
  await expect(node).toBeVisible({ timeout: 8_000 });
  // Wait out the spawn/focus fitView animation before grabbing the header —
  // a box measured mid-flight is stale by the time the pointer lands.
  const before = await settleNodeBox(node);
  // Drag by the panel header/chrome area (top strip of the card).
  const box = before!;
  await page.mouse.move(box.x + box.width / 2, box.y + 12);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 140, box.y + 100, { steps: 12 });
  await expect(node).toHaveClass(/dragging/);
  const grabAnimation = await node.evaluate((el) => getComputedStyle(el.firstElementChild as Element).animationName);
  expect(grabAnimation).toBe("cv-node-pickup");
  await page.mouse.up();
  await expect(node).not.toHaveClass(/dragging/);
  await expect.poll(async () => {
    const rect = await node.boundingBox();
    return rect && Math.abs(rect.x - before!.x) > 40;
  }).toBe(true);
  const after = await node.boundingBox();
  expect(Math.abs(after!.x - before!.x)).toBeGreaterThan(40);

  await page.emulateMedia({ reducedMotion: "reduce" });
  // Re-measure after the drop sync AND the media change: the card can still
  // be gliding into place, and the same stale-box miss flakes here.
  const settled = await settleNodeBox(node);
  await page.mouse.move(settled!.x + settled!.width / 2, settled!.y + 12);
  await page.mouse.down();
  await page.mouse.move(settled!.x + settled!.width / 2 + 80, settled!.y + 60, { steps: 6 });
  await expect(node).toHaveClass(/dragging/);
  const reducedMotionAnimation = await node.evaluate((el) => getComputedStyle(el.firstElementChild as Element).animationName);
  expect(reducedMotionAnimation).toBe("none");
  await page.mouse.up();
});

test("alignment snap aligns card edges only when enabled and survives reload", async ({ page }) => {
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Inbox to canvas" }).click();
  await expect(dock).toBeHidden();
  const inbox = page.locator('.react-flow__node[data-id="panel-inbox"]');
  await expect(inbox).toBeVisible();
  const inboxStart = await inbox.boundingBox();
  expect(inboxStart).not.toBeNull();
  // Place the target where its title bar does not overlap Obsidian's.
  await page.mouse.move(inboxStart!.x + inboxStart!.width / 2, inboxStart!.y + 12);
  await page.mouse.down();
  await page.mouse.move(inboxStart!.x + inboxStart!.width / 2 + 420, inboxStart!.y + 52, { steps: 12 });
  await page.mouse.up();
  await expect.poll(async () => (await inbox.boundingBox())!.x).toBeGreaterThan(inboxStart!.x + 350);
  await page.locator("button[title*='your real vault']").click();
  const vault = page.locator('.react-flow__node[data-id="panel-vault"]');
  await expect(vault).toBeVisible();

  await page.locator("button[title='Settings']").click();
  const settings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await settings.getByRole("tab", { name: "Canvas" }).click();
  const snap = settings.getByRole("button", { name: "Alignment snap off" });
  await expect(snap).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("cv-snap-align"))).not.toBe("true");
  const settingsNode = page.locator('.react-flow__node[data-id="panel-settings"]');
  const dismissSettings = async () => {
    await settingsNode.click({ position: { x: 90, y: 18 } });
    await expect(settingsNode).toHaveClass(/selected/);
    await settingsNode.locator("button[title='Close panel']").click();
    await expect(settingsNode).toHaveCount(0);
  };
  const dropVaultNearTop = async (gap: number) => {
    const source = await vault.boundingBox();
    const target = await inbox.boundingBox();
    expect(source).not.toBeNull();
    expect(target).not.toBeNull();
    const start = { x: source!.x + source!.width / 2, y: source!.y + 12 };
    const end = { x: start.x, y: start.y + target!.y - source!.y - gap };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    // Cross the drag threshold, then return to the same x so short alignment
    // corrections remain a real pointer drag.
    await page.mouse.move(start.x + 18, start.y, { steps: 3 });
    await page.mouse.move(start.x, start.y, { steps: 3 });
    await page.mouse.move(end.x, end.y, { steps: 8 });
    await page.mouse.up();
  };

  await dismissSettings();
  await dropVaultNearTop(2);
  await expect.poll(async () => {
    const a = await inbox.boundingBox();
    const b = await vault.boundingBox();
    return Math.abs(a!.y - b!.y);
  }).toBeGreaterThan(1);
  await expect.poll(async () => {
    const a = await inbox.boundingBox();
    const b = await vault.boundingBox();
    return Math.abs(a!.y - b!.y);
  }).toBeLessThan(5);

  await page.locator("button[title='Settings']").click();
  const enabledSettings = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await enabledSettings.getByRole("tab", { name: "Canvas" }).click();
  await enabledSettings.getByRole("button", { name: "Alignment snap off" }).click();
  await expect(enabledSettings.getByRole("button", { name: "Alignment snap on", pressed: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("cv-snap-align"))).toBe("true");
  await dismissSettings();

  await dropVaultNearTop(2);
  await expect.poll(async () => {
    const a = await inbox.boundingBox();
    const b = await vault.boundingBox();
    return Math.abs(a!.y - b!.y);
  }).toBeLessThan(3);

  await page.reload();
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 10_000 });
  await page.locator("button[title='Settings']").click();
  const restored = page.locator(".react-flow__node-panel [data-panel='settings']").first();
  await restored.getByRole("tab", { name: "Canvas" }).click();
  await expect(restored.getByRole("button", { name: "Alignment snap on", pressed: true })).toBeVisible();
});

test("gather pulls loose cards into a group", async ({ page }) => {
  await boot(page);
  // Add two windows from the library so this exercises the same mixed-panel
  // gather path users rely on; a single spawnable terminal can legitimately
  // be considered already grouped by fixture/workspace state.
  await page.locator("button[title^='Tools —']").click();
  const tools = page.getByRole("dialog", { name: "Tools panel" });
  await tools.getByRole("button", { name: "Add Inbox to canvas" }).click();
  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("dialog", { name: "Tools panel" }).getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const inboxId = await page.locator(".react-flow__node-panel").filter({ has: page.locator("[data-panel='inbox']") }).getAttribute("data-id");
  const artifactsId = await page.locator(".react-flow__node-panel").filter({ has: page.locator("[data-panel='artifacts']") }).getAttribute("data-id");
  expect(inboxId).toBeTruthy();
  expect(artifactsId).toBeTruthy();
  const readPositions = () => page.evaluate(() => (window.__cvStore("cv-panelnodes") ?? {}).main ?? {});
  const before = await readPositions();
  const beforeInbox = before[inboxId!];
  const beforeArtifacts = before[artifactsId!];

  // Gather must move real cards, create a containing group, and expose undo.
  // It is not enough for the button to avoid throwing or preserve node count.
  const undo = page.locator("button[title*='Undo grouping']").first();
  const canvasButtons = page.locator("button[title*='Gather']");
  await canvasButtons.first().click();
  await expect(undo).toBeVisible({ timeout: 5_000 });
  await expect(page.locator(".react-flow__node-shape")).toHaveCount(1);
  await expect.poll(async () => {
    const positions = await readPositions();
    return JSON.stringify([positions[inboxId!]?.x, positions[inboxId!]?.y, positions[artifactsId!]?.x, positions[artifactsId!]?.y]);
  }).not.toBe(JSON.stringify([beforeInbox.x, beforeInbox.y, beforeArtifacts.x, beforeArtifacts.y]));
  await undo.click();
  await expect(page.locator(".react-flow__node-shape")).toHaveCount(0);
  await expect.poll(async () => {
    const positions = await readPositions();
    return JSON.stringify([positions[inboxId!]?.x, positions[inboxId!]?.y, positions[artifactsId!]?.x, positions[artifactsId!]?.y]);
  }).toBe(JSON.stringify([beforeInbox.x, beforeInbox.y, beforeArtifacts.x, beforeArtifacts.y]));
});

test("panel card resizing from the top-left keeps the resized origin instead of snapping back", async ({ page }) => {
  await boot(page);
  await addObsidianPanel(page);
  const panelNode = page.locator(".react-flow__node-panel").first();
  await expect(panelNode).toBeVisible({ timeout: 8_000 });
  const panelId = await panelNode.getAttribute("data-id");
  expect(panelId).toBeTruthy();
  const beforeStore = await page.evaluate((id) => (window.__cvStore("cv-panelnodes") ?? {}).main?.[id], panelId);
  expect(beforeStore).toBeTruthy();

  // Select the card first — resize affordances are intentionally hidden until then.
  await panelNode.click({ position: { x: 90, y: 18 }, force: true });
  const grip = panelNode.locator(".react-flow__resize-control.handle.top.left");
  await expect(grip).toBeAttached();
  let stableSamples = 0;
  let previousRect = "";
  await expect.poll(async () => {
    const rect = await panelNode.boundingBox();
    const current = rect ? `${rect.x.toFixed(1)}:${rect.y.toFixed(1)}:${rect.width.toFixed(1)}:${rect.height.toFixed(1)}` : "";
    stableSamples = current && current === previousRect ? stableSamples + 1 : 0;
    previousRect = current;
    return stableSamples;
  }, { intervals: [100, 100, 100, 100, 100, 100], timeout: 3_000 }).toBeGreaterThanOrEqual(4);
  const beforeRect = await panelNode.boundingBox();
  const handle = await grip.boundingBox();
  expect(beforeRect).not.toBeNull();
  expect(handle).not.toBeNull();
  await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + handle!.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle!.x + handle!.width / 2 - 70, handle!.y + handle!.height / 2 - 45, { steps: 8 });
  await page.mouse.up();

  // The origin reported by xyflow must survive the store round-trip. Before
  // the fix the width/height changed but x/y stayed at the pre-resize value,
  // so the card visually snapped back and grew toward the bottom/right.
  await expect.poll(async () => page.evaluate((id) => (window.__cvStore("cv-panelnodes") ?? {}).main?.[id]?.x ?? 999999, panelId)).toBeLessThan(beforeStore.x - 20);
  await expect.poll(async () => page.evaluate((id) => (window.__cvStore("cv-panelnodes") ?? {}).main?.[id]?.y ?? 999999, panelId)).toBeLessThan(beforeStore.y - 12);
  await expect.poll(async () => page.evaluate((id) => (window.__cvStore("cv-panelnodes") ?? {}).main?.[id]?.w ?? 0, panelId)).toBeGreaterThan(beforeStore.w + 20);
  const afterRect = await panelNode.boundingBox();
  expect(afterRect).not.toBeNull();
  expect(afterRect!.x).toBeLessThan(beforeRect!.x - 20);
  expect(afterRect!.y).toBeLessThan(beforeRect!.y - 12);
});

test("Tools Pause all freezes every board PTY and Resume all continues them", async ({ page }) => {
  const { repo } = await boot(page);
  const markers = [resolve(repo, "pause-all-one.log"), resolve(repo, "pause-all-two.log")];
  markers.forEach((path) => writeFileSync(path, ""));

  for (let i = 0; i < markers.length; i++) {
    await page.locator("button[title='Terminal — spawn a plain shell']").first().click();
    const card = page.locator(".agent-card").nth(i);
    await expect(card).toBeVisible({ timeout: 8_000 });
    const steering = card.getByTestId("agent-steering-input");
    await steering.fill(`while true; do printf x >> '${markers[i]}'; sleep 0.05; done`);
    await steering.press("Enter");
    await expect.poll(() => statSync(markers[i]).size, { timeout: 8_000 }).toBeGreaterThan(0);
  }

  const openTools = async () => {
    await page.locator("button[title^='Tools —']").click();
    return page.getByRole("dialog", { name: "Tools panel" });
  };
  let tools = await openTools();
  await tools.getByRole("button", { name: "Pause all" }).click();
  // The click→WS→daemon→SIGSTOP roundtrip is not instantaneous, so a fixed
  // sleep can snap the "paused" sizes while a write is still in flight.
  // Wait for both marker files to actually stop growing, then verify they
  // stay stopped across a sustained observation window.
  await expect.poll(async () => {
    const before = markers.map((path) => statSync(path).size);
    await page.waitForTimeout(300);
    const after = markers.map((path) => statSync(path).size);
    return JSON.stringify(after) === JSON.stringify(before) ? "stopped" : `growing:${JSON.stringify(after)}`;
  }, { timeout: 10_000, intervals: [300, 400, 600, 1_000] }).toBe("stopped");
  const pausedSizes = markers.map((path) => statSync(path).size);
  await page.waitForTimeout(650);
  expect(markers.map((path) => statSync(path).size)).toEqual(pausedSizes);

  // Pause all dismisses the Tools panel, so reopen it before Resume all.
  tools = await openTools();
  await tools.getByRole("button", { name: "Resume all" }).click();
  for (let i = 0; i < markers.length; i++) {
    await expect.poll(() => statSync(markers[i]).size, { timeout: 5_000 }).toBeGreaterThan(pausedSizes[i]);
  }
});

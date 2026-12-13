import { test, expect } from "./fixtures.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

test("artifact rows expand into a live markdown preview and collapse back", async ({ page }) => {
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });

  await page.locator("button[title^='Tools —']").click();
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const artifacts = page.locator(".react-flow__node-panel [data-panel='artifacts']").first();
  await expect(artifacts).toBeVisible();

  // Create an artifact with formatted markdown content.
  const title = `preview-${Date.now()}`;
  await artifacts.getByRole("button", { name: "+ new" }).click();
  await artifacts.getByPlaceholder("title").fill(title);
  await artifacts
    .getByPlaceholder("contents (optional)")
    .fill(`# Report\n\n**bold claim** and a [[Missing target]] link.\n\n- first item\n- second item`);
  await artifacts.getByRole("button", { name: "create" }).click();

  // Narrow the library to exactly this artifact (retries leave rows behind).
  await artifacts.getByPlaceholder(/Search artifacts/) .fill(title);
  const row = artifacts.locator("div", { hasText: title }).last();

  // Clicking the row expands a rendered markdown preview — bold becomes
  // <strong>, list items render, wikilinks become interactive anchors —
  // not a raw text dump.
  await artifacts.getByText(title).first().click();
  const preview = artifacts.locator("[data-artifact-preview]");
  await expect(preview).toBeVisible({ timeout: 8_000 });
  await expect(preview.locator("strong", { hasText: "bold claim" })).toBeVisible();
  await expect(preview.getByText("first item")).toBeVisible();
  await expect(preview.locator('a[title="Missing target (not created yet)"]')).toBeVisible();

  // Clicking again collapses it.
  await artifacts.getByText(title).first().click();
  await expect(artifacts.locator("[data-artifact-preview]")).toHaveCount(0);
});

test("library searches note text and artifact bodies without dispatching a command", async ({ page }) => {
  const { port, token } = stack();
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  const tools = page.locator("button[title^='Tools —']");
  const dock = page.getByRole("dialog", { name: "Tools panel" });
  await tools.click();
  await dock.getByRole("button", { name: "Add Board Notes to canvas" }).click();
  const note = page.locator("[data-panel=notes]").getByPlaceholder("new card…");
  const marker = `check-${Date.now()}`;
  await note.fill("Task " + marker);
  await note.press("Enter");
  await expect(page.getByText("Task " + marker, { exact: true })).toBeVisible();
  await tools.click();
  await dock.getByRole("button", { name: "Add Artifacts to canvas" }).click();
  const library = page.locator(".react-flow__node-panel [data-panel=artifacts]").first();
  await library.getByRole("button", { name: "+ new" }).click();
  const title = `Report ${Date.now()}`;
  await library.getByPlaceholder("title").fill(title);
  await library.getByPlaceholder("contents (optional)").fill("Review " + marker);
  await library.getByRole("button", { name: "create" }).click();
  await expect(library.getByText(title, { exact: true })).toBeVisible();
  const search = library.getByRole("textbox", { name: "Search artifacts and board notes" });
  await search.fill(marker.toUpperCase());
  await expect(library.getByText("2 results")).toBeVisible();
  await library.locator("summary").filter({ hasText: marker }).click();
  await expect(library.locator("details[open] > div")).toHaveText("Task " + marker);
  await search.fill("nonexistent-" + marker);
  await search.press("Enter");
  await expect(library.getByText("No matches")).toBeVisible();
  await expect(page.locator("[data-panel=thread]")).toHaveCount(0);
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await expect(library.getByText(title, { exact: true })).toBeVisible();
});

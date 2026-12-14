import { expect, test } from "./fixtures.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault, repo } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  return { port, token, vault, repo };
}
test("Scout drafts a supervised task, remembers edits and links a single run", async ({page},info)=>{
  await boot(page);
  const bin=resolve(stack().home,"bin","amp");
  const old=readFileSync(bin);
  const panel=page.locator('[data-panel="bots"]');
  async function open(){
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("button",{name:"Add Bots to canvas"}).click();
    await expect(panel).toBeVisible();
  }
  try {
    writeFileSync(bin,`#!/bin/sh
IFS= read -r line
case "$line" in
  *"Check accessibility"*"Safari first"*"Review checkout"*) printf 'Received the review context.\\n';;
esac
exec cat
`);
    await open();
    await panel.getByText("New bot").click();
    await panel.getByLabel("Name",{exact:true}).fill("Scout");
    await panel.getByRole("combobox",{name:"Agent"}).selectOption("amp");
    await panel.getByLabel("Instructions").fill("Check accessibility and report keyboard navigation issues.");
    await panel.getByText("Save bot").click();
    await panel.getByText("Edit",{exact:true}).click();
    await panel.getByLabel("Memory").fill("Safari first");
    await panel.screenshot({path:info.outputPath("profile.png")});
    await panel.getByText("Save bot").click();
    const draft=panel.getByLabel("Draft task with Scout");
    await expect(draft).toBeVisible();
    await page.reload();
    await draft.click();
    const task=page.locator('[data-panel="task"]');
    await expect(task.getByLabel("Task permissions")).toBeDisabled();
    await task.getByLabel("Task description").fill("Review checkout");
    await expect(page.locator(".react-flow__node-agent")).toHaveCount(0);
    await task.getByRole("button",{name:"Start",exact:true}).click();
    await expect(task.getByRole("log")).toContainText("Received the review context",{timeout:15000});
    await task.screenshot({path:info.outputPath("task.png")});
    await page.reload();
    await open();
    await expect(panel.getByText("Recent runs")).toBeVisible();
    await expect(page.locator(".react-flow__node-agent")).toHaveCount(1);
    await expect(panel).not.toContainText("unconfirmed");
    await panel.getByRole("button",{name:"Pause",exact:true}).click();
    await expect(draft).toBeDisabled();
    await page.reload();
    await expect(panel.getByText(/Existing runs continue/)).toBeVisible();
    await expect(draft).toBeDisabled();
    await expect(page.locator(".react-flow__node-agent")).toHaveCount(1);
    await panel.screenshot({path:info.outputPath("paused.png")});
    await panel.getByRole("button",{name:"Resume",exact:true}).click();
    await expect(draft).toBeEnabled();
    await panel.screenshot({path:info.outputPath("runs.png")});
  } finally {writeFileSync(bin,old)}
});

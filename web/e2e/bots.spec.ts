import { expect, test } from "./fixtures.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import WebSocket from "ws";
const stack = () => JSON.parse(readFileSync(resolve(import.meta.dirname, ".e2e-stack.json"), "utf8"));

async function boot(page: import("@playwright/test").Page) {
  const { port, token, vault, repo } = stack();
  await page.addInitScript((v) => localStorage.setItem("cv-vault-dir", v), vault);
  await page.goto(`http://127.0.0.1:${port}/?token=${token}`);
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 15_000 });
  return { port, token, vault, repo };
}
test("Scout drafts a supervised task, remembers edits and links a single run", async ({page},info)=>{
  await page.addInitScript(()=>Object.defineProperty(Crypto.prototype,"randomUUID",{value:undefined}));
  let reserveFrames=0, atomicLaunchFrames=0;
  page.on("websocket",ws=>ws.on("framesent",({payload})=>{
    if(typeof payload!=="string") return;
    try {
      const msg=JSON.parse(payload);
      if(msg.cmd==="bots" && msg.action?.kind==="reserve") reserveFrames++;
      if(msg.cmd==="spawn_agent" && msg.bot?.id && msg.bot_task_id) atomicLaunchFrames++;
    } catch { /* PTY and non-JSON frames share the socket. */ }
  }));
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
    await panel.locator(".bot-context summary").click();
    await panel.getByLabel("Memory").fill(`    indented memory block\nSafari first.\n${"Prefer serial runs and small PRs.\n".repeat(8)}End of memory.`);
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
    const threadLog=task.getByRole("log");
    await expect(threadLog).toContainText("Canvas prepared Scout");
    await expect(threadLog.locator("summary").filter({hasText:"Canvas prepared Scout"})).toHaveCount(1);
    await expect(threadLog).not.toContainText('"bot":"Scout"');
    await expect(threadLog.locator("[data-role='you']").getByText("Review checkout",{exact:true})).toBeVisible();
    await threadLog.locator("summary").filter({hasText:"Canvas prepared Scout"}).click();
    await expect(threadLog).toContainText("Check accessibility and report keyboard navigation issues.");
    await expect(threadLog).toContainText("Safari first");
    expect(atomicLaunchFrames).toBe(1);
    expect(reserveFrames).toBe(0);
    await task.screenshot({path:info.outputPath("task.png")});
    await page.reload();
    await expect(task.getByRole("log")).toContainText("Canvas prepared Scout");
    await expect(task.getByRole("log").locator("summary").filter({hasText:"Canvas prepared Scout"})).toHaveCount(1);
    await expect(task.getByRole("log")).not.toContainText('"bot":"Scout"');
    await open();
    await expect(panel.getByText("Recent runs")).toBeVisible();
    await expect(page.locator(".react-flow__node-agent")).toHaveCount(1);
    await expect(panel).not.toContainText("unconfirmed");
    await page.getByRole("button",{name:"Toggle Command Center dock"}).click();
    const dock=page.getByTestId("command-dock");
    await expect(dock.locator("[data-testid^='command-agent-']").first()).toBeVisible();
    await dock.locator(".cv-detail-toggle").first().click();
    const detail=dock.locator("[data-testid^='command-agent-detail-']").first();
    await expect(detail).toContainText("Bot · Scout");
    await expect(detail).toContainText("Memory");
    await expect(detail).toContainText("Safari first");
    const memoryText = await detail.locator(".cv-agent-bot-context").nth(1).locator("p").evaluate((el) => (el as HTMLElement).textContent ?? "");
    expect(memoryText.startsWith("    indented memory block")).toBeTruthy();
    expect(await detail.locator(".cv-agent-bot-context p").first().evaluate((el) => (el as HTMLElement).tabIndex)).toBe(0);
    await expect(detail).toContainText("End of memory");
    await expect(detail).toContainText("Check accessibility");
    const memoryBox = detail.locator(".cv-agent-bot-context").nth(1).locator("p");
    const memoryMetrics = await memoryBox.evaluate((el) => ({ client: el.clientHeight, scroll: el.scrollHeight }));
    expect(memoryMetrics.client).toBeLessThanOrEqual(113);
    expect(memoryMetrics.scroll).toBeGreaterThan(memoryMetrics.client);
    await dock.screenshot({path:info.outputPath("bot-context-detail.png")});
    await page.getByRole("button",{name:"Toggle Command Center dock"}).click();
    const agentCard=page.locator(".react-flow__node-agent").first();
    await agentCard.click({button:"right",position:{x:30,y:30}});
    await page.getByRole("button",{name:/duplicate agent/}).click();
    await expect(page.locator(".react-flow__node-agent")).toHaveCount(2);
    await page.getByRole("button",{name:"Toggle Command Center dock"}).click();
    const toggles=dock.locator(".cv-detail-toggle");
    await expect(toggles).toHaveCount(2);
    for (const index of [0,1]) {
      const toggle=toggles.nth(index);
      if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
    }
    await expect(dock.getByText("Bot · Scout",{exact:true})).toHaveCount(1);

    await panel.getByRole("button",{name:"Pause",exact:true}).click();
    await expect(draft).toBeDisabled();
    await page.reload();
    await expect(panel.getByText(/Existing runs continue/)).toBeVisible();
    await expect(draft).toBeDisabled();
    await expect(page.locator(".react-flow__node-agent")).toHaveCount(2);
    await panel.screenshot({path:info.outputPath("paused.png")});
    await panel.getByRole("button",{name:"Resume",exact:true}).click();
    await expect(draft).toBeEnabled();
    await panel.screenshot({path:info.outputPath("runs.png")});
  } finally {writeFileSync(bin,old)}
});

test("bot profile launches its frozen model and named account",async({page},info)=>{
  let savedBot:any;
  page.on("websocket",ws=>ws.on("framesent",({payload})=>{
    if(typeof payload!=="string") return;
    try {
      const msg=JSON.parse(payload);
      if(msg.cmd==="bots" && msg.action?.kind==="save") savedBot=msg.action.bot;
    } catch { /* PTY and non-JSON frames share the socket. */ }
  }));
  const {port,token}=stack();
  const socket=new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  const events:Record<string,any>[]=[];
  socket.on("message",raw=>{try{events.push(JSON.parse(raw.toString()))}catch{/* PTY frames */}});
  await new Promise<void>((resolveOpen,reject)=>{
    socket.once("open",resolveOpen);
    socket.once("error",reject);
  });
  socket.send(JSON.stringify({cmd:"create_account",cli:"codex",label:"work"}));
  await expect.poll(()=>events.find(m=>m.type==="account_created"&&m.label==="work"),{timeout:8000}).toBeTruthy();
  socket.close();

  const bin=resolve(stack().home,"bin","codex");
  const old=readFileSync(bin);
  try {
    writeFileSync(bin,`#!/bin/sh
printf 'fake Codex invocation: %s\n' "$*"
printf 'codex home: %s\n' "$CODEX_HOME"
IFS= read -r line
printf 'bot account model ready\n'
exec cat
`);
    await boot(page);
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("button",{name:"Add Bots to canvas"}).click();
    const panel=page.locator('[data-panel="bots"]');
    await panel.getByText("New bot").click();
    await panel.getByLabel("Name",{exact:true}).fill("Accounted");
    await panel.getByLabel("Instructions").fill("Review with the frozen account and model.");
    await panel.getByLabel("Bot model").fill("gpt-6.2-astra");
    await panel.getByLabel("Bot sign-in").selectOption({label:"@work"});
    await panel.getByText("Save bot").click();
    expect(savedBot?.model).toBe("gpt-6.2-astra");
    expect(savedBot?.account_id).toMatch(/^acct-/);
    await expect(panel.locator("article").first()).toContainText("codex · gpt-6.2-astra · Board repository · @work");
    await panel.screenshot({path:info.outputPath("account-model-profile.png")});

    await panel.getByLabel("Draft task with Accounted").click();
    const task=page.locator('[data-panel="task"]').last();
    await expect(task.getByLabel("Task model")).toBeDisabled();
    await expect(task.getByLabel("Task model")).toHaveValue("gpt-6.2-astra");
    await task.getByLabel("Task description").fill("Check the diff");
    await task.getByRole("button",{name:"Start",exact:true}).click();
    const card=page.locator(".react-flow__node-agent").first();
    await expect(card).toContainText("@work",{timeout:10000});
    await card.locator("[data-testid='agent-card-header']").click();
    await card.getByRole("button",{name:"Open terminal"}).click();
    const terminal=page.locator(".terminal-drawer .xterm-rows").first();
    await expect(terminal).toContainText("fake Codex invocation: --model gpt-6.2-astra",{timeout:10000});
    await expect(terminal).toContainText("codex home:");
    await expect(terminal).toContainText(".canvas/accounts/acct-");
    await expect(terminal).toContainText("bot account model ready");
  } finally {
    writeFileSync(bin,old);
    try{socket.close()}catch{/* already closed */}
  }
});

test("finished bot runs stay visible as ended instead of success",async({page},info)=>{
  await boot(page);
  const bin=resolve(stack().home,"bin","amp");
  const old=readFileSync(bin);
  try {
    writeFileSync(bin,`#!/bin/sh
IFS= read -r line
printf 'bot transport finished\n'
exit 0
`);
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("button",{name:"Add Bots to canvas"}).click();
    const panel=page.locator('[data-panel="bots"]');
    await panel.getByText("New bot").click();
    await panel.getByLabel("Name",{exact:true}).fill("Finisher");
    await panel.getByRole("combobox",{name:"Agent"}).selectOption("amp");
    await panel.getByLabel("Instructions").fill("Finish one small review.");
    await panel.getByText("Save bot").click();
    await panel.getByLabel("Draft task with Finisher").click();
    const task=page.locator('[data-panel="task"]');
    await task.getByLabel("Task description").fill("Check the diff");
    await task.getByRole("button",{name:"Start",exact:true}).click();
    await expect(page.locator(".react-flow__node-agent")).toHaveCount(1,{timeout:10000});
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("button",{name:"Add Bots to canvas"}).click();
    const run=panel.locator(".bot-run").first();
    await expect.poll(async()=>{
      await panel.getByRole("button",{name:"Refresh",exact:true}).click();
      return run.textContent();
    },{timeout:15000,intervals:[400,800]}).toContain("ended");
    await expect(run).not.toContainText(/success|succeeded|done/);
    await panel.screenshot({path:info.outputPath("ended-run.png")});
  } finally {writeFileSync(bin,old)}
});

test("bot results resolve once in Inbox and active runs cancel without fallback",async({page},info)=>{
  page.setDefaultTimeout(8000);
  await boot(page);
  const bin=resolve(stack().home,"bin","amp");
  const old=readFileSync(bin);
  const panel=page.locator('[data-panel="bots"]');
  async function openBots(){
    if(await panel.isVisible().catch(()=>false)) return;
    await page.locator("button[title^='Tools —']").click();
    await page.getByRole("button",{name:"Add Bots to canvas"}).click();
    await expect(panel).toBeVisible();
  }
  try {
    writeFileSync(bin,`#!/bin/sh
IFS= read -r line
printf 'CANVAS_RESULT: review complete\n'
exit 0
`);
    await openBots();
    await panel.getByText("New bot").click();
    await panel.getByLabel("Name",{exact:true}).fill("Watcher");
    await panel.getByRole("combobox",{name:"Agent"}).selectOption("amp");
    await panel.getByLabel("Instructions").fill("Finish one review and report the result.");
    await panel.getByText("Save bot").click();
    await panel.getByLabel("Draft task with Watcher").click();
    const firstTask=page.locator('[data-panel="task"]').last();
    await firstTask.getByLabel("Task description").fill("Check the release diff");
    await firstTask.getByRole("button",{name:"Start",exact:true}).click();

    const bell=page.locator(".cv-topbar-fuse").getByRole("button",{name:"Inbox",exact:true});
    const badge=bell.getByTitle("1 pending in Inbox");
    await expect(badge).toBeVisible({timeout:15000});
    await bell.click();
    const inbox=page.locator('.glass-panel[data-panel="inbox"]');
    await expect(inbox.getByRole("button",{name:/Bot results/})).toBeVisible();
    const result=inbox.locator("[data-bot-execution]").first();
    await expect(result).toContainText("Watcher");
    await expect(result).toContainText("ended");
    await expect(result).toContainText("Review the thread before retrying");
    await inbox.screenshot({path:info.outputPath("bot-result-inbox.png")});

    await page.reload();
    await expect(badge).toBeVisible({timeout:15000});
    await bell.click();
    await inbox.locator("[data-bot-execution]").first().getByRole("button",{name:"Mark reviewed"}).click();
    await expect(inbox.locator("[data-bot-execution]")).toHaveCount(0);
    await expect(badge).toHaveCount(0);
    await page.reload();
    await expect(badge).toHaveCount(0);

    writeFileSync(bin,`#!/bin/sh
exec cat
`);
    await openBots();
    await panel.getByLabel("Draft task with Watcher").click();
    const secondTask=page.locator('[data-panel="task"]').last();
    await secondTask.getByLabel("Task description").fill("Watch the branch");
    await secondTask.getByRole("button",{name:"Start",exact:true}).click();
    await expect(page.locator(".react-flow__node-agent")).toHaveCount(2,{timeout:10000});

    await bell.click();
    await expect(inbox.getByRole("button",{name:/Bot runs in progress/})).toBeVisible({timeout:10000});
    const running=inbox.locator("[data-bot-execution]").first();
    await expect(running).toContainText("started");
    await inbox.screenshot({path:info.outputPath("bot-running-inbox.png")});
    await running.getByRole("button",{name:"Cancel run"}).click();
    await running.getByRole("button",{name:"Confirm cancel"}).click();
    await expect(inbox.locator("[data-bot-execution]")).toHaveCount(0,{timeout:10000});
    await expect(badge).toHaveCount(0);

    await openBots();
    const latest=panel.locator(".bot-run").first();
    await expect.poll(async()=>{
      await panel.getByRole("button",{name:"Refresh",exact:true}).click();
      return latest.textContent();
    },{timeout:10000,intervals:[300,700]}).toContain("released");
    await expect(latest.getByText(/cancelled by operator/)).toBeVisible();
    await expect(page.locator(".react-flow__node-agent")).toHaveCount(2);
    await panel.screenshot({path:info.outputPath("bot-cancelled-run.png")});
  } finally {writeFileSync(bin,old)}
});

test("Inbox reminders stay supervised, reuse one draft and skip only one occurrence",async({page},info)=>{
  page.setDefaultTimeout(6000);
  const {repo}=await boot(page);
  const {execFileSync}=await import("node:child_process");
  expect(repo).toContain("canvas-e2e-repo-");
  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("button",{name:"Add Bots to canvas"}).click();
  const panel=page.locator('[data-panel="bots"]');
  await panel.getByText("New bot").click();
  await panel.getByLabel("Name",{exact:true}).fill("Orbit");
  const upload=panel.getByLabel("Bot image file");
  const avatar=readFileSync(resolve(import.meta.dirname,"../public/siurana-mark-64.png"));
  await upload.setInputFiles({name:"bad.svg",mimeType:"image/svg+xml",buffer:Buffer.from("<svg/>")});
  await expect(panel.getByRole("alert")).toBeVisible();
  await panel.locator("form").evaluate((form,bytes)=>{
    const transfer=new DataTransfer();
    transfer.items.add(new File([new Uint8Array(bytes)],"face.png",{type:"image/png"}));
    form.dispatchEvent(new DragEvent("drop",{dataTransfer:transfer,bubbles:true,cancelable:true}));
  },Array.from(avatar));
  await expect(panel.getByText("Remove image")).toBeVisible();
  await panel.getByText("Remove image").click();
  await panel.getByLabel("Name",{exact:true}).evaluate((input,bytes)=>{
    const clipboardData=new DataTransfer();
    clipboardData.items.add(new File([new Uint8Array(bytes)],"pasted.png",{type:"image/png"}));
    input.dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true}));
  },Array.from(avatar));
  await expect(panel.locator(".bot-photo img")).toBeVisible();
  await panel.getByText("Remove image").click();
  await upload.setInputFiles({name:"face.png",mimeType:"image/png",buffer:avatar});
  await expect(panel.locator(".bot-photo img")).toBeVisible();
  await panel.locator(".bot-profiles").evaluate(el=>el.scrollTop=0);
  await panel.screenshot({path:info.outputPath("custom-image.png")});
  await panel.getByText("Test UI",{exact:true}).click();
  await expect(panel.getByLabel("Instructions")).toHaveValue(/narrow/);
  await panel.locator(".bot-context summary").click();
  await panel.getByLabel("Include in tasks").uncheck();
  await panel.getByRole("combobox",{name:"Agent"}).selectOption("amp");
  await panel.getByLabel("Instructions").fill("Review keyboard shortcuts in the checkout form.");
  await panel.getByRole("combobox",{name:"Inbox reminder"}).selectOption("60");
  await panel.screenshot({path:info.outputPath("hourly.png")});
  await panel.getByText("Save bot").click();
  await expect(panel.getByLabel("Draft task with Orbit")).toBeVisible();
  const card=panel.locator("article").filter({hasText:"Orbit"});
  await card.getByText("Pin on screen").click();
  const pin=page.getByLabel("Open Orbit task");
  await expect(pin.locator("img")).toBeVisible();
  await page.reload();
  await expect(pin.locator("img")).toBeVisible();
  await page.locator(".bot-float").screenshot({path:info.outputPath("pin.png")});
  const grip = page.locator(".bot-grip");
  const bounds=await grip.boundingBox();
  await page.mouse.move(bounds!.x+4,bounds!.y+4);
  await page.mouse.down();
  await page.mouse.move(1439,899,{steps:8});
  await page.mouse.up();
  const moved=await page.locator(".bot-float").boundingBox();
  expect(moved!.x).toBeGreaterThan(1200);
  expect(moved!.x+moved!.width).toBeLessThanOrEqual(1440);
  expect(moved!.y+moved!.height).toBeLessThanOrEqual(900);
  await page.getByLabel("Unpin bot").click();
  await expect(pin).toHaveCount(0);
  await card.getByText("Edit",{exact:true}).click();
  await panel.locator(".bot-context summary").click();
  await expect(panel.getByLabel("Include in tasks")).not.toBeChecked();
  await expect(panel.locator(".bot-skins")).toHaveCount(0);
  await panel.getByText("Remove image").click();
  await expect(panel.locator(".bot-photo img")).toHaveCount(0);
  await panel.getByText("Cancel",{exact:true}).click();
  await expect(card.locator(".bot-face img")).toBeVisible();
  const bell=page.locator(".cv-topbar-fuse").getByRole("button",{name:"Inbox",exact:true});
  const badge=bell.getByTitle("1 pending in Inbox");
  const inbox=page.locator('.glass-panel[data-panel="inbox"]');
  async function due(){
    execFileSync("python3",["-c",`
import sqlite3,sys
with sqlite3.connect("file:"+sys.argv[1]+"?mode=rw",uri=True) as db:
    assert db.execute("UPDATE bot_reminders SET due=datetime('now','-1 minute') WHERE minutes=60").rowcount==1
`,resolve(repo,".canvas","board.db")]);
    await page.reload();
    await expect(badge).toBeVisible({timeout:10000});
    await bell.click();
    await expect(inbox.getByText("Orbit")).toBeVisible();
  }
  await due();
  await expect(inbox.locator(".bot-review .bot-tag").first()).toHaveText("bot");
  await expect(inbox.locator(".bot-face img")).toBeVisible();
  await inbox.screenshot({path:info.outputPath("inbox.png")});
  await inbox.getByText("Skip this time").click();
  await expect(badge).toHaveCount(0);
  await expect(inbox.getByText("Orbit")).toHaveCount(0);
  await due();
  await inbox.getByText("Review on canvas").click();
  const task=page.locator('[data-panel="task"]');
  await expect(task).toBeVisible();
  await expect(inbox).toHaveCount(0);
  await bell.click();
  await inbox.getByText("Review on canvas").click();
  await expect(task).toHaveCount(1);
  await expect(page.locator(".react-flow__node-agent")).toHaveCount(0);
  await task.getByRole("button",{name:"Start",exact:true}).click();
  await expect(badge).toHaveCount(0);
  await expect(page.locator(".react-flow__node-agent")).toHaveCount(1);
});

test("Bot editor fits narrow and wide windows with long labels",async({page},info)=>{
  await boot(page);
  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("button",{name:"Add Bots to canvas"}).click();
  const panel=page.locator('[data-panel="bots"]');
  await panel.getByText("New bot").click();
  const editor=panel.locator(".bot-profiles");
  await panel.screenshot({path:info.outputPath("create.png")});
  await panel.getByLabel("Name",{exact:true}).fill("W".repeat(80));
  await panel.getByLabel("Instructions").fill("á".repeat(1201));
  await expect(panel.getByRole("alert")).toContainText("2,400 bytes");
  await expect(panel.getByText("Save bot")).toBeDisabled();
  await panel.getByLabel("Instructions").fill("x".repeat(240));
  await panel.locator(".bot-context summary").click();
  for(const width of [320,460,700]){
    await editor.evaluate((el,w)=>{el.style.width=w+"px";el.style.maxWidth="none";},width);
    await expect.poll(()=>editor.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    const edges=await editor.evaluate(el=>Array.from(el.querySelectorAll("textarea,select,input:not([hidden]),button")).every(c=>{
      const r=c.getBoundingClientRect(),outer=el.getBoundingClientRect();
      return r.left>=outer.left && r.right<=outer.right+1;
    }));
    expect(edges).toBe(true);
    if(width===320) await editor.screenshot({path:info.outputPath("narrow.png")});
  }
});

test("Pinned bot opens a draft and Inbox remembers the sender after closing the task",async({page},info)=>{
  await boot(page);
  page.setDefaultTimeout(8000);
  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("button",{name:"Add Bots to canvas"}).click();
  const panel=page.locator('[data-panel="bots"]');
  await panel.getByText("New bot").click();
  await panel.getByLabel("Name",{exact:true}).fill("Atlas");
  await expect(panel.locator(".bot-photo")).toHaveText("A");
  await panel.locator(".bot-profiles").evaluate(el=>el.scrollTop=0);
  await panel.screenshot({path:info.outputPath("identity.png")});
  await panel.getByRole("combobox",{name:"Agent"}).selectOption("amp");
  await panel.getByText("Review code",{exact:true}).click();
  await panel.getByText("Save bot").click();
  await panel.locator("article").filter({hasText:"Atlas"}).getByText("Pin on screen").click();
  const grip=page.locator(".bot-grip");
  const r=await grip.boundingBox();
  await page.mouse.move(r!.x+3,r!.y+3);
  await page.mouse.down();
  await page.mouse.move(228,180,{steps:6});
  await page.mouse.up();
  await page.reload();
  const pin=page.getByLabel("Open Atlas task");
  await expect(pin).toBeVisible();
  expect((await pin.boundingBox())!.x).toBeGreaterThan(210);
  await expect(pin.locator(".bot-portrait")).toHaveText("A");
  await pin.click();
  const task=page.locator('[data-panel="task"]');
  await expect(task.getByText("Atlas",{exact:true})).toBeVisible();
  await task.getByLabel("Task description").fill("Check naming");
  await task.getByRole("button",{name:"Start",exact:true}).click();
  const card=page.locator(".react-flow__node-agent");
  await expect(card).toHaveCount(1);
  await task.getByRole("button",{name:"Close panel"}).click();
  await expect(task).toHaveCount(0);
  const input=card.locator("[data-testid='agent-steering-input']");
  await input.fill("sudo -n true");
  await input.press("Enter");
  const bell=page.locator(".cv-topbar-fuse").getByRole("button",{name:"Inbox",exact:true});
  await expect(bell.locator(".cv-chrome-count")).toHaveText("1");
  await bell.click();
  const inbox=page.locator('.glass-panel[data-panel="inbox"]');
  await expect(inbox.locator(".approval-card .bot-label")).toContainText("Atlas");
  await expect(inbox.locator(".approval-card .bot-tag")).toHaveText("bot");
  await inbox.screenshot({path:info.outputPath("approval.png")});
  await inbox.getByRole("button",{name:"always",exact:true}).click();
  await expect(inbox.getByText("Enable Auto")).toBeVisible();
  await inbox.screenshot({path:info.outputPath("confirm.png")});
  await inbox.getByText("Cancel",{exact:true}).click();
  await inbox.getByRole("button",{name:"deny",exact:true}).click();
  await expect(bell.locator(".cv-chrome-count")).toHaveCount(0);
  await panel.getByRole("button",{name:"Close panel"}).click({force:true});
  await page.getByRole("button",{name:"Toggle Command Center dock"}).click();
  const dock=page.getByTestId("command-dock");
  await dock.locator(".cv-detail-toggle").first().click();
  const detail=dock.locator("[data-testid^='command-agent-detail-']").first();
  await expect(detail).toContainText("Bot · Atlas");
  await expect(detail).toContainText("No saved memory");
});

test("observer never polls private bot profiles",async({page})=>{
  const {port,token}=stack();
  const base="http://127.0.0.1:"+port;
  const response=await page.request.post(base+"/api/tokens",{
    headers:{Authorization:"Bearer "+token},data:{scope:"observer"}
  });
  expect(response.status()).toBe(200);
  const observer=await response.json();
  let requests=0;
  page.on("websocket",ws=>ws.on("framesent",({payload})=>{
    if(typeof payload==="string" && payload.includes('"cmd":"bots"')) requests++;
  }));
  await page.goto(base+"/?token="+observer.token);
  await expect(page.locator(".react-flow")).toBeVisible();
  await page.locator("button[title^='Tools —']").click();
  await page.getByRole("button",{name:"Add Bots to canvas"}).click();
  await expect(page.getByText("Bot profiles require an operator connection.")).toBeVisible();
  await page.waitForTimeout(15500);
  expect(requests).toBe(0);
});

#!/usr/bin/env node
/**
 * Regenerates the marketing captures in landing/assets from the real offline
 * demo board. Run from the repo root or web/:
 *
 *   cd web && npm run capture:assets
 *
 * The script intentionally fails if the demo no longer shows the coherent
 * orchestrator roster or if terminal headers regain uneven rhythm, so stale or
 * broken product screenshots cannot be refreshed silently.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const scriptDir = fileURLToPath(new URL(".", import.meta.url));
const webRoot = resolve(scriptDir, "..");
const repoRoot = resolve(webRoot, "..");
const dist = join(webRoot, "dist");
const argv = process.argv.slice(2);
const outDirIndex = argv.indexOf("--out-dir");
if (outDirIndex >= 0 && !argv[outDirIndex + 1]) throw new Error("--out-dir requires a directory");
const outDir = resolve(outDirIndex >= 0 ? argv[outDirIndex + 1] : join(repoRoot, "landing", "assets"));
const skipBuild = argv.includes("--no-build");

const MIME = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function run(command, argv, cwd) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, argv, { cwd, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolveRun();
      else reject(new Error(`${command} ${argv.join(" ")} exited with ${code}`));
    });
  });
}

async function serveDist() {
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = decodeURIComponent(url.pathname);
      const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const distRoot = resolve(dist);
      const file = resolve(distRoot, relative);
      if (file !== distRoot && !file.startsWith(distRoot + sep)) {
        res.writeHead(403).end("forbidden");
        return;
      }
      let data;
      let served = file;
      try {
        data = await readFile(file);
      } catch {
        served = join(dist, "index.html");
        data = await readFile(served);
      }
      res.writeHead(200, { "content-type": MIME[extname(served)] ?? "application/octet-stream" });
      res.end(data);
    })().catch((error) => {
      res.writeHead(500).end(String(error));
    });
  });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  return { server, port: server.address().port };
}

async function renderWebp(page, png, crop, output) {
  const source = png.toString("base64");
  const base64 = await page.evaluate(async ({ source, crop, width, height, quality }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${source}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, crop.x, crop.y, crop.width, crop.height, 0, 0, width, height);
    const blob = await new Promise((resolveBlob) => canvas.toBlob(resolveBlob, "image/webp", quality));
    if (!blob) throw new Error("browser could not encode WebP capture");
    return await new Promise((resolveRead) => {
      const reader = new FileReader();
      reader.onload = () => resolveRead(String(reader.result).split(",")[1]);
      reader.readAsDataURL(blob);
    });
  }, { source, crop, width: 1600, height: 1000, quality: 0.84 });
  await writeFile(output, Buffer.from(base64, "base64"));
}

async function headerGaps(page, nodeId) {
  const terminal = page.locator(`.react-flow__node[data-id="${nodeId}"]`);
  const [title, role, status, cli] = await Promise.all([
    terminal.getByTestId("agent-card-title").boundingBox(),
    terminal.getByTestId("agent-card-role").boundingBox(),
    terminal.getByTestId("agent-card-status").boundingBox(),
    terminal.getByTestId("agent-card-cli").boundingBox(),
  ]);
  if (!title || !role || !status || !cli) throw new Error(`missing header geometry for ${nodeId}`);
  return [
    role.x - (title.x + title.width),
    status.x - (role.x + role.width),
    cli.x - (status.x + status.width),
  ];
}

async function validateDemo(page) {
  const orchestrator = await page.locator('.react-flow__node[data-id="orch"]').innerText();
  for (const expected of ["3 wired", "builder-1", "tests-2", "docs-4"]) {
    if (!orchestrator.includes(expected)) {
      throw new Error(`offline demo orchestrator is missing ${expected}; refusing to capture stale marketing assets`);
    }
  }
  const reference = await headerGaps(page, "a1");
  for (const gap of reference) {
    if (gap <= 2) throw new Error(`terminal header gap is too small in a1: ${reference.join(", ")}`);
  }
  for (const nodeId of ["a2", "a5", "a3"]) {
    const gaps = await headerGaps(page, nodeId);
    for (let i = 0; i < reference.length; i++) {
      if (Math.abs(gaps[i] - reference[i]) > 2) {
        throw new Error(`terminal header gaps differ between a1 and ${nodeId}: ${reference.join(", ")} vs ${gaps.join(", ")}`);
      }
    }
  }
}

async function main() {
  if (!skipBuild) await run("npm", ["run", "build"], webRoot);
  if (!existsSync(join(dist, "index.html"))) {
    throw new Error("web/dist/index.html missing; run npm run build in web/ first or omit --no-build");
  }
  await mkdir(outDir, { recursive: true });
  const { server, port } = await serveDist();
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 2880, height: 1800 }, deviceScaleFactor: 1 });
    await page.addInitScript(() => localStorage.setItem("cv-onboarding-v1", JSON.stringify({
      welcomeDismissed: true,
      hints: { spawn: true, complete: true },
    })));
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });
    await page.addStyleTag({ content: "*, *::before, *::after { animation-duration: 0s !important; transition-duration: 0s !important; }" });
    await page.locator(".react-flow").waitFor({ timeout: 15_000 });
    await page.waitForTimeout(1_200);
    await validateDemo(page);

    await page.keyboard.press("f");
    await page.waitForTimeout(900);
    const fitRaw = await page.screenshot({ fullPage: false });

    // Marketing hero framing: zoom the real board toward the orchestrated
    // workspace while keeping enough of the second workspace visible to show
    // that multiple projects coexist. This is a legitimate canvas viewport,
    // just framed deterministically instead of depending on mouse input.
    await page.evaluate(() => {
      const viewport = document.querySelector(".react-flow__viewport");
      if (viewport) viewport.style.transform = "translate(220px, 100px) scale(1.8)";
    });
    await page.waitForTimeout(500);
    const heroRaw = await page.screenshot({ fullPage: false });

    await renderWebp(
      page,
      heroRaw,
      { x: 0, y: 0, width: 2880, height: 1800 },
      join(outDir, "hero.webp"),
    );
    await renderWebp(
      page,
      fitRaw,
      { x: 180, y: 170, width: 1855, height: 1160 },
      join(outDir, "delegation.webp"),
    );
    console.log(`captured marketing assets in ${outDir}`);
  } finally {
    await browser?.close();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

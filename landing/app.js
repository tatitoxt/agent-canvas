/* ============================================================
   BRAND TOKEN — change this one constant when the final name lands.
   The HTML uses [[BRAND]] in visible text and metadata; this script
   replaces it in [data-brand], meta content attributes, and <title>.
   ============================================================ */
const BRAND = "Siurana";

/* Dynamic download resolution from GitHub Releases. Exact asset names
   change with versions, so they are resolved by file type/platform;
   if no release is available, the fallback is the releases page. */
const RELEASE_PAGE = "https://github.com/tatitoxt/agent-canvas/releases/latest";
const RELEASE_API = "https://api.github.com/repos/tatitoxt/agent-canvas/releases/latest";

const ASSET_RULES = {
  macos: [
    { pattern: /(?:macos|darwin|apple|aarch64|arm64).*\.dmg$/i, score: 3 },
    { pattern: /\.dmg$/i, score: 1 },
  ],
  windows: [
    { pattern: /(?:windows|win|x64|x86_64|setup|nsis).*\.(?:exe|msi)$/i, score: 3 },
    { pattern: /\.(?:exe|msi)$/i, score: 1 },
  ],
  linux: [
    { pattern: /(?:linux|x86_64|amd64).*\.(?:AppImage|deb)$/i, score: 3 },
    { pattern: /\.(?:AppImage|deb)$/i, score: 1 },
  ],
};

const resolvedDownloads = { macos: null, windows: null, linux: null };

function bestAsset(assets, platform) {
  let best = null;
  let bestScore = 0;
  for (const asset of assets) {
    const name = asset.name || "";
    for (const rule of ASSET_RULES[platform]) {
      if (rule.pattern.test(name) && rule.score > bestScore) {
        best = asset;
        bestScore = rule.score;
      }
    }
  }
  return best;
}

const downloadResolution = (async () => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const response = await fetch(RELEASE_API, {
      headers: { Accept: "application/vnd.github+json" },
      signal: controller.signal,
    });
    if (!response.ok) return;
    const release = await response.json();
    const assets = Array.isArray(release.assets) ? release.assets : [];
    for (const platform of Object.keys(resolvedDownloads)) {
      const asset = bestAsset(assets, platform);
      if (asset?.browser_download_url) resolvedDownloads[platform] = asset.browser_download_url;
    }
  } catch {
    // Offline, rate-limited, or no published release: keep the fallback.
  } finally {
    clearTimeout(timeout);
  }
})();

async function downloadUrl(platform) {
  await downloadResolution;
  return resolvedDownloads[platform] || RELEASE_PAGE;
}

// Inject brand token everywhere.
document.querySelectorAll("[data-brand]").forEach((el) => {
  el.textContent = el.textContent.replace(/\[\[BRAND\]\]/g, BRAND);
});
document.querySelectorAll('meta[content*="[[BRAND]]"]').forEach((el) => {
  el.setAttribute("content", (el.getAttribute("content") || "").replace(/\[\[BRAND\]\]/g, BRAND));
});
document.title = document.title.replace(/\[\[BRAND\]\]/g, BRAND);
document.getElementById("year").textContent = new Date().getFullYear();

// Download flow: informational modal first, download only after OK.
const veil = document.getElementById("dl-veil");
if (veil) {
  const okBtn = document.getElementById("dl-ok");
  const cancelBtn = document.getElementById("dl-cancel");
  let pendingPlatform = null;
  let restoreFocusTo = null;

  document.querySelectorAll("[data-download]").forEach((btn) => {
    btn.addEventListener("click", () => {
      pendingPlatform = btn.dataset.download;
      restoreFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : btn;
      veil.classList.add("open");
      okBtn.focus();
    });
  });

  function closeModal() {
    veil.classList.remove("open");
    pendingPlatform = null;
    restoreFocusTo?.focus?.();
    restoreFocusTo = null;
  }

  okBtn.addEventListener("click", async () => {
    if (pendingPlatform) {
      const url = await downloadUrl(pendingPlatform);
      const a = document.createElement("a");
      a.href = url;
      if (url === RELEASE_PAGE) a.target = "_blank";
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    closeModal();
  });

  cancelBtn.addEventListener("click", closeModal);
  veil.addEventListener("click", (e) => {
    if (e.target === veil) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (!veil.classList.contains("open")) return;
    if (e.key === "Escape") {
      closeModal();
      return;
    }
    if (e.key !== "Tab") return;
    const focusable = Array.from(veil.querySelectorAll("button:not([disabled]), a[href]"));
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    } else if (!veil.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  });
}

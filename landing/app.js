/* ============================================================
   BRAND TOKEN — cambiar UNA sola constante cuando haya nombre.
   Todo el sitio usa [[BRAND]] en el HTML y este script lo
   reemplaza en todos los nodos con [data-brand] + <title>.
   ============================================================ */
const BRAND = "[[BRAND]]";

/* URLs de descarga — apuntan al último release de GitHub.
   Ajustar los nombres de los assets si cambian en el release. */
const RELEASES = "https://github.com/tatitoxt/agent-canvas/releases/latest/download/";
const DOWNLOAD_URLS = {
  macos: RELEASES + "agent-canvas-macos-aarch64.dmg",
  windows: RELEASES + "agent-canvas-windows-x64-setup.exe",
};

// Inject brand token everywhere.
document.querySelectorAll("[data-brand]").forEach((el) => {
  el.textContent = el.textContent.replace(/\[\[BRAND\]\]/g, BRAND);
});
document.title = document.title.replace(/\[\[BRAND\]\]/g, BRAND);
document.getElementById("year").textContent = new Date().getFullYear();

// Download flow: informational modal first, download only after OK.
const veil = document.getElementById("dl-veil");
if (veil) {
  const okBtn = document.getElementById("dl-ok");
  const cancelBtn = document.getElementById("dl-cancel");
  let pendingUrl = null;

  document.querySelectorAll("[data-download]").forEach((btn) => {
    btn.addEventListener("click", () => {
      pendingUrl = DOWNLOAD_URLS[btn.dataset.download];
      veil.classList.add("open");
    });
  });

  function closeModal() {
    veil.classList.remove("open");
    pendingUrl = null;
  }

  okBtn.addEventListener("click", () => {
    if (pendingUrl) {
      const a = document.createElement("a");
      a.href = pendingUrl;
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
    if (e.key === "Escape" && veil.classList.contains("open")) closeModal();
  });
}

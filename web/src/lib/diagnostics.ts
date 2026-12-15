/** Bounded, local-only diagnostics used by error recovery and support export.
 * Reports are generated only when the operator asks; nothing is uploaded. */

export type DiagnosticEvent = {
  id: number;
  at: string;
  source: string;
  message: string;
  stack?: string;
  componentStack?: string;
};

const MAX_EVENTS = 40;
const MAX_TEXT = 8_000;
const STORAGE_KEY = "siurana-diagnostics-v1";
let nextId = 1;
let installed = false;
let storageLoaded = false;
const events: DiagnosticEvent[] = [];

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function validStoredEvent(value: unknown): value is DiagnosticEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Partial<DiagnosticEvent>;
  return typeof event.id === "number"
    && typeof event.at === "string"
    && typeof event.source === "string"
    && typeof event.message === "string";
}

/** Restore the bounded buffer across reloads in the same tab. sessionStorage
 * is deliberate: crashes remain exportable after recovery without turning
 * diagnostics into persistent cross-session telemetry. */
function ensureStoredEventsLoaded(): void {
  if (storageLoaded) return;
  storageLoaded = true;
  const store = storage();
  if (!store) return;
  try {
    const parsed: unknown = JSON.parse(store.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return;
    const restored = parsed.filter(validStoredEvent).slice(-MAX_EVENTS).map((event) => ({
      ...event,
      message: redactDiagnosticText(event.message),
      stack: event.stack ? redactDiagnosticText(event.stack) : undefined,
      componentStack: event.componentStack ? redactDiagnosticText(event.componentStack) : undefined,
    }));
    events.push(...restored);
    nextId = Math.max(0, ...events.map((event) => event.id)) + 1;
  } catch {
    // Corrupt diagnostics must never block app startup.
  }
}

function persistEvents(): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(events));
  } catch {
    // Quota/permission failures are non-fatal; the in-memory buffer still works.
  }
}

/** Redact credential-shaped text before storing or exporting diagnostics.
 * The report is user-initiated, but errors can still quote URLs or headers. */
export function redactDiagnosticText(input: string): string {
  return input
    .replace(/#token=[^\s&]+/gi, "#token=[redacted]")
    .replace(/([?&]token=)[^\s&]+/gi, "$1[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]+\b/g, "xox*-[redacted]")
    .replace(/\bxapp-[A-Za-z0-9-]+\b/g, "xapp-[redacted]")
    .replace(/\bya29\.[A-Za-z0-9._-]+\b/g, "ya29.[redacted]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+\b/g, "gh*_[redacted]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, "github_pat_[redacted]")
    .replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g, "sk-[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, "AIza[redacted]")
    .slice(0, MAX_TEXT);
}

function describe(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) {
    return {
      message: redactDiagnosticText(error.message || error.name),
      stack: error.stack ? redactDiagnosticText(error.stack) : undefined,
    };
  }
  if (typeof error === "string") return { message: redactDiagnosticText(error) };
  try {
    return { message: redactDiagnosticText(JSON.stringify(error) ?? String(error)) };
  } catch {
    return { message: redactDiagnosticText(String(error)) };
  }
}

export function recordDiagnosticError(source: string, error: unknown, componentStack?: string): DiagnosticEvent {
  ensureStoredEventsLoaded();
  const detail = describe(error);
  const event: DiagnosticEvent = {
    id: nextId++,
    at: new Date().toISOString(),
    source,
    message: detail.message,
    stack: detail.stack,
    componentStack: componentStack ? redactDiagnosticText(componentStack) : undefined,
  };
  events.push(event);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  persistEvents();
  return event;
}

export function diagnosticEvents(): DiagnosticEvent[] {
  ensureStoredEventsLoaded();
  return events.map((event) => ({ ...event }));
}

export function clearDiagnosticEventsForTests(): void {
  events.splice(0, events.length);
  nextId = 1;
  try {
    storage()?.removeItem(STORAGE_KEY);
  } catch {
    // Test cleanup best effort only.
  }
}

/** Install process-wide browser error capture once. Render errors are also
 * reported by ErrorBoundary with their component stack; these listeners catch
 * everything outside React's render tree, especially unhandled rejections. */
export function installDiagnostics(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("error", (event) => {
    recordDiagnosticError("window", event.error ?? event.message);
  });
  window.addEventListener("unhandledrejection", (event) => {
    recordDiagnosticError("unhandled rejection", event.reason);
  });
}

export type DiagnosticsSummary = {
  appMode: string;
  connected: boolean;
  canvasId?: string;
  activeBoard?: string;
  boardCount: number;
  agentCount: number;
  panelCount: number;
  notificationCount: number;
};

export function buildDiagnosticsReport(summary: DiagnosticsSummary): string {
  const location = typeof window === "undefined"
    ? "unavailable"
    // Deliberately no query string or fragment: daemon tokens can live there.
    : `${window.location.origin}${window.location.pathname}`;
  return JSON.stringify({
    format: "siurana-diagnostics",
    version: 1,
    generatedAt: new Date().toISOString(),
    environment: {
      appVersion: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev",
      location,
      userAgent: typeof navigator === "undefined" ? "unavailable" : navigator.userAgent,
      language: typeof navigator === "undefined" ? "unavailable" : navigator.language,
      viewport: typeof window === "undefined" ? "unavailable" : `${window.innerWidth}x${window.innerHeight}`,
      summary,
    },
    events: diagnosticEvents(),
  }, null, 2);
}

export function diagnosticsFilename(): string {
  return `siurana-diagnostics-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
}

export function downloadDiagnosticsReport(report: string): void {
  const blob = new Blob([report], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = diagnosticsFilename();
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

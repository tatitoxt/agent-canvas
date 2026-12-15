import { Component, type CSSProperties, type ReactNode } from "react";
import { recordDiagnosticError } from "../lib/diagnostics";
import { currentDiagnosticsReport, exportDiagnosticsReport } from "../lib/diagnosticsReport";
import { resetRejectedLazyChunks } from "../lib/retryableLazy";

type BoundaryVariant = "app" | "panel" | "overlay";

type Props = {
  children: ReactNode;
  source: string;
  variant: BoundaryVariant;
  onClose?: () => void;
};

type State = {
  error: Error | null;
  dismissed: boolean;
  feedback: string | null;
};

/** Local recovery boundary. The app has no error telemetry: every failure is
 * kept in the bounded local diagnostics buffer and shown only to the operator. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, dismissed: false, feedback: null };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error, dismissed: false };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    recordDiagnosticError(this.props.source, error, info.componentStack ?? undefined);
  }

  reset = () => {
    resetRejectedLazyChunks();
    this.setState({ error: null, dismissed: false, feedback: null });
  };
  dismiss = () => this.setState({ dismissed: true });

  copyReport = async () => {
    try {
      await navigator.clipboard.writeText(currentDiagnosticsReport());
      this.setState({ feedback: "Diagnostics copied." });
    } catch {
      this.setState({ feedback: "Clipboard unavailable — download the report instead." });
    }
  };

  downloadReport = async () => {
    try {
      const result = await exportDiagnosticsReport(currentDiagnosticsReport());
      this.setState({
        feedback: result.status === "cancelled"
          ? "Diagnostics export canceled."
          : result.status === "saved"
            ? "Diagnostics report saved."
            : "Diagnostics report downloaded.",
      });
    } catch {
      this.setState({ feedback: "Could not save the diagnostics report." });
    }
  };

  render() {
    const { error, dismissed } = this.state;
    if (!error) return this.props.children;
    if (dismissed) return null;

    if (this.props.variant === "app") {
      return (
        <div role="alert" style={{
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          background: "var(--cv-bg, #0e0e10)",
          color: "var(--cv-text-main, #ececec)",
          fontFamily: "var(--cv-font, sans-serif)",
        }}>
          <div className="glass-panel" style={{ maxWidth: 520, padding: 22, borderRadius: 14 }}>
            <div style={{ fontSize: 18, fontWeight: 650, marginBottom: 8 }}>Siurana hit an unexpected error</div>
            <div style={{ fontSize: 13, color: "var(--cv-ink-dim)", lineHeight: 1.45, marginBottom: 12 }}>
              The error was kept in the local diagnostics report. Reloading preserves board state stored by the daemon.
            </div>
            <pre aria-label="Error details" style={{
              margin: "0 0 14px",
              maxHeight: 150,
              overflow: "auto",
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              fontSize: 11,
              color: "var(--cv-ink)",
            }}>{error.message}</pre>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button className="glass" type="button" onClick={() => void this.copyReport()} style={buttonStyle}>
                copy report
              </button>
              <button className="glass" type="button" onClick={() => void this.downloadReport()} style={buttonStyle}>
                download report
              </button>
              <button className="glass" type="button" onClick={() => window.location.reload()} style={buttonStyle}>
                reload app
              </button>
            </div>
            {this.state.feedback && (
              <div role="status" style={{ marginTop: 10, fontSize: 11, color: "var(--cv-accent)" }}>
                {this.state.feedback}
              </div>
            )}
          </div>
        </div>
      );
    }

    const panel = this.props.variant === "panel";
    return (
      <div role="alert" style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        padding: 14,
        textAlign: "center",
        color: "var(--cv-ink-dim)",
        fontSize: "var(--cv-text-xxs)",
        ...(panel ? {} : {
          position: "fixed",
          right: 16,
          bottom: 16,
          zIndex: 10000,
          width: 280,
          borderRadius: 10,
          background: "var(--cv-panel, #17181b)",
          border: "1px solid var(--cv-glass-edge)",
        }),
      }}>
        <strong style={{ color: "var(--cv-text-main)" }}>{panel ? "Panel crashed" : "Overlay crashed"}</strong>
        <span style={{ maxHeight: 68, overflow: "auto", overflowWrap: "anywhere" }}>{error.message}</span>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "center" }}>
          <button className="glass" type="button" onClick={this.reset} style={buttonStyle}>try again</button>
          <button className="glass" type="button" onClick={() => window.location.reload()} style={buttonStyle}>reload app</button>
          {this.props.onClose ? (
            <button className="glass" type="button" onClick={this.props.onClose} style={buttonStyle}>{panel ? "close panel" : "close overlay"}</button>
          ) : (
            <button className="glass" type="button" onClick={this.dismiss} style={buttonStyle}>dismiss</button>
          )}
        </div>
      </div>
    );
  }
}

const buttonStyle: CSSProperties = {
  padding: "7px 10px",
  border: "none",
  cursor: "pointer",
  fontSize: "var(--cv-text-xxs)",
  color: "var(--cv-ink)",
};

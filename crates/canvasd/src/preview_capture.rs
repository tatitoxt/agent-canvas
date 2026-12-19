//! Operator-authorized web-preview screenshots in an isolated controlled browser.
//!
//! The interface is deliberately small: validate one HTTP(S) URL and viewport,
//! produce one PNG plus its bytes. Browser discovery, process lifetime,
//! temporary-profile cleanup, timeout handling and artifact-file hardening stay
//! inside this module so callers cannot accidentally weaken the capture rules.

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use crate::paths;
use crate::protocol::SnapshotArtifact;
use crate::store::{Store, MAX_IMAGE_ARTIFACT_BYTES};

const CAPTURE_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_CONCURRENT_CAPTURES: usize = 2;
static ACTIVE_CAPTURES: AtomicUsize = AtomicUsize::new(0);

struct CaptureSlot;

impl CaptureSlot {
    fn acquire() -> Option<Self> {
        loop {
            let active = ACTIVE_CAPTURES.load(Ordering::Acquire);
            if active >= MAX_CONCURRENT_CAPTURES {
                return None;
            }
            if ACTIVE_CAPTURES
                .compare_exchange(active, active + 1, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                return Some(Self);
            }
        }
    }
}

impl Drop for CaptureSlot {
    fn drop(&mut self) {
        ACTIVE_CAPTURES.fetch_sub(1, Ordering::AcqRel);
    }
}
const MIN_VIEWPORT_WIDTH: u32 = 320;
const MAX_VIEWPORT_WIDTH: u32 = 3840;
const MIN_VIEWPORT_HEIGHT: u32 = 240;
const MAX_VIEWPORT_HEIGHT: u32 = 2160;

pub struct PreviewCaptureRequest {
    pub url: String,
    pub width: u32,
    pub height: u32,
    pub artifact_dir: PathBuf,
    /// Test/operator override. Production callers pass None so the module uses
    /// CANVAS_CONTROLLED_BROWSER or conservative system-browser discovery.
    pub browser: Option<String>,
}

#[derive(Debug)]
pub struct CapturedPreview {
    pub path: PathBuf,
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub browser: String,
}

pub fn capture_preview_screenshot(
    request: PreviewCaptureRequest,
) -> Result<CapturedPreview, String> {
    let _slot = CaptureSlot::acquire()
        .ok_or_else(|| "another controlled browser capture is still running".to_string())?;
    validate_viewport(request.width, request.height)?;
    let url = validate_capture_url(&request.url)?;
    let browser = resolve_browser(request.browser.as_deref())?;
    std::fs::create_dir_all(&request.artifact_dir)
        .map_err(|e| format!("cannot create preview capture directory: {e}"))?;

    let temp = tempfile::tempdir().map_err(|e| format!("cannot create browser workspace: {e}"))?;
    let profile = temp.path().join("profile");
    let output = temp.path().join("capture.png");
    let stderr_path = temp.path().join("browser-stderr.log");
    let stderr_file = std::fs::File::create(&stderr_path)
        .map_err(|e| format!("cannot create browser diagnostics file: {e}"))?;

    let mut command = Command::new(&browser);
    command
        .arg("--headless=new")
        .arg("--disable-gpu")
        .arg("--disable-dev-shm-usage")
        .arg("--disable-extensions")
        .arg("--disable-background-networking")
        .arg("--disable-sync")
        .arg("--metrics-recording-only")
        .arg("--mute-audio")
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg(format!(
            "--window-size={},{}",
            request.width, request.height
        ))
        .arg(format!("--screenshot={}", output.display()))
        .arg("--virtual-time-budget=1500")
        .arg(&url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(stderr_file));

    let mut child = command
        .spawn()
        .map_err(|e| format!("controlled browser failed to start: {e}"))?;
    let deadline = Instant::now() + CAPTURE_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("controlled browser capture timed out".into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(e) => return Err(format!("controlled browser wait failed: {e}")),
        }
    };
    if !status.success() {
        let detail = std::fs::read(&stderr_path)
            .ok()
            .map(|bytes| {
                String::from_utf8_lossy(&bytes)
                    .trim()
                    .chars()
                    .take(240)
                    .collect::<String>()
            })
            .filter(|text| !text.is_empty());
        return Err(match detail {
            Some(detail) => format!("controlled browser capture failed ({status}): {detail}"),
            None => format!("controlled browser capture failed ({status})"),
        });
    }

    let bytes = std::fs::read(&output)
        .map_err(|e| format!("controlled browser did not produce a screenshot: {e}"))?;
    if bytes.is_empty() {
        return Err("controlled browser produced an empty screenshot".into());
    }
    if bytes.len() > MAX_IMAGE_ARTIFACT_BYTES {
        return Err(format!(
            "controlled browser screenshot is too large ({} bytes)",
            bytes.len()
        ));
    }
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("controlled browser output is not a PNG screenshot".into());
    }

    let filename = format!("web-preview-capture-{}.png", uuid::Uuid::new_v4().simple());
    let path = request.artifact_dir.join(filename);
    std::fs::write(&path, &bytes).map_err(|e| format!("cannot store preview capture: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }

    Ok(CapturedPreview {
        path,
        bytes,
        width: request.width,
        height: request.height,
        browser: browser.to_string_lossy().to_string(),
    })
}

pub struct RegisteredPreviewCapture {
    pub artifact: SnapshotArtifact,
    pub width: u32,
    pub height: u32,
    pub byte_len: usize,
}

/// Register one completed capture as durable visual evidence. The artifact
/// keeps both the stable local path (usable by terminal agents) and the image
/// blob (usable by native/web artifact viewers). Provenance intentionally uses
/// the origin rather than the full URL so query-string credentials do not get
/// copied into another durable field.
pub fn register_preview_capture(
    store: &Store,
    capture: CapturedPreview,
    board_id: Option<String>,
    url: &str,
) -> Result<RegisteredPreviewCapture, String> {
    let artifact_id = format!("art-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let board = board_id.unwrap_or_else(|| "main".to_string());
    let title = capture_title(url);
    let origin = capture_origin(url);
    let text = format!(
        "fresh controlled-browser capture\norigin: {origin}\nviewport: {}x{}\nauthorization: explicit operator capture action",
        capture.width, capture.height
    );
    let path = capture.path.to_string_lossy().to_string();
    let byte_len = capture.bytes.len();
    if let Err(error) = store.artifact_created_with_blob(
        &artifact_id,
        &board,
        None,
        "web-preview-capture",
        &title,
        Some(&path),
        Some(&text),
        Some("image/png"),
        Some(&capture.bytes),
    ) {
        let _ = std::fs::remove_file(&capture.path);
        return Err(error.to_string());
    }

    Ok(RegisteredPreviewCapture {
        artifact: SnapshotArtifact {
            artifact_id,
            board_id: board,
            agent_id: None,
            agent_name: None,
            kind: "web-preview-capture".into(),
            title,
            path: Some(path),
            text: Some(text),
            created_at: String::new(),
            mime: Some("image/png".into()),
            has_blob: true,
        },
        width: capture.width,
        height: capture.height,
        byte_len,
    })
}

fn capture_title(url: &str) -> String {
    let host = reqwest::Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(str::to_string))
        .unwrap_or_else(|| "preview".into());
    format!("Web preview capture · {host}")
}

fn capture_origin(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .map(|parsed| parsed.origin().ascii_serialization())
        .unwrap_or_else(|| "unknown".into())
}

fn validate_viewport(width: u32, height: u32) -> Result<(), String> {
    if !(MIN_VIEWPORT_WIDTH..=MAX_VIEWPORT_WIDTH).contains(&width)
        || !(MIN_VIEWPORT_HEIGHT..=MAX_VIEWPORT_HEIGHT).contains(&height)
    {
        return Err(format!(
            "viewport must be within {MIN_VIEWPORT_WIDTH}x{MIN_VIEWPORT_HEIGHT} and {MAX_VIEWPORT_WIDTH}x{MAX_VIEWPORT_HEIGHT}"
        ));
    }
    Ok(())
}

fn validate_capture_url(raw: &str) -> Result<String, String> {
    let parsed =
        reqwest::Url::parse(raw).map_err(|_| "preview URL must be absolute".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("preview capture only supports http and https URLs".into());
    }
    if parsed.host_str().is_none() {
        return Err("preview URL must include a host".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("preview capture does not accept URLs with embedded credentials".into());
    }
    Ok(parsed.to_string())
}

fn resolve_browser(explicit: Option<&str>) -> Result<PathBuf, String> {
    let configured = explicit
        .map(str::to_string)
        .or_else(|| std::env::var("CANVAS_CONTROLLED_BROWSER").ok())
        .filter(|value| !value.trim().is_empty());
    if let Some(configured) = configured {
        let configured = configured.trim();
        let path = PathBuf::from(configured);
        if path.components().count() > 1 {
            return path
                .is_file()
                .then_some(path)
                .ok_or_else(|| format!("controlled browser is not executable at {configured}"));
        }
        return paths::binary_on_path(configured)
            .then_some(path)
            .ok_or_else(|| format!("controlled browser is not on PATH: {configured}"));
    }

    for name in [
        "chromium",
        "chromium-browser",
        "google-chrome",
        "google-chrome-stable",
        "chrome",
        "microsoft-edge",
    ] {
        if paths::binary_on_path(name) {
            return Ok(PathBuf::from(name));
        }
    }
    for path in [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
        "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
        "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    ] {
        let candidate = PathBuf::from(path);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    Err("controlled browser is unavailable; install Chromium/Chrome or set CANVAS_CONTROLLED_BROWSER".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;

    const PNG_1X1: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    #[cfg(unix)]
    fn shell_quote(path: &std::path::Path) -> String {
        format!("'{}'", path.display().to_string().replace('\'', "'\\''"))
    }

    #[cfg(unix)]
    fn fake_browser(
        root: &std::path::Path,
        png: &std::path::Path,
        args_log: &std::path::Path,
    ) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let script = root.join("fake-browser.sh");
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\nout=\"\"\nfor arg in \"$@\"; do\n  case \"$arg\" in\n    --screenshot=*) out=\"${{arg#--screenshot=}}\" ;;\n  esac\n  printf '%s\\n' \"$arg\" >> {}\ndone\nprintf '%s\\n' \"$1\" >/dev/null\ncp {} \"$out\"\n",
                shell_quote(args_log),
                shell_quote(png),
            ),
        )
        .unwrap();
        use base64::Engine;
        std::fs::write(
            png,
            base64::engine::general_purpose::STANDARD
                .decode(PNG_1X1)
                .unwrap(),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        script
    }

    #[test]
    fn rejects_non_http_urls_and_embedded_credentials() {
        for url in [
            "file:///tmp/a.png",
            "javascript:alert(1)",
            "https://user@example.com",
            "https://user:pass@example.com",
            "not-a-url",
        ] {
            assert!(validate_capture_url(url).is_err(), "{url}");
        }
        assert_eq!(
            validate_capture_url("http://127.0.0.1:3100/preview#top").unwrap(),
            "http://127.0.0.1:3100/preview#top"
        );
    }

    #[test]
    fn rejects_unreasonable_viewports() {
        assert!(validate_viewport(319, 800).is_err());
        assert!(validate_viewport(3841, 800).is_err());
        assert!(validate_viewport(1280, 239).is_err());
        assert!(validate_viewport(1280, 2161).is_err());
        assert!(validate_viewport(1280, 800).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn captures_with_an_isolated_controlled_browser_process() {
        let root = tempfile::tempdir().unwrap();
        let png = root.path().join("source.png");
        let artifacts = root.path().join("artifacts");
        let args_log = root.path().join("args.log");
        let browser = fake_browser(root.path(), &png, &args_log);

        let captured = capture_preview_screenshot(PreviewCaptureRequest {
            url: "http://127.0.0.1:3100/preview".into(),
            width: 800,
            height: 600,
            artifact_dir: artifacts.clone(),
            browser: Some(browser.to_string_lossy().to_string()),
        })
        .unwrap();

        assert!(captured.path.starts_with(&artifacts));
        assert!(captured.path.is_file());
        assert!(captured.bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
        let args = std::fs::read_to_string(args_log).unwrap();
        assert!(args.contains("--headless=new"));
        assert!(args.contains("--window-size=800,600"));
        assert!(args.contains("--user-data-dir="));
        assert!(args.contains("--screenshot="));
        assert!(args.contains("http://127.0.0.1:3100/preview"));
    }

    #[test]
    fn registers_capture_as_durable_image_evidence_without_query_provenance() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        let png_bytes = base64::engine::general_purpose::STANDARD
            .decode(PNG_1X1)
            .unwrap();
        let path = root.path().join("capture.png");
        std::fs::write(&path, &png_bytes).unwrap();
        let registered = register_preview_capture(
            &store,
            CapturedPreview {
                path: path.clone(),
                bytes: png_bytes.clone(),
                width: 800,
                height: 600,
                browser: "fake".into(),
            },
            Some("main".into()),
            "http://127.0.0.1:3100/preview?token=secret#frag",
        )
        .unwrap();

        assert_eq!(registered.width, 800);
        assert_eq!(registered.height, 600);
        assert_eq!(registered.byte_len, png_bytes.len());
        assert_eq!(registered.artifact.kind, "web-preview-capture");
        assert_eq!(registered.artifact.mime.as_deref(), Some("image/png"));
        assert!(registered.artifact.has_blob);
        assert_eq!(registered.artifact.path.as_deref(), path.to_str());
        let text = registered.artifact.text.as_deref().unwrap();
        assert!(text.contains("fresh controlled-browser capture"));
        assert!(text.contains("origin: http://127.0.0.1:3100"));
        assert!(!text.contains("token=secret"));
        let (_title, mime, blob) = store
            .artifact_blob(&registered.artifact.artifact_id)
            .unwrap()
            .unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!(blob, png_bytes);
    }

    #[cfg(unix)]
    #[test]
    fn missing_explicit_browser_fails_closed() {
        let root = tempfile::tempdir().unwrap();
        let error = capture_preview_screenshot(PreviewCaptureRequest {
            url: "https://example.com".into(),
            width: 800,
            height: 600,
            artifact_dir: root.path().join("artifacts"),
            browser: Some(
                root.path()
                    .join("missing-browser")
                    .to_string_lossy()
                    .to_string(),
            ),
        })
        .unwrap_err();
        assert!(error.contains("controlled browser is not executable"));
    }
}

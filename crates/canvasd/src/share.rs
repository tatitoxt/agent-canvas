//! Share-by-link primitives: publish artifact bytes at an unguessable URL
//! that lives only while the app runs (Deska's "publish by link"). One
//! implementation feeding both the daemon's `/api/share` + `/share/{id}`
//! routes and the Tauri shell's embedded share server — a link produced
//! by either runtime behaves identically in the browser.

use base64::Engine;

/// Published bytes are capped — shares are artifacts, not file transfer.
pub const MAX_SHARE_BYTES: usize = 8 * 1024 * 1024;
/// Bound the in-memory share cache for the lifetime of one runtime.
pub const MAX_SHARED_ARTIFACTS: usize = 128;
pub const MAX_SHARED_BYTES: usize = 64 * 1024 * 1024;

/// Check the aggregate count and byte budget before retaining another share.
pub fn can_store_share(existing_count: usize, existing_bytes: usize, new_bytes: usize) -> bool {
    existing_count < MAX_SHARED_ARTIFACTS
        && existing_bytes
            .checked_add(new_bytes)
            .is_some_and(|total| total <= MAX_SHARED_BYTES)
}

/// Unguessable share id: 16 hex chars of a v4 uuid (64 bits). The id is
/// the capability — the serving endpoint is unauthenticated by design, so
/// the entropy here is the whole access-control story.
pub fn new_share_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..16].to_string()
}

/// Why a share body was rejected — the daemon maps these to distinct HTTP
/// statuses (413 vs 400), so the variants stay machine-readable rather
/// than collapsing into one error string.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecodeError {
    TooLarge,
    BadBase64,
}

impl DecodeError {
    pub fn message(self) -> &'static str {
        match self {
            DecodeError::TooLarge => "share too large",
            DecodeError::BadBase64 => "bad base64",
        }
    }
}

impl std::fmt::Display for DecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

/// A fully validated share ready to insert into the runtime's cache:
/// decoded body, normalized metadata, fresh id. Produced by `prepare`,
/// the shared creation core behind the daemon's `POST /api/share` and
/// the Tauri `share_create` command.
pub struct Prepared {
    pub id: String,
    pub title: String,
    pub mime: String,
    pub body: Vec<u8>,
}

/// Why share creation was rejected. `TooLarge`/`BadBase64` mirror
/// `DecodeError`; `StoreFull` is the aggregate cache budget. The daemon
/// maps these to distinct HTTP statuses, the Tauri command to distinct
/// message strings — variants stay machine-readable for both.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreateError {
    TooLarge,
    BadBase64,
    StoreFull,
}

impl CreateError {
    pub fn message(self) -> &'static str {
        match self {
            CreateError::TooLarge => "share too large",
            CreateError::BadBase64 => "bad base64",
            CreateError::StoreFull => "share storage limit reached",
        }
    }
}

impl std::fmt::Display for CreateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

/// Validate and normalize a share creation request: decode the base64
/// body, apply the per-share cap, check the aggregate cache budget,
/// normalize metadata and mint the id. Callers insert the result into
/// their own share map and build the runtime-specific URL.
pub fn prepare(
    title: &str,
    mime: &str,
    b64: &str,
    existing_count: usize,
    existing_bytes: usize,
) -> Result<Prepared, CreateError> {
    let body = decode_body(b64).map_err(|e| match e {
        DecodeError::TooLarge => CreateError::TooLarge,
        DecodeError::BadBase64 => CreateError::BadBase64,
    })?;
    if !can_store_share(existing_count, existing_bytes, body.len()) {
        return Err(CreateError::StoreFull);
    }
    Ok(Prepared {
        id: new_share_id(),
        title: normalize_title(title),
        mime: normalize_mime(mime),
        body,
    })
}

/// Decode the client's base64 body, rejecting anything over the cap.
pub fn decode_body(b64: &str) -> Result<Vec<u8>, DecodeError> {
    match base64::engine::general_purpose::STANDARD.decode(b64) {
        Ok(b) if b.len() <= MAX_SHARE_BYTES => Ok(b),
        Ok(_) => Err(DecodeError::TooLarge),
        Err(_) => Err(DecodeError::BadBase64),
    }
}

/// Empty titles publish as "artifact" — the filename in the browser tab
/// still reads sensibly when the caller had nothing better.
pub fn normalize_title(title: &str) -> String {
    if title.trim().is_empty() {
        "artifact".to_string()
    } else {
        title.to_string()
    }
}

pub fn normalize_mime(mime: &str) -> String {
    if mime.trim().is_empty() {
        "application/octet-stream".to_string()
    } else {
        mime.to_string()
    }
}

/// Content-Disposition for the served bytes: inline preview with a .pdf
/// filename — shares are PDFs in practice, and the browser's save dialog
/// should not have to guess the extension. Quotes are stripped so a title
/// can't break out of the header value. (The daemon historically produced
/// a trailing dot for titles already ending in `.pdf`; this is the
/// intended form of the same logic.)
pub fn content_disposition(title: &str) -> String {
    content_disposition_mode(title, "inline")
}

fn content_disposition_mode(title: &str, mode: &str) -> String {
    // The filename lands in a response header value: quotes could break
    // out of the quoted-string, and CR/LF/control bytes are how response
    // splitting injects whole extra headers. Both classes are stripped —
    // a hostile share title must never shape the response beyond its
    // intended filename.
    let name: String = title
        .chars()
        .filter(|c| *c != '"' && !c.is_control())
        .collect();
    if mode == "attachment" {
        // A download must keep the uploader's real filename: appending
        // `.pdf` to `report.html` would produce `report.html.pdf`, lying
        // about what the bytes are. The `.pdf` convention below is only
        // for inline previews, where shares are PDFs in practice.
        return format!("attachment; filename=\"{name}\"");
    }
    if name.ends_with(".pdf") {
        format!("{mode}; filename=\"{name}\"")
    } else {
        format!("{mode}; filename=\"{name}.pdf\"")
    }
}

/// Mime types a browser renders without executing attacker-controlled
/// active content. Everything else — `text/html`, `image/svg+xml`,
/// `*xml*` types browsers can be coerced into running, unknown types —
/// must become a download, because a share link is opened by phones and
/// other machines on the LAN: a page executing on the daemon's origin
/// can drive the whole board (spawn agents = arbitrary commands on the
/// host) with a token lifted out of any agent PTY, and the viewer's
/// browser becomes a pivot into their own network. PDF readers, static
/// images and plain text carry no such capability.
pub fn inline_safe(mime: &str) -> bool {
    canonical_inline_mime(mime).is_some()
}

/// The whitelisted essence of a passive mime, or None for active/unknown
/// types. Parameters are dropped entirely: serving must never echo the
/// uploader's raw mime string, because browser content-type parsing does
/// not match a naive split — a crafted parameter or malformed remainder
/// can change how the bytes are interpreted, and any control bytes in it
/// would land in a response header. The canonical form is the only string
/// that is provably what the browser renders.
fn canonical_inline_mime(mime: &str) -> Option<&'static str> {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "application/pdf" => Some("application/pdf"),
        "image/png" => Some("image/png"),
        "image/jpeg" => Some("image/jpeg"),
        "image/gif" => Some("image/gif"),
        "image/webp" => Some("image/webp"),
        "image/avif" => Some("image/avif"),
        "image/bmp" => Some("image/bmp"),
        "image/x-icon" => Some("image/x-icon"),
        "text/plain" => Some("text/plain"),
        _ => None,
    }
}

/// How the bytes must be served: `(content_type, content_disposition)`.
/// Safe types render inline with their own mime; anything else degrades
/// to an octet-stream attachment — the viewer can still download exactly
/// what was shared, it just never executes in the daemon's origin.
pub fn serve_as(title: &str, mime: &str) -> (String, String) {
    match canonical_inline_mime(mime) {
        Some(canonical) => (canonical.to_string(), content_disposition(title)),
        None => (
            "application/octet-stream".to_string(),
            content_disposition_mode(title, "attachment"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_ids_are_16_hex_chars_and_unique() {
        let a = new_share_id();
        let b = new_share_id();
        assert_eq!(a.len(), 16);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn decode_body_accepts_valid_base64_within_the_cap() {
        let body = decode_body("aGVsbG8=").unwrap();
        assert_eq!(body, b"hello");
    }

    #[test]
    fn decode_body_rejects_bad_base64_and_oversized_payloads() {
        assert_eq!(decode_body("!!!not-base64!!!"), Err(DecodeError::BadBase64));
        let oversized =
            base64::engine::general_purpose::STANDARD.encode(vec![0u8; MAX_SHARE_BYTES + 1]);
        assert_eq!(decode_body(&oversized), Err(DecodeError::TooLarge));
        // Exactly at the cap is fine — the limit is a cap, not a fencepost.
        let at_cap = base64::engine::general_purpose::STANDARD.encode(vec![0u8; MAX_SHARE_BYTES]);
        assert!(decode_body(&at_cap).is_ok());
    }

    #[test]
    fn share_cache_budget_caps_count_bytes_and_overflow() {
        assert!(can_store_share(0, 0, MAX_SHARE_BYTES));
        assert!(!can_store_share(MAX_SHARED_ARTIFACTS, 0, 0));
        assert!(!can_store_share(0, MAX_SHARED_BYTES, 1));
        assert!(can_store_share(
            0,
            MAX_SHARED_BYTES - MAX_SHARE_BYTES,
            MAX_SHARE_BYTES
        ));
        assert!(!can_store_share(0, usize::MAX, 1));
    }

    #[test]
    fn blank_titles_and_mimes_fall_back_to_defaults() {
        assert_eq!(normalize_title(""), "artifact");
        assert_eq!(normalize_title("   "), "artifact");
        assert_eq!(normalize_title("digest"), "digest");
        assert_eq!(normalize_mime(""), "application/octet-stream");
        assert_eq!(normalize_mime("application/pdf"), "application/pdf");
    }

    #[test]
    fn content_disposition_appends_pdf_once_and_strips_quotes() {
        assert_eq!(
            content_disposition("weekly digest"),
            "inline; filename=\"weekly digest.pdf\""
        );
        // Already-suffixed titles stay untouched — no trailing dot, no
        // double extension.
        assert_eq!(
            content_disposition("digest.pdf"),
            "inline; filename=\"digest.pdf\""
        );
        assert_eq!(
            content_disposition("evil\"name"),
            "inline; filename=\"evilname.pdf\""
        );
    }

    #[test]
    fn active_content_never_serves_inline() {
        for evil in [
            "text/html",
            "text/html; charset=utf-8",
            "image/svg+xml",
            "application/xhtml+xml",
            "text/xml",
            "application/xml",
            "TEXT/HTML",
        ] {
            let (ctype, disp) = serve_as("evil", evil);
            assert_eq!(ctype, "application/octet-stream", "{evil}");
            assert!(disp.starts_with("attachment;"), "{evil}: {disp}");
        }
    }

    #[test]
    fn passive_types_keep_inline_preview_with_canonical_mime() {
        for mime in [
            "application/pdf",
            "image/png",
            "image/jpeg",
            "image/gif",
            "image/webp",
            "text/plain",
        ] {
            let (ctype, disp) = serve_as("report", mime);
            assert_eq!(ctype, mime, "{mime}");
            assert!(disp.starts_with("inline;"), "{mime}: {disp}");
        }
    }

    #[test]
    fn mime_parameters_are_never_echoed_to_the_response() {
        // The uploader's raw mime string must not reach the wire: browser
        // content-type parsing is not a naive split, so a crafted
        // parameter/remainder can change interpretation or carry control
        // bytes into the header. Serving uses only the canonical essence.
        for hostile in [
            "application/pdf; charset=binary",
            "text/plain; x=\"../evil\"",
            "image/png junk",
            "application/pdf\t; x=y",
        ] {
            let (ctype, _) = serve_as("report", hostile);
            // Canonical whitelist essence or a full octet-stream
            // downgrade — never the uploader's parameters/remainder.
            assert!(
                matches!(
                    ctype.as_str(),
                    "application/pdf" | "text/plain" | "image/png" | "application/octet-stream"
                ),
                "{hostile} echoed as {ctype}"
            );
            assert!(!ctype.contains(';') && !ctype.contains(' '));
        }
    }

    #[test]
    fn hostile_titles_cannot_inject_response_headers() {
        // Regression: CR/LF in a title is response-splitting fuel — a
        // title like "x\r\nSet-Cookie: evil" must come out with no
        // control bytes at all, in both inline and attachment modes.
        let hostile = "report\r\nSet-Cookie: session=evil\r\n\0x";
        for mime in ["application/pdf", "text/html"] {
            let (_, disp) = serve_as(hostile, mime);
            assert!(
                !disp.chars().any(|c| c.is_control()),
                "control byte survived in {disp:?}"
            );
            // "Set-Cookie:" may survive as inert filename text — without
            // CR/LF it can never become an actual header line. Exactly
            // the two structural quotes of filename="..." may exist.
            assert_eq!(
                disp.matches('"').count(),
                2,
                "extra quote in {disp:?} — filename broke out"
            );
        }
    }

    #[test]
    fn disposition_is_always_a_valid_http_header_value() {
        // The route hands this string straight to axum as a header value;
        // proof-style check across adversarial inputs that the output
        // stays inside legal header bytes (visible ASCII + space).
        for title in [
            "normal",
            "\r\n\r\n injected",
            "tab\tbyte",
            "\u{7f}del\u{1b}esc",
            "semi;colon\\backslash",
        ] {
            for mime in ["application/pdf", "image/svg+xml", "text/html"] {
                let (ctype, disp) = serve_as(title, mime);
                for v in [ctype, disp] {
                    assert!(
                        v.bytes().all(|b| b == b'\t' || (0x20..0x7f).contains(&b)),
                        "illegal header byte in {v:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn attachment_never_gains_a_fake_pdf_extension() {
        // Regression: an active download named report.html must not
        // become report.html.pdf — the download keeps its real name.
        let (_, disp) = serve_as("report.html", "text/html");
        assert_eq!(disp, "attachment; filename=\"report.html\"");
        let (_, disp_svg) = serve_as("icon.svg", "image/svg+xml");
        assert_eq!(disp_svg, "attachment; filename=\"icon.svg\"");
    }

    #[test]
    fn attachment_filename_survives_the_downgrade() {
        // The save dialog still proposes a sensible filename when the
        // active share degrades to a download.
        let (_, disp) = serve_as("digest", "text/html");
        assert_eq!(disp, "attachment; filename=\"digest\"");
        let (_, disp_pdf) = serve_as("digest.pdf", "image/svg+xml");
        assert_eq!(disp_pdf, "attachment; filename=\"digest.pdf\"");
    }
}

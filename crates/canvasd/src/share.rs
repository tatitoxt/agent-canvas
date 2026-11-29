//! Share-by-link primitives: publish artifact bytes at an unguessable URL
//! that lives only while the app runs (Deska's "publish by link"). One
//! implementation feeding both the daemon's `/api/share` + `/share/{id}`
//! routes and the Tauri shell's embedded share server — a link produced
//! by either runtime behaves identically in the browser.

use base64::Engine;
use std::{
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
};

/// Published bytes are capped — shares are artifacts, not file transfer.
pub const MAX_SHARE_BYTES: usize = 8 * 1024 * 1024;
/// Bound the total bytes held by a running app. Links remain live for the
/// lifetime of the app, but one client cannot make that lifetime consume
/// unbounded memory by publishing repeatedly.
pub const MAX_TOTAL_SHARE_BYTES: usize = 64 * 1024 * 1024;
/// Bound metadata overhead even when clients publish many tiny artifacts.
pub const MAX_SHARE_COUNT: usize = 128;
const MAX_SHARE_TITLE_CHARS: usize = 160;
const MAX_SHARE_MIME_BYTES: usize = 127;

type ShareRecord = (String, String, Vec<u8>);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreError {
    CapacityReached,
}

/// In-memory capability links shared by the daemon and native shell. The
/// map has process lifetime, so both aggregate bytes and item count are
/// capped in addition to the per-artifact decode limit.
#[derive(Default)]
pub struct ShareStore {
    entries: HashMap<String, ShareRecord>,
    fingerprints: HashMap<u64, Vec<String>>,
    bytes: usize,
}

impl ShareStore {
    pub fn publish(
        &mut self,
        title: &str,
        mime: &str,
        body: Vec<u8>,
    ) -> Result<String, StoreError> {
        let title = normalize_title(title);
        let mime = normalize_mime(mime);
        let mut hasher = DefaultHasher::new();
        title.hash(&mut hasher);
        mime.hash(&mut hasher);
        body.hash(&mut hasher);
        let fingerprint = hasher.finish();

        if let Some(ids) = self.fingerprints.get(&fingerprint) {
            for id in ids {
                if self
                    .entries
                    .get(id)
                    .is_some_and(|(old_title, old_mime, old_body)| {
                        old_title == &title && old_mime == &mime && old_body == &body
                    })
                {
                    return Ok(id.clone());
                }
            }
        }

        if self.entries.len() >= MAX_SHARE_COUNT
            || self.bytes.saturating_add(body.len()) > MAX_TOTAL_SHARE_BYTES
        {
            return Err(StoreError::CapacityReached);
        }

        loop {
            let id = new_share_id();
            if let std::collections::hash_map::Entry::Vacant(entry) = self.entries.entry(id.clone())
            {
                self.bytes += body.len();
                entry.insert((title, mime, body));
                self.fingerprints
                    .entry(fingerprint)
                    .or_default()
                    .push(id.clone());
                return Ok(id);
            }
        }
    }

    pub fn get(&self, id: &str) -> Option<ShareRecord> {
        self.entries.get(id).cloned()
    }

    /// Check a capability without cloning its potentially large payload.
    pub fn contains(&self, id: &str) -> bool {
        self.entries.contains_key(id)
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// Unguessable share id: 32 hex chars of a v4 UUID (128 bits). The id is
/// the capability — the serving endpoint is unauthenticated by design.
pub fn new_share_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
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
    let safe: String = title
        .trim()
        .chars()
        .filter(|c| !c.is_control() && *c != '"')
        .map(|c| if matches!(c, '/' | '\\') { '_' } else { c })
        .take(MAX_SHARE_TITLE_CHARS)
        .collect();
    if safe.trim().is_empty() {
        "artifact".to_string()
    } else {
        safe
    }
}

pub fn normalize_mime(mime: &str) -> String {
    let valid = !mime.is_empty()
        && mime.len() <= MAX_SHARE_MIME_BYTES
        && mime.is_ascii()
        && mime.bytes().all(|b| (0x20..=0x7e).contains(&b))
        && mime.contains('/');
    if !valid {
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
    let name = title.replace('"', "");
    if name.ends_with(".pdf") {
        format!("inline; filename=\"{name}\"")
    } else {
        format!("inline; filename=\"{name}.pdf\"")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_ids_are_128_bit_hex_and_unique() {
        let a = new_share_id();
        let b = new_share_id();
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn share_store_caps_total_bytes_and_entry_count() {
        let mut by_bytes = ShareStore {
            bytes: MAX_TOTAL_SHARE_BYTES,
            ..ShareStore::default()
        };
        // Exercise the boundary without allocating another 64 MiB in the
        // test process; production entries reach the same accounting path.
        assert_eq!(
            by_bytes.publish("extra", "application/pdf", vec![0]),
            Err(StoreError::CapacityReached)
        );

        let mut by_count = ShareStore::default();
        for i in 0..MAX_SHARE_COUNT {
            by_count
                .publish("small", "application/pdf", vec![i as u8])
                .unwrap();
        }
        assert_eq!(by_count.len(), MAX_SHARE_COUNT);
        assert_eq!(
            by_count.publish("overflow", "application/pdf", Vec::new()),
            Err(StoreError::CapacityReached)
        );
    }

    #[test]
    fn identical_publications_reuse_the_existing_capability_without_using_quota() {
        let mut shares = ShareStore::default();
        let first = shares
            .publish("report", "application/pdf", b"same pdf".to_vec())
            .unwrap();
        let repeated = shares
            .publish("report", "application/pdf", b"same pdf".to_vec())
            .unwrap();
        assert_eq!(repeated, first);
        assert_eq!(shares.len(), 1);

        let changed_title = shares
            .publish("renamed report", "application/pdf", b"same pdf".to_vec())
            .unwrap();
        let changed_body = shares
            .publish("report", "application/pdf", b"updated pdf".to_vec())
            .unwrap();
        assert_ne!(changed_title, first);
        assert_ne!(changed_body, first);
        assert_eq!(shares.len(), 3);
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
    fn blank_titles_and_mimes_fall_back_to_defaults() {
        assert_eq!(normalize_title(""), "artifact");
        assert_eq!(normalize_title("   "), "artifact");
        assert_eq!(normalize_title("digest"), "digest");
        assert_eq!(normalize_mime(""), "application/octet-stream");
        assert_eq!(normalize_mime("application/pdf"), "application/pdf");
    }

    #[test]
    fn share_headers_reject_control_characters_and_path_like_titles() {
        assert_eq!(
            normalize_title("../weekly\\digest\r\nX-Evil: yes"),
            ".._weekly_digestX-Evil: yes"
        );
        assert_eq!(
            normalize_mime("application/pdf\r\nX-Evil: yes"),
            "application/octet-stream"
        );
        assert_eq!(normalize_mime("text/📄"), "application/octet-stream");
        assert!(
            normalize_title(&"x".repeat(MAX_SHARE_TITLE_CHARS + 1)).len() <= MAX_SHARE_TITLE_CHARS
        );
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
}

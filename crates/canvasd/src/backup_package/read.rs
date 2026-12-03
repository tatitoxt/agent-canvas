use super::{
    PackageManifest, FORMAT, MAX_FILES, MAX_MANIFEST_BYTES, MAX_PACKAGE_BYTES,
    MAX_TRANSCRIPT_BYTES, VERSION,
};
use anyhow::{ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{BufReader, Read, Write};
use std::path::Path;
use tar::{Archive, Entry};

const TAR_BLOCK_BYTES: usize = 512;
const TAR_SHORT_NAME_BYTES: usize = 100;

pub(super) fn unpack(source: &Path, staging: &Path) -> Result<PackageManifest> {
    ensure!(
        source.symlink_metadata()?.is_file(),
        "backup package must be a regular file"
    );
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(source).context("open backup package")?;
    ensure!(
        file.metadata()?.is_file(),
        "backup package must be a regular file"
    );
    let mut archive = Archive::new(BufReader::new(file));
    let mut entries = archive.entries()?.raw(true);
    let mut entry = entries
        .next()
        .context("backup package is missing its manifest")??;
    check_file(&entry, "manifest.json")?;
    ensure!(
        entry.size() <= MAX_MANIFEST_BYTES,
        "backup package manifest is too large"
    );
    let mut encoded = Vec::with_capacity(entry.size() as usize);
    entry.read_to_end(&mut encoded)?;
    ensure!(
        encoded.len() as u64 == entry.size(),
        "truncated backup package manifest"
    );
    let manifest: PackageManifest =
        serde_json::from_slice(&encoded).context("read backup package manifest")?;
    validate_manifest(&manifest)?;

    if manifest.entries.len() > 1 {
        fs::create_dir(staging.join("transcripts"))?;
    }
    for file in &manifest.entries {
        let mut entry = entries
            .next()
            .context("backup package is missing a manifest entry")??;
        if entry.header().entry_type().is_gnu_longname() {
            check_long_name(&mut entry, &file.path)?;
            entry = entries
                .next()
                .context("backup package is missing a long-name entry")??;
            ensure!(
                entry.header().entry_type().is_file()
                    && entry.path_bytes().as_ref() == &file.path.as_bytes()[..TAR_SHORT_NAME_BYTES],
                "backup package has an unexpected long-name entry"
            );
        } else {
            check_file(&entry, &file.path)?;
        }
        ensure!(
            entry.size() == file.size,
            "backup package entry size does not match the manifest"
        );

        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let path = staging.join(&file.path);
        let mut output = options.open(path)?;
        let mut digest = Sha256::new();
        let mut remaining = file.size;
        let mut buffer = [0; 64 * 1024];
        while remaining > 0 {
            let chunk_size = remaining.min(buffer.len() as u64) as usize;
            let chunk = &mut buffer[..chunk_size];
            entry
                .read_exact(chunk)
                .context("read backup package entry")?;
            digest.update(&*chunk);
            output.write_all(chunk)?;
            remaining -= chunk_size as u64;
        }
        ensure!(
            format!("{:x}", digest.finalize()) == file.sha256,
            "backup package checksum does not match for {}",
            file.path
        );
        output.sync_all()?;
    }

    ensure!(
        entries.next().is_none(),
        "backup package has an extra or invalid entry"
    );
    let mut archive = archive.into_inner();
    // The iterator consumes the first zero block. The writer ends a package
    // with exactly two zero blocks and no additional data.
    let mut end = [0; TAR_BLOCK_BYTES];
    archive
        .read_exact(&mut end)
        .context("backup package is missing its end marker")?;
    ensure!(
        end == [0; TAR_BLOCK_BYTES],
        "invalid backup package end marker"
    );
    ensure!(
        archive.read(&mut [0])? == 0,
        "backup package has trailing data"
    );
    Ok(manifest)
}

fn check_file<R: Read>(entry: &Entry<'_, R>, path: &str) -> Result<()> {
    ensure!(
        entry.header().entry_type().is_file() && entry.path_bytes().as_ref() == path.as_bytes(),
        "expected regular backup package entry {path}"
    );
    Ok(())
}

fn check_long_name<R: Read>(entry: &mut Entry<'_, R>, path: &str) -> Result<()> {
    ensure!(
        path.len() > TAR_SHORT_NAME_BYTES
            && entry.header().as_gnu().is_some()
            && entry.path_bytes().as_ref() == b"././@LongLink"
            && entry.size() == (path.len() + 1) as u64,
        "backup package has an invalid long name"
    );
    let mut encoded = Vec::with_capacity(path.len() + 1);
    entry.read_to_end(&mut encoded)?;
    ensure!(
        encoded.strip_suffix(&[0]) == Some(path.as_bytes()),
        "backup package long name does not match the manifest"
    );
    Ok(())
}

fn validate_manifest(manifest: &PackageManifest) -> Result<()> {
    ensure!(
        manifest.format == FORMAT && manifest.version == VERSION,
        "unsupported Canvas backup package format"
    );
    ensure!(
        !manifest.canvas_id.trim().is_empty(),
        "backup package has no canvas identity"
    );
    ensure!(
        !manifest.entries.is_empty() && manifest.entries.len() <= MAX_FILES,
        "invalid number of files in backup package"
    );
    ensure!(
        manifest.entries[0].path == "board.db" && manifest.entries[0].size > 0,
        "backup package must start with a board database"
    );
    let mut seen = HashSet::new();
    let mut total = 0;
    for (index, file) in manifest.entries.iter().enumerate() {
        ensure!(
            file.sha256.len() == 64
                && file
                    .sha256
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
            "invalid backup package checksum"
        );
        if index > 0 {
            let id = file
                .path
                .strip_prefix("transcripts/")
                .and_then(|path| path.strip_suffix(".bin"));
            ensure!(
                id.is_some_and(is_transcript_id),
                "invalid backup package transcript path"
            );
            ensure!(
                file.size <= MAX_TRANSCRIPT_BYTES,
                "backup package transcript is too large"
            );
            ensure!(
                seen.insert(file.path.to_ascii_lowercase()),
                "duplicate backup package transcript path"
            );
        }
        ensure!(
            file.size <= MAX_PACKAGE_BYTES - total,
            "backup package is too large"
        );
        total += file.size;
    }
    Ok(())
}

pub(super) fn is_transcript_id(id: &str) -> bool {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return false;
    }
    // These names refer to DOS devices even when followed by an extension.
    let name = id.to_ascii_uppercase();
    !matches!(name.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !(name.len() == 4
            && (name.starts_with("COM") || name.starts_with("LPT"))
            && (b'1'..=b'9').contains(&name.as_bytes()[3]))
}

#[cfg(test)]
mod tests {
    use super::{unpack, FORMAT, VERSION};
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::path::Path;
    use tar::{Builder, Header};

    fn entry(path: &str, data: &[u8]) -> serde_json::Value {
        serde_json::json!({ "path": path, "size": data.len(), "sha256": format!("{:x}", Sha256::digest(data)) })
    }

    fn write_package(path: &Path, entries: &[serde_json::Value], files: &[(&str, &[u8])]) {
        let encoded = serde_json::to_vec(&serde_json::json!({
            "format": FORMAT,
            "version": VERSION,
            "canvas_id": "test-id",
            "entries": entries,
        }))
        .unwrap();
        let mut tar = Builder::new(Vec::new());
        for (path, bytes) in
            std::iter::once(("manifest.json", encoded.as_slice())).chain(files.iter().copied())
        {
            let mut header = Header::new_gnu();
            header.set_mode(0o600);
            header.set_size(bytes.len() as u64);
            tar.append_data(&mut header, path, bytes).unwrap();
        }
        fs::write(path, tar.into_inner().unwrap()).unwrap();
    }

    #[test]
    fn read_package_checksums_and_long_names_roundtrip() {
        let root = tempfile::tempdir().unwrap();
        let stage = root.path().join("staging");
        fs::create_dir(&stage).unwrap();
        let path = root.path().join("test.tar");
        let long_path = format!("transcripts/{}.bin", "a".repeat(128));
        write_package(
            &path,
            &[entry("board.db", b"board"), entry(&long_path, b"terminal")],
            &[("board.db", b"board"), (&long_path, b"terminal")],
        );
        let manifest = unpack(&path, &stage).unwrap();
        assert_eq!(manifest.canvas_id, "test-id");
        assert_eq!(fs::read(stage.join("board.db")).unwrap(), b"board");
        assert_eq!(fs::read(stage.join(long_path)).unwrap(), b"terminal");
    }

    #[test]
    fn read_package_rejects_traversal_checksum_and_trailing_data() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("test.tar");
        for (i, transcript_path) in [
            "transcripts/../outside.bin",
            "transcripts/CON.bin",
            "C:/outside.bin",
        ]
        .iter()
        .enumerate()
        {
            let stage = root.path().join(format!("invalid-{i}"));
            fs::create_dir(&stage).unwrap();
            write_package(
                &path,
                &[
                    entry("board.db", b"board"),
                    entry(transcript_path, b"terminal"),
                ],
                &[("board.db", b"board")],
            );
            let error = unpack(&path, &stage).err().unwrap();
            assert!(
                error
                    .to_string()
                    .contains("invalid backup package transcript path"),
                "{error:#}"
            );
            assert!(!stage.join("board.db").exists());
        }

        let stage = root.path().join("checksum");
        fs::create_dir(&stage).unwrap();
        write_package(
            &path,
            &[entry("board.db", b"board")],
            &[("board.db", b"boArd")],
        );
        let error = unpack(&path, &stage).err().unwrap();
        assert!(error.to_string().contains("checksum"), "{error:#}");

        let stage = root.path().join("trailing");
        fs::create_dir(&stage).unwrap();
        write_package(
            &path,
            &[entry("board.db", b"board")],
            &[("board.db", b"board")],
        );
        let mut file = fs::read(&path).unwrap();
        file.push(1);
        fs::write(&path, file).unwrap();
        let error = unpack(&path, &stage).err().unwrap();
        assert!(error.to_string().contains("trailing"), "{error:#}");
    }
}

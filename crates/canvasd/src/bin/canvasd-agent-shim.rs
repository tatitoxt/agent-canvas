//! Detached per-agent PTY supervisor (Unix only).
//!
//! Spawned by canvasd with `--id/--sock/--spec/--transcript`; it detaches
//! from the daemon, owns the agent's PTY, and serves framed IO on a unix
//! socket (`shim_proto`). When canvasd dies the shim — and the agent shell
//! under it — keeps running; the restarted daemon reconnects to the socket
//! instead of respawning the shell. The shim exits when the child exits and
//! the last client disconnects.
//!
//! Why a shim: a PTY master fd cannot outlive its owner portably, so true
//! reattach requires the PTY owner to be a process that is not the daemon.

#[cfg(unix)]
mod imp {
    use anyhow::{Context, Result};
    use canvasd::shim_proto::*;
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    struct Out {
        clients: HashMap<u64, UnixStream>,
        /// Output produced before the first client attaches. A fresh agent
        /// prints its banner/invite within milliseconds of spawn — long
        /// before the daemon finishes connecting — and a broadcast to zero
        /// clients would drop those bytes from the live stream for good
        /// (the transcript file has them, but attached terminals never
        /// re-read it). The first connection flushes this backlog before
        /// joining the broadcast set, so no byte is lost or duplicated.
        /// Reattaches after a daemon restart do NOT re-buffer: the daemon
        /// replays that scrollback from the transcript file instead.
        backlog: Option<Vec<u8>>,
    }

    struct Shared {
        out: Mutex<Out>,
        /// Serializes frame order while client IO happens outside `out`'s
        /// registry lock. Attach uses the same order so a new client either
        /// joins before a frame snapshot (and receives it) or after it.
        broadcast_order: Mutex<()>,
        /// STDIN frames land here instead of being written inline: a paste
        /// that fills a stopped/paused child's PTY input buffer would
        /// otherwise block the connection reader, which is also the only
        /// place resize/signal/kill frames get handled.
        stdin_tx: std::sync::mpsc::Sender<Vec<u8>>,
        master: Mutex<Box<dyn portable_pty::MasterPty + Send>>,
        child: Mutex<Box<dyn portable_pty::Child + Send + Sync>>,
        transcript: Mutex<std::fs::File>,
        exited: AtomicBool,
        next_conn: AtomicU64,
    }

    fn broadcast_clients(out: &Mutex<Out>, broadcast_order: &Mutex<()>, tag: u8, payload: &[u8]) {
        let _order = broadcast_order.lock().unwrap();
        let peers: Vec<_> = {
            let mut out = out.lock().unwrap();
            if tag == TAG_OUTPUT {
                if let Some(backlog) = &mut out.backlog {
                    // Same 64KB ceiling as the daemon's scrollback: drop
                    // the oldest bytes if nobody ever attaches.
                    backlog.extend_from_slice(payload);
                    let excess = backlog.len().saturating_sub(65_536);
                    if excess > 0 {
                        backlog.drain(..excess);
                    }
                    return;
                }
            }
            out.clients
                .iter()
                .filter_map(|(id, stream)| stream.try_clone().ok().map(|peer| (*id, peer)))
                .collect()
        };
        let mut disconnected = Vec::new();
        for (id, mut peer) in peers {
            // A client that stops reading must never stall transcripting or
            // the healthy peers. The timeout is bounded; a frame may have
            // been written partially, so close both directions before its
            // suffix can be mistaken for a header by a replacement client.
            if peer
                .set_write_timeout(Some(Duration::from_millis(100)))
                .is_err()
                || write_frame(&mut peer, tag, payload).is_err()
            {
                let _ = peer.shutdown(std::net::Shutdown::Both);
                disconnected.push(id);
            }
        }
        if !disconnected.is_empty() {
            let mut out = out.lock().unwrap();
            for id in disconnected {
                out.clients.remove(&id);
            }
        }
    }

    impl Shared {
        fn broadcast(&self, tag: u8, payload: &[u8]) {
            broadcast_clients(&self.out, &self.broadcast_order, tag, payload);
        }

        fn clients_empty(&self) -> bool {
            self.out.lock().unwrap().clients.is_empty()
        }

        /// SIGSTOP/SIGCONT the PTY foreground work: same targeting as the
        /// daemon's own pause logic — the shell itself plus the terminal's
        /// foreground process group via tcgetpgrp on the master fd.
        fn signal(&self, sig: i32) {
            let fg_pgid = self
                .master
                .lock()
                .unwrap()
                .as_raw_fd()
                .map(|fd| unsafe { libc::tcgetpgrp(fd) })
                .filter(|p| *p > 0);
            if let Ok(child) = self.child.lock() {
                if let Some(pid) = child.process_id() {
                    if fg_pgid.map(|p| p as u32) != Some(pid) {
                        unsafe { libc::kill(pid as i32, sig) };
                    }
                }
            }
            if let Some(pgid) = fg_pgid {
                unsafe { libc::kill(-pgid, sig) };
            }
        }

        fn kill(&self) {
            self.exited.store(true, Ordering::SeqCst);
            if let Some(pgid) = self
                .master
                .lock()
                .unwrap()
                .process_group_leader()
                .map(|p| p as u32)
            {
                unsafe { libc::kill(-(pgid as i32), libc::SIGKILL) };
            }
            if let Ok(mut child) = self.child.lock() {
                let _ = child.kill();
            }
        }
    }

    fn arg_value(args: &[String], flag: &str) -> Result<String> {
        args.iter()
            .position(|a| a == flag)
            .and_then(|i| args.get(i + 1))
            .cloned()
            .with_context(|| format!("missing value for {flag}"))
    }

    pub fn run() -> Result<()> {
        let args: Vec<String> = std::env::args().collect();
        if args.iter().any(|arg| arg == "--version") {
            println!("{SHIM_PROTOCOL_VERSION}");
            return Ok(());
        }

        // Survive the daemon: own session so the shim (and its PTY) is
        // re-parented to init rather than killed with canvasd's group.
        unsafe { libc::setsid() };

        let sock = PathBuf::from(arg_value(&args, "--sock")?);
        let spec_path = PathBuf::from(arg_value(&args, "--spec")?);
        let transcript_path = PathBuf::from(arg_value(&args, "--transcript")?);
        let instance = arg_value(&args, "--instance").unwrap_or_default();

        let spec: SpawnSpec =
            serde_json::from_slice(&std::fs::read(&spec_path)?).context("invalid spawn spec")?;
        // Consume the spec: a reconnecting daemon must never replay it.
        let _ = std::fs::remove_file(&spec_path);

        if let Some(parent) = transcript_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let transcript = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&transcript_path)?;

        if let Some(parent) = sock.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::remove_file(&sock);
        let listener = UnixListener::bind(&sock)?;
        listener.set_nonblocking(true)?;
        use std::os::unix::fs::MetadataExt;
        let bound_sock_inode = std::fs::metadata(&sock).ok().map(|m| m.ino());

        let pair = native_pty_system().openpty(PtySize {
            rows: spec.rows,
            cols: spec.cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;
        let mut cmd = CommandBuilder::new(&spec.program);
        for a in &spec.args {
            cmd.arg(a);
        }
        cmd.cwd(&spec.cwd);
        for (k, v) in &spec.env {
            cmd.env(k, v);
        }
        let mut reader = pair.master.try_clone_reader()?;
        let mut writer = pair.master.take_writer()?;
        // Every fallible resource above is prepared before the child exists:
        // a failed shim exits without leaving an unmanaged command behind.
        let child = pair.slave.spawn_command(cmd)?;
        drop(pair.slave);

        let pgid = pair.master.process_group_leader().map(|p| p as u32);
        let child_pid = child.process_id();
        let (stdin_tx, stdin_rx) = std::sync::mpsc::channel::<Vec<u8>>();
        // The single writer thread: the only place a PTY write may block.
        std::thread::spawn(move || {
            while let Ok(data) = stdin_rx.recv() {
                if writer
                    .write_all(&data)
                    .and_then(|_| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        });

        let shared = Arc::new(Shared {
            out: Mutex::new(Out {
                clients: HashMap::new(),
                backlog: Some(Vec::new()),
            }),
            broadcast_order: Mutex::new(()),
            stdin_tx,
            master: Mutex::new(pair.master),
            child: Mutex::new(child),
            transcript: Mutex::new(transcript),
            exited: AtomicBool::new(false),
            next_conn: AtomicU64::new(0),
        });

        // PTY → transcript + clients. The shim owns the transcript file:
        // output produced while the daemon is down is never lost, and the
        // daemon replays scrollback from disk on reattach.
        let s = shared.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let _ = s.transcript.lock().unwrap().write_all(&buf[..n]);
                        s.broadcast(TAG_OUTPUT, &buf[..n]);
                    }
                }
            }
            s.exited.store(true, Ordering::SeqCst);
            s.broadcast(TAG_EXIT, b"{}");
        });

        // Watchdog: the master read may not notice a dead child promptly on
        // every platform; try_wait guarantees the exit frame eventually.
        let s = shared.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(250));
            if s.exited.load(Ordering::SeqCst) {
                break;
            }
            let done = s
                .child
                .lock()
                .unwrap()
                .try_wait()
                .map(|st| st.is_some())
                .unwrap_or(true);
            if done {
                s.exited.store(true, Ordering::SeqCst);
                s.broadcast(TAG_EXIT, b"{}");
                break;
            }
        });

        // Serve clients until the child is gone and nobody is attached.
        // Keep a short pre-attach grace period: a CLI can die before the
        // daemon's first connect, and its backlog plus exit frame are the
        // only reliable way to drive chain fallback.
        let mut dead_without_client_ticks = 0u32;
        loop {
            if shared.exited.load(Ordering::SeqCst) && shared.clients_empty() {
                dead_without_client_ticks += 1;
                if dead_without_client_ticks > 400 {
                    break;
                }
            } else {
                dead_without_client_ticks = 0;
            }
            match listener.accept() {
                Ok((stream, _)) => {
                    // BSD/macOS accepted sockets inherit the listener's
                    // non-blocking mode. Frame readers expect blocking IO;
                    // writes stay bounded separately so a stalled client
                    // cannot freeze output for every other peer.
                    if stream.set_nonblocking(false).is_err()
                        || stream
                            .set_write_timeout(Some(Duration::from_millis(100)))
                            .is_err()
                    {
                        continue;
                    }
                    let conn_id = shared.next_conn.fetch_add(1, Ordering::SeqCst);
                    let ready = serde_json::json!({
                        "child_pid": child_pid,
                        "pgid": pgid,
                        "exited": shared.exited.load(Ordering::SeqCst),
                        "instance": instance,
                    })
                    .to_string();
                    let mut peer = match stream.try_clone() {
                        Ok(p) => p,
                        Err(_) => continue,
                    };
                    let order = shared.broadcast_order.lock().unwrap();
                    if write_frame(&mut peer, TAG_READY, ready.as_bytes()).is_err() {
                        drop(order);
                        continue;
                    }
                    {
                        // Backlog flush and broadcast join must be one
                        // critical section: output arriving mid-flush has
                        // to land behind the client join, never in a
                        // backlog nobody will read again. The ordering mutex
                        // is held, but the client registry lock is taken only
                        // for the snapshot/update, never across peer IO.
                        if let Some(backlog) = {
                            let out = shared.out.lock().unwrap();
                            out.backlog.clone()
                        } {
                            if !backlog.is_empty()
                                && write_frame(&mut peer, TAG_OUTPUT, &backlog).is_err()
                            {
                                // Keep the backlog intact: the daemon's next
                                // connect attempt must still see it.
                                drop(order);
                                continue;
                            }
                        }
                        let mut out = shared.out.lock().unwrap();
                        out.backlog = None;
                        drop(out);
                        if shared.exited.load(Ordering::SeqCst) {
                            let _ = write_frame(&mut peer, TAG_EXIT, b"{}");
                        }
                        shared.out.lock().unwrap().clients.insert(conn_id, peer);
                    }
                    drop(order);
                    let s = shared.clone();
                    std::thread::spawn(move || {
                        let mut stream = stream;
                        loop {
                            match read_frame(&mut stream) {
                                Ok(Some((TAG_STDIN, data))) => {
                                    // Enqueue only — the dedicated writer
                                    // thread does the (possibly blocking)
                                    // PTY write so this reader keeps
                                    // serving resize/signal/kill.
                                    if s.stdin_tx.send(data).is_err() {
                                        break;
                                    }
                                }
                                Ok(Some((TAG_RESIZE, data))) => {
                                    if let Ok(v) =
                                        serde_json::from_slice::<serde_json::Value>(&data)
                                    {
                                        let cols = v["cols"].as_u64().unwrap_or(80) as u16;
                                        let rows = v["rows"].as_u64().unwrap_or(24) as u16;
                                        let _ = s.master.lock().unwrap().resize(PtySize {
                                            rows,
                                            cols,
                                            pixel_width: 0,
                                            pixel_height: 0,
                                        });
                                    }
                                }
                                Ok(Some((TAG_SIGNAL, data))) if data.len() == 4 => {
                                    let sig = i32::from_le_bytes(data.try_into().unwrap());
                                    s.signal(sig);
                                }
                                Ok(Some((TAG_KILL, _))) => {
                                    s.kill();
                                    break;
                                }
                                Ok(Some(_)) => {}
                                Ok(None) | Err(_) => break,
                            }
                        }
                        s.out.lock().unwrap().clients.remove(&conn_id);
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(_) => break,
            }
        }

        // A replacement shim may already own this path. Only unlink the
        // socket inode this process bound; otherwise the exiting zombie would
        // make the healthy replacement unreachable after a daemon restart.
        if std::fs::metadata(&sock).ok().map(|m| m.ino()) == bound_sock_inode {
            let _ = std::fs::remove_file(&sock);
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn nonreading_peer_is_disconnected_without_blocking_healthy_output() {
            let (stalled, _nonreader) = UnixStream::pair().unwrap();
            let (healthy, mut reader) = UnixStream::pair().unwrap();
            reader
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let payload = vec![b'x'; 2 * 1024 * 1024];
            let expected = payload.clone();
            let received = std::thread::spawn(move || {
                let frame = read_frame(&mut reader).unwrap().unwrap();
                assert_eq!(frame.0, TAG_OUTPUT);
                assert_eq!(frame.1, expected);
            });
            let out = Mutex::new(Out {
                clients: HashMap::from([(1, stalled), (2, healthy)]),
                backlog: None,
            });
            let order = Mutex::new(());
            let start = std::time::Instant::now();
            broadcast_clients(&out, &order, TAG_OUTPUT, &payload);
            assert!(start.elapsed() < Duration::from_secs(3));
            assert!(!out.lock().unwrap().clients.contains_key(&1));
            received.join().unwrap();
        }
    }
}

#[cfg(unix)]
fn main() -> anyhow::Result<()> {
    imp::run()
}

#[cfg(not(unix))]
fn main() {
    eprintln!("canvasd-agent-shim is only supported on unix");
    std::process::exit(1);
}

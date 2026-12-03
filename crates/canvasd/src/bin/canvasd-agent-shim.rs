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

    fn broadcast_clients(clients: &Mutex<HashMap<u64, UnixStream>>, tag: u8, payload: &[u8]) {
        // Clone descriptors under the registry lock, then release it before
        // any IO. A stalled peer must not prevent disconnects or new clients.
        let peers: Vec<_> = clients
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(id, stream)| stream.try_clone().ok().map(|peer| (*id, peer)))
            .collect();
        for (id, mut peer) in peers {
            if peer
                .set_write_timeout(Some(Duration::from_millis(100)))
                .is_err()
                || write_frame(&mut peer, tag, payload).is_err()
            {
                // A frame may have been written partially. Close both
                // directions so its suffix cannot be mistaken for a header.
                let _ = peer.shutdown(std::net::Shutdown::Both);
                clients.lock().unwrap().remove(&id);
            }
        }
    }

    struct Shared {
        clients: Mutex<HashMap<u64, UnixStream>>,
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

    impl Shared {
        fn broadcast(&self, tag: u8, payload: &[u8]) {
            broadcast_clients(&self.clients, tag, payload);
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
        // Survive the daemon: own session so the shim (and its PTY) is
        // re-parented to init rather than killed with canvasd's group.
        unsafe { libc::setsid() };

        let args: Vec<String> = std::env::args().collect();
        let sock = PathBuf::from(arg_value(&args, "--sock")?);
        let spec_path = PathBuf::from(arg_value(&args, "--spec")?);
        let transcript_path = PathBuf::from(arg_value(&args, "--transcript")?);

        // These guards live in the supervisor so daemon shutdown never
        // makes a live PTY appear safe to restore or reconcile as stale.
        let canvas_dir = transcript_path
            .parent()
            .and_then(|path| path.parent())
            .context("transcript must be inside a Canvas state directory")?;
        let agent_id = arg_value(&args, "--id")?;
        let _agent_lease =
            canvasd::agent::AgentLease::try_acquire(&canvas_dir.join("agent-leases"), &agent_id)?
                .context("agent is already owned by another runtime")?;
        let board_lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(canvas_dir.join("board-runtime.lock"))?;
        fs2::FileExt::try_lock_shared(&board_lock).context("board restore is in progress")?;

        let spec: SpawnSpec =
            serde_json::from_slice(&std::fs::read(&spec_path)?).context("invalid spawn spec")?;
        // Consume the spec: a reconnecting daemon must never replay it.
        let _ = std::fs::remove_file(&spec_path);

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
        let child = pair.slave.spawn_command(cmd)?;
        drop(pair.slave);

        let pgid = pair.master.process_group_leader().map(|p| p as u32);
        let child_pid = child.process_id();
        let mut reader = pair.master.try_clone_reader()?;
        let mut writer = pair.master.take_writer()?;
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

        let shared = Arc::new(Shared {
            clients: Mutex::new(HashMap::new()),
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
                        let mut transcript = s.transcript.lock().unwrap();
                        let _ = transcript.write_all(&buf[..n]);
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
        let first_attach_deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !(shared.exited.load(Ordering::SeqCst)
            && shared.clients.lock().unwrap().is_empty()
            && (shared.next_conn.load(Ordering::SeqCst) > 0
                || std::time::Instant::now() >= first_attach_deadline))
        {
            match listener.accept() {
                Ok((stream, _)) => {
                    // BSD/macOS may inherit O_NONBLOCK from the listener.
                    // Framed peer readers block until a complete command arrives.
                    if stream.set_nonblocking(false).is_err() {
                        continue;
                    }
                    if stream
                        .set_write_timeout(Some(Duration::from_millis(100)))
                        .is_err()
                    {
                        continue;
                    }
                    // Fence READY and registration against output publication.
                    // The peer's bounded write timeout limits this critical section.
                    let transcript = shared.transcript.lock().unwrap();
                    let output_offset = transcript.metadata()?.len();
                    let conn_id = shared.next_conn.fetch_add(1, Ordering::SeqCst);
                    let ready = serde_json::json!({
                        "child_pid": child_pid,
                        "pgid": pgid,
                        "exited": shared.exited.load(Ordering::SeqCst),
                        "output_offset": output_offset,
                    })
                    .to_string();
                    let mut peer = match stream.try_clone() {
                        Ok(p) => p,
                        Err(_) => continue,
                    };
                    if write_frame(&mut peer, TAG_READY, ready.as_bytes()).is_err() {
                        continue;
                    }
                    if shared.exited.load(Ordering::SeqCst) {
                        let _ = write_frame(&mut peer, TAG_EXIT, b"{}");
                    }
                    shared.clients.lock().unwrap().insert(conn_id, peer);
                    drop(transcript);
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
                        s.clients.lock().unwrap().remove(&conn_id);
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(_) => break,
            }
        }

        let _ = std::fs::remove_file(&sock);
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
            let clients = Mutex::new(HashMap::from([(1, stalled), (2, healthy)]));
            let start = std::time::Instant::now();
            broadcast_clients(&clients, TAG_OUTPUT, &payload);
            assert!(start.elapsed() < Duration::from_secs(3));
            assert!(!clients.lock().unwrap().contains_key(&1));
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

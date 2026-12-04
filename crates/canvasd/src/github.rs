//! GitHub REST proxy core shared by the daemon's `/api/github` route and
//! the Tauri `github_proxy` command. One fallback chain — `gh api` first
//! (it carries the user's auth, so private repos work and the rate limit
//! is the authenticated one), then unauthenticated curl, then the
//! unavailable-message JSON. Previously each runtime kept a copy; the
//! copies had already drifted on query-string forwarding.

/// One shelled-out probe: `Some((success, stdout))` when the binary ran at
/// all, `None` when it couldn't even spawn (not installed). The process
/// output type is sealed, so tests inject this shape rather than fabricate
/// a `std::process::Output`.
pub type ProcResult = Option<(bool, Vec<u8>)>;

/// Boxed process runner — injectable so the gh→curl fallback chain is
/// unit-testable without touching the real PATH.
pub type ProcRunner = dyn FnMut(
        String,
        Vec<String>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ProcResult> + Send>>
    + Send;

pub fn system_proc_runner(
    cmd: String,
    args: Vec<String>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ProcResult> + Send>> {
    Box::pin(async move {
        tokio::process::Command::new(cmd)
            .args(&args)
            .output()
            .await
            .ok()
            .map(|o| (o.status.success(), o.stdout))
    })
}

/// GitHub REST response body for `path` (e.g. `repos/o/r/pulls?state=open`):
/// `gh api` first, then unauthenticated curl, then the unavailable-message
/// JSON. `std::process::Output` can't be constructed in tests, so the
/// probe results arrive as `(success, stdout)`.
pub async fn body(path: &str, run: &mut ProcRunner) -> Vec<u8> {
    if let Some((true, stdout)) = run("gh".into(), vec!["api".into(), path.to_string()]).await {
        return stdout;
    }
    match run(
        "curl".into(),
        vec![
            "-sf".into(),
            "-H".into(),
            "Accept: application/vnd.github+json".into(),
            format!("https://api.github.com/{path}"),
        ],
    )
    .await
    {
        Some((true, stdout)) => stdout,
        _ => br#"{"message":"github unavailable - install gh or retry later"}"#.to_vec(),
    }
}

/// Convenience wrapper for production callers: probe with the real PATH.
pub async fn fetch_body(path: &str) -> Vec<u8> {
    body(path, &mut system_proc_runner).await
}

#[cfg(test)]
mod tests {
    use super::{body, ProcResult};
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    /// Every process invocation the fallback chain made, in order.
    type RecordedCalls = Arc<Mutex<Vec<(String, Vec<String>)>>>;

    /// Scripted runner: records every (cmd, args) invocation and answers
    /// from a queue of canned results keyed in call order.
    struct Scripted {
        calls: RecordedCalls,
        answers: VecDeque<ProcResult>,
    }

    impl Scripted {
        fn new(answers: Vec<ProcResult>) -> (Self, RecordedCalls) {
            let calls = Arc::new(Mutex::new(Vec::new()));
            (
                Scripted {
                    calls: calls.clone(),
                    answers: answers.into(),
                },
                calls,
            )
        }

        fn runner(
            mut self,
        ) -> impl FnMut(
            String,
            Vec<String>,
        )
            -> std::pin::Pin<Box<dyn std::future::Future<Output = ProcResult> + Send>>
               + Send {
            move |cmd, args| {
                self.calls.lock().unwrap().push((cmd, args));
                let answer = self.answers.pop_front().unwrap_or(None);
                Box::pin(async move { answer })
            }
        }
    }

    fn ok(body: &str) -> ProcResult {
        Some((true, body.as_bytes().to_vec()))
    }

    fn failed() -> ProcResult {
        Some((false, Vec::new()))
    }

    #[tokio::test]
    async fn gh_success_short_circuits_curl() {
        let (scripted, calls) = Scripted::new(vec![ok("[{\"number\":1}]")]);
        let mut runner = scripted.runner();
        let body = body("repos/o/r/pulls?state=open", &mut runner).await;
        assert_eq!(body, b"[{\"number\":1}]");
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 1, "curl must not run when gh succeeds");
        assert_eq!(
            calls[0],
            (
                "gh".to_string(),
                vec!["api".to_string(), "repos/o/r/pulls?state=open".to_string()]
            )
        );
    }

    #[tokio::test]
    async fn gh_failure_falls_back_to_anonymous_curl() {
        let (scripted, calls) = Scripted::new(vec![failed(), ok("{\"items\":[]}")]);
        let mut runner = scripted.runner();
        let body = body("repos/o/r/issues", &mut runner).await;
        assert_eq!(body, b"{\"items\":[]}");
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[1].0, "curl");
        assert_eq!(
            calls[1].1,
            vec![
                "-sf".to_string(),
                "-H".to_string(),
                "Accept: application/vnd.github+json".to_string(),
                "https://api.github.com/repos/o/r/issues".to_string()
            ]
        );
    }

    #[tokio::test]
    async fn missing_gh_and_curl_serve_the_unavailable_message() {
        // None = the binary never even spawned (not installed).
        let (scripted, _) = Scripted::new(vec![None, None]);
        let mut runner = scripted.runner();
        let body = body("repos/o/r/pulls", &mut runner).await;
        let text = String::from_utf8(body).unwrap();
        assert!(text.contains("github unavailable"));
    }

    #[tokio::test]
    async fn gh_success_with_empty_stdout_wins_over_curl() {
        // `gh api` success is authoritative even when the body is empty —
        // the proxy returns gh's stdout verbatim on exit 0.
        let (scripted, calls) = Scripted::new(vec![Some((true, Vec::new()))]);
        let mut runner = scripted.runner();
        let body = body("user", &mut runner).await;
        assert!(body.is_empty());
        assert_eq!(calls.lock().unwrap().len(), 1);
    }
}

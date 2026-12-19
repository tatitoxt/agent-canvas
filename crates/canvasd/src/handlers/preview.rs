use crate::*;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::agents::DirectControlTx;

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

#[allow(clippy::too_many_arguments)]
fn capture_result(
    request_id: &Option<String>,
    url: &str,
    success: bool,
    artifact_id: Option<String>,
    path: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    byte_len: Option<usize>,
    error: Option<String>,
) -> ServerMsg {
    ServerMsg::WebPreviewCaptureResult {
        request_id: request_id.clone(),
        url: url.to_string(),
        success,
        artifact_id,
        path,
        width,
        height,
        byte_len,
        error,
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_web_preview_capture(
    state: &Arc<AppState>,
    send_control: &impl Fn(ServerMsg),
    direct_control: Option<DirectControlTx>,
    board_id: Option<String>,
    url: String,
    width: u32,
    height: u32,
    request_id: Option<String>,
) {
    let Some(slot) = CaptureSlot::acquire() else {
        let message = capture_result(
            &request_id,
            &url,
            false,
            None,
            None,
            None,
            None,
            None,
            Some("another controlled browser capture is still running".into()),
        );
        if let Some(direct) = direct_control {
            direct.send(message);
        } else {
            send_control(message);
        }
        return;
    };

    if let Some(direct) = direct_control {
        let job_state = state.clone();
        let job_request_id = request_id.clone();
        let job_url = url.clone();
        let job_execute_url = url.clone();
        let job_direct = direct.clone();
        let job = move || {
            let _slot = slot;
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                execute_web_preview_capture(&job_state, board_id, &job_execute_url, width, height)
            }));
            let message = match outcome {
                Ok(Ok(capture)) => capture_result(
                    &job_request_id,
                    &job_url,
                    true,
                    Some(capture.artifact_id),
                    Some(capture.path),
                    Some(capture.width),
                    Some(capture.height),
                    Some(capture.byte_len),
                    None,
                ),
                Ok(Err(error)) => capture_result(
                    &job_request_id,
                    &job_url,
                    false,
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(error),
                ),
                Err(_) => capture_result(
                    &job_request_id,
                    &job_url,
                    false,
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some("controlled browser capture worker failed".into()),
                ),
            };
            job_direct.send(message);
        };
        if std::thread::Builder::new()
            .name("canvas-preview-capture".into())
            .spawn(job)
            .is_err()
        {
            direct.send(capture_result(
                &request_id,
                &url,
                false,
                None,
                None,
                None,
                None,
                None,
                Some("controlled browser capture worker could not start".into()),
            ));
        }
        return;
    }

    match execute_web_preview_capture(state, board_id, &url, width, height) {
        Ok(capture) => send_control(capture_result(
            &request_id,
            &url,
            true,
            Some(capture.artifact_id),
            Some(capture.path),
            Some(capture.width),
            Some(capture.height),
            Some(capture.byte_len),
            None,
        )),
        Err(error) => send_control(capture_result(
            &request_id,
            &url,
            false,
            None,
            None,
            None,
            None,
            None,
            Some(error),
        )),
    }
}

struct CaptureSuccess {
    artifact_id: String,
    path: String,
    width: u32,
    height: u32,
    byte_len: usize,
}

fn execute_web_preview_capture(
    state: &Arc<AppState>,
    board_id: Option<String>,
    url: &str,
    width: u32,
    height: u32,
) -> Result<CaptureSuccess, String> {
    let canvas_dir = state
        .store
        .database_path()
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| state.repo_root.join(".canvas"));
    let artifact_dir = canvas_dir.join("preview-captures");
    let capture = canvasd::preview_capture::capture_preview_screenshot(
        canvasd::preview_capture::PreviewCaptureRequest {
            url: url.to_string(),
            width,
            height,
            artifact_dir,
            browser: None,
        },
    )?;

    let registered =
        canvasd::preview_capture::register_preview_capture(&state.store, capture, board_id, url)?;
    let artifact_id = registered.artifact.artifact_id.clone();
    let path = registered.artifact.path.clone().unwrap_or_default();
    let _ = state
        .events
        .send(Event::Control(ServerMsg::ArtifactCreated {
            artifact: registered.artifact,
        }));

    Ok(CaptureSuccess {
        artifact_id,
        path,
        width: registered.width,
        height: registered.height,
        byte_len: registered.byte_len,
    })
}

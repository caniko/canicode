#![forbid(unsafe_code)]

//! Terminal subsystem for `canicode-server` (P4B), wrapping `canicode_native::pty`.

pub mod output;
pub mod service;
pub mod worktree;

pub use output::{
    DEFAULT_HISTORY_BYTE_LIMIT, DEFAULT_HISTORY_LINE_LIMIT, EVENT_OVERHEAD,
    MAX_HISTORY_CHUNK_LENGTH, MAX_INACTIVE_HISTORY_BYTES, MAX_PENDING_BYTES, MAX_PENDING_CHUNKS,
    MAX_QUEUED_OUTPUT, OscStatusParser, OutputAckWindow, TerminalHistoryBuffer,
    TerminalSnapshotPayload, TerminalStreamEvent,
};
pub use service::{
    TerminalError, TerminalMetadata, TerminalOpenRequest, TerminalService, TerminalViewerHandle,
    ViewerAccessMode,
};
pub use worktree::{VerifiedWorktree, WorkspaceAdmitter, WorktreeError, is_within_root, verify_registered_worktree};

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::fs;
    use std::process::Command;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use crate::traits::{OscStatusKind, OscStatusSink, OscStatusUpdate};

    struct RecordingOscSink {
        updates: Mutex<Vec<OscStatusUpdate>>,
        cleared: Mutex<Vec<String>>,
    }

    impl RecordingOscSink {
        fn new() -> Self {
            Self {
                updates: Mutex::new(Vec::new()),
                cleared: Mutex::new(Vec::new()),
            }
        }
    }

    impl OscStatusSink for RecordingOscSink {
        fn emit_status(&self, update: OscStatusUpdate) {
            self.updates.lock().unwrap().push(update);
        }

        fn clear_status(&self, scope_id: &str) {
            self.cleared.lock().unwrap().push(scope_id.to_owned());
        }
    }

    fn init_git_repo(dir: &std::path::Path) {
        use std::io::Write;
        use std::process::Stdio;

        let git = |args: &[&str], stdin_bytes: Option<&[u8]>| -> String {
            let mut cmd = Command::new("git");
            cmd.current_dir(dir)
                .args(args)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if stdin_bytes.is_some() {
                cmd.stdin(Stdio::piped());
            }
            let mut child = cmd.spawn().expect("git spawn");
            if let Some(bytes) = stdin_bytes {
                child.stdin.take().unwrap().write_all(bytes).unwrap();
            }
            let out = child.wait_with_output().expect("git wait");
            assert!(
                out.status.success(),
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        git(&["init", "-b", "main"], None);
        fs::write(dir.join("README.md"), "hello\n").unwrap();
        git(&["add", "README.md"], None);
        let tree = git(&["write-tree"], None);
        let commit_payload = format!(
            "tree {tree}\nauthor Fixture <fixture@example.invalid> 1700000000 +0000\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\n\ninit\n"
        );
        let commit = git(
            &["hash-object", "-t", "commit", "-w", "--stdin"],
            Some(commit_payload.as_bytes()),
        );
        git(&["update-ref", "refs/heads/main", &commit], None);
    }

    #[test]
    fn git_registered_worktree_verification_admits_real_worktree_and_rejects_spoofed_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir(&repo).unwrap();
        init_git_repo(&repo);

        let real_wt = tmp.path().join("wt-registered");
        let status = Command::new("git")
            .current_dir(&repo)
            .args(["worktree", "add", "-b", "feat", real_wt.to_str().unwrap()])
            .status()
            .unwrap();
        assert!(status.success());

        // Real linked worktree is verified.
        let verified = verify_registered_worktree(&repo, &real_wt).unwrap();
        assert!(verified.is_linked_worktree);

        // Spoofed copy with copied `.git` file MUST be rejected because admin `gitdir` points back to `wt-registered`, not `wt-copy`.
        let spoofed_copy = tmp.path().join("wt-copy");
        fs::create_dir(&spoofed_copy).unwrap();
        fs::copy(real_wt.join(".git"), spoofed_copy.join(".git")).unwrap();
        assert!(verify_registered_worktree(&repo, &spoofed_copy).is_err());

        // WorkspaceAdmitter admits real_wt via registered project root, rejects spoofed_copy and unrelated dir.
        let unrelated = tmp.path().join("unrelated");
        fs::create_dir(&unrelated).unwrap();
        let mut admitter = WorkspaceAdmitter::new();
        admitter.add_project_root(&repo);
        assert!(admitter.admit_terminal_cwd(&repo, Some(&real_wt)).is_ok());
        assert!(admitter.admit_terminal_cwd(&repo, Some(&spoofed_copy)).is_err());
        assert!(admitter.admit_terminal_cwd(&unrelated, None).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pty_attach_resume_read_only_output_acks_osc_and_cleanup() {
        let tmp = tempfile::tempdir().unwrap();
        let mut admitter = WorkspaceAdmitter::new();
        admitter.add_project_root(tmp.path());

        let osc_sink = Arc::new(RecordingOscSink::new());
        let service = TerminalService::new(admitter, Some(osc_sink.clone()));

        let meta = service
            .open(TerminalOpenRequest {
                thread_id: "th-pty".to_owned(),
                terminal_id: "term-1".to_owned(),
                command: "/bin/sh".to_owned(),
                args: vec![
                    "-c".to_owned(),
                    "stty -echo; printf '\\033]9;4;1;42\\007ready\\n'; while IFS= read -r line; do printf 'echo:%s\\n' \"$line\"; done".to_owned(),
                ],
                cwd: tmp.path().to_path_buf(),
                worktree_path: None,
                env: BTreeMap::new(),
                replace_env: false,
                cols: 80,
                rows: 24,
                run_id: None,
            })
            .await
            .unwrap();
        assert!(meta.running);
        assert!(meta.pid.is_some());

        // Attach read-write viewer and observe read-only viewer.
        let rw = service
            .attach("th-pty", "term-1", Some("v-rw".to_owned()), None)
            .await
            .unwrap();
        let ro = service
            .observe("th-pty", "term-1", Some("v-ro".to_owned()), None)
            .await
            .unwrap();
        assert!(!rw.is_read_only());
        assert!(ro.is_read_only());

        // Read-only viewer MUST be blocked from write, resize, signal, clear.
        assert!(matches!(
            ro.write(b"forbidden\n").await,
            Err(TerminalError::ReadOnly(_))
        ));
        assert!(matches!(
            ro.resize(100, 30).await,
            Err(TerminalError::ReadOnly(_))
        ));
        assert!(matches!(
            ro.signal(canicode_native::pty::PtySignal::SIGINT).await,
            Err(TerminalError::ReadOnly(_))
        ));
        assert!(matches!(ro.clear().await, Err(TerminalError::ReadOnly(_))));

        // Drain output until `ready` arrives on both viewers (testing ACK flow).
        async fn collect_until(viewer: &TerminalViewerHandle, needle: &str) -> String {
            let mut acc = String::new();
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let events = viewer.next_events().await.unwrap();
                    let count = events.len();
                    for ev in events {
                        match ev {
                            TerminalStreamEvent::Snapshot { snapshot } => {
                                acc.push_str(&snapshot.history)
                            }
                            TerminalStreamEvent::Output { data, .. } => acc.push_str(&data),
                            _ => {}
                        }
                    }
                    viewer.ack(count).await.unwrap();
                    if acc.contains(needle) {
                        return;
                    }
                }
            })
            .await
            .expect("timed out waiting for PTY output");
            acc
        }

        collect_until(&rw, "ready").await;
        collect_until(&ro, "ready").await;

        // Verify OSC 9;4;1;42 progress was forwarded to traits::OscStatusSink.
        {
            let updates = osc_sink.updates.lock().unwrap();
            assert!(
                updates
                    .iter()
                    .any(|u| u.kind == OscStatusKind::Progress && u.progress_percent == Some(42))
            );
        }

        // Write from RW viewer -> both RW and RO observe reply.
        rw.write(b"ping-p4b\n").await.unwrap();
        collect_until(&rw, "echo:ping-p4b").await;
        collect_until(&ro, "echo:ping-p4b").await;

        // Resume with a new viewer -> snapshot immediately carries retained history (`echo:ping-p4b`).
        let resumed = service
            .resume("th-pty", "term-1", Some("v-resumed".to_owned()), None)
            .await
            .unwrap();
        let initial = resumed.pull_events().await.unwrap();
        assert_eq!(initial.len(), 1);
        match &initial[0] {
            TerminalStreamEvent::Snapshot { snapshot } => {
                assert!(snapshot.history.contains("echo:ping-p4b"));
                assert!(snapshot.running);
                assert!(!snapshot.read_only);
            }
            other => panic!("expected Snapshot on resume, got {other:?}"),
        }
        resumed.ack(1).await.unwrap();

        // Thread cleanup closes and reaps the PTY cleanly and clears OSC status.
        assert_eq!(service.close_thread_terminals("th-pty").await, 1);
        assert!(service.metadata("th-pty", "term-1").await.is_err());
        assert!(
            osc_sink
                .cleared
                .lock()
                .unwrap()
                .iter()
                .any(|s| s == "th-pty:term-1")
        );
        service.shutdown().await;
    }

    #[test]
    fn output_ack_window_backpressures_and_resyncs_on_overflow() {
        let mut win = OutputAckWindow::new(2, 2_048, 600);
        let snap_fn = || TerminalSnapshotPayload {
            thread_id: "t".to_owned(),
            terminal_id: "1".to_owned(),
            cwd: std::env::temp_dir(),
            worktree_path: None,
            pid: None,
            history: "latest-snapshot".to_owned(),
            cols: 80,
            rows: 24,
            running: true,
            exit_code: None,
            read_only: false,
        };

        win.push(TerminalStreamEvent::Output {
            thread_id: "t".to_owned(),
            terminal_id: "1".to_owned(),
            data: "a".repeat(20),
        });
        win.push(TerminalStreamEvent::Output {
            thread_id: "t".to_owned(),
            terminal_id: "1".to_owned(),
            data: "b".repeat(20),
        });
        let sent = win.drain_sendable(snap_fn);
        assert_eq!(sent.len(), 2);
        assert!(win.is_window_full());

        // Overflow queued budget (600 bytes) while viewer has not ACKed.
        for _ in 0..8 {
            win.push(TerminalStreamEvent::Output {
                thread_id: "t".to_owned(),
                terminal_id: "1".to_owned(),
                data: "overflow-chunk-0123456789".to_owned(),
            });
        }
        assert!(win.needs_resync());
        assert!(win.drain_sendable(snap_fn).is_empty());

        // Once viewer ACKs, window emits a fresh Snapshot resync frame and clears overflow.
        win.ack(2);
        let resync = win.drain_sendable(snap_fn);
        assert!(!win.needs_resync());
        assert!(matches!(
            resync.first(),
            Some(TerminalStreamEvent::Snapshot { snapshot }) if snapshot.history == "latest-snapshot"
        ));
    }
}

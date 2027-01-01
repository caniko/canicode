use std::sync::{Arc, Mutex};

use canicode_protocol::rpc::{TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS, TERMINAL_WRITE_MAX_LENGTH};
use t3_terminal::{Key, KeyAction, Terminal, TerminalRuntime, WasmiRuntime};
use tokio::sync::{mpsc, oneshot};

use crate::{MobileError, Result};

const MAX_CELLS: usize = 32_768;
const MAX_TEXT: usize = 512 * 1024;
const MAX_HISTORY: usize = 2 * 1024 * 1024;
const MAX_REPLIES: usize = 256;

fn check_size(cols: u16, rows: u16) -> Result<()> {
    if !(1..=TERMINAL_MAX_COLS).contains(&cols)
        || !(1..=TERMINAL_MAX_ROWS).contains(&rows)
        || usize::from(cols) * usize::from(rows) > MAX_CELLS
    {
        return Err(MobileError::Limit);
    }
    Ok(())
}

fn check_input(length: usize) -> Result<()> {
    if length > TERMINAL_WRITE_MAX_LENGTH {
        return Err(MobileError::Limit);
    }
    Ok(())
}

#[derive(uniffi::Record)]
pub struct TerminalCell {
    pub text: String,
    pub foreground_argb: u32,
    pub background_argb: u32,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub strikethrough: bool,
    pub overline: bool,
    pub invisible: bool,
}

#[derive(uniffi::Record)]
pub struct TerminalCursor {
    pub col: u16,
    pub row: u16,
}

#[derive(uniffi::Record)]
pub struct TerminalSnapshot {
    pub cols: u16,
    pub rows: u16,
    pub cursor: Option<TerminalCursor>,
    /// Row-major, including blank cells and wide-glyph continuations.
    pub cells: Vec<TerminalCell>,
}

#[derive(uniffi::Enum)]
pub enum TerminalKeyAction {
    Press,
    Repeat,
    Release,
}

#[derive(uniffi::Record)]
pub struct TerminalKey {
    pub action: TerminalKeyAction,
    pub key: u32,
    pub mods: u16,
    pub consumed_mods: u16,
    pub composing: bool,
    pub unshifted_codepoint: u32,
    pub text: String,
}

type Job = Box<dyn FnOnce(&mut dyn Terminal) + Send>;

#[derive(uniffi::Object)]
pub struct TerminalSession {
    read_only: bool,
    jobs: Mutex<Option<mpsc::Sender<Job>>>,
    worker: tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
}

#[uniffi::export(async_runtime = "tokio")]
pub async fn open_terminal(cols: u16, rows: u16, read_only: bool) -> Result<Arc<TerminalSession>> {
    check_size(cols, rows)?;
    let (jobs, mut queue) = mpsc::channel::<Job>(8);
    let (ready, started) = oneshot::channel();
    // Only the parsed module is shared by WasmiRuntime. Its store, callback table and
    // memory never leave this thread, even during cancellation or last-handle drop.
    let worker = tokio::task::spawn_blocking(move || {
        let Ok(mut vt) = WasmiRuntime.spawn_vt(cols, rows) else {
            return;
        };
        if ready.send(()).is_err() {
            return;
        }
        while let Some(job) = queue.blocking_recv() {
            job(vt.as_mut());
        }
    });
    started.await.map_err(|_| MobileError::Terminal)?;
    Ok(Arc::new(TerminalSession {
        read_only,
        jobs: Mutex::new(Some(jobs)),
        worker: tokio::sync::Mutex::new(Some(worker)),
    }))
}

impl TerminalSession {
    async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut dyn Terminal) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (send, receive) = oneshot::channel();
        self.jobs
            .lock()
            .map_err(|_| MobileError::Closed)?
            .as_ref()
            .ok_or(MobileError::Closed)?
            .try_send(Box::new(move |vt| {
                let result = work(vt);
                // A trap or a non-output operation must not seed the next live write.
                vt.take_replies();
                let _ = send.send(result);
            }))
            .map_err(|e| match e {
                mpsc::error::TrySendError::Full(_) => MobileError::Limit,
                mpsc::error::TrySendError::Closed(_) => MobileError::Closed,
            })?;
        receive.await.map_err(|_| MobileError::Closed)?
    }

    fn writable(&self) -> Result<()> {
        if self.read_only {
            Err(MobileError::ReadOnly)
        } else {
            Ok(())
        }
    }
}

#[uniffi::export]
impl TerminalSession {
    /// Replaces the screen with a complete history snapshot. Never returns PTY replies.
    pub async fn replay(&self, history: Vec<u8>) -> Result<()> {
        if history.len() > MAX_HISTORY {
            return Err(MobileError::Limit);
        }
        self.run(move |vt| {
            vt.reset_and_write(&history)
                .map_err(|_| MobileError::Terminal)
        })
        .await
    }

    /// Only replies from this live output may be forwarded to the PTY.
    pub async fn feed(&self, output: Vec<u8>) -> Result<Vec<Vec<u8>>> {
        check_input(output.len())?;
        let read_only = self.read_only;
        self.run(move |vt| {
            let mut replies = Vec::new();
            let mut bytes = 0;
            let mut overflow = false;
            // Drain the callback queue incrementally, including on an observing terminal.
            for chunk in output.chunks(1024) {
                vt.write(chunk).map_err(|_| MobileError::Terminal)?;
                let pending = vt.take_replies();
                if read_only || overflow {
                    continue;
                }
                for reply in pending {
                    bytes += reply.len();
                    if replies.len() >= MAX_REPLIES || bytes > TERMINAL_WRITE_MAX_LENGTH {
                        // Finish parsing the input even when we cannot return all its replies.
                        overflow = true;
                        break;
                    }
                    replies.push(reply);
                }
            }
            if overflow {
                Err(MobileError::Limit)
            } else {
                Ok(replies)
            }
        })
        .await
    }

    pub async fn snapshot(&self) -> Result<TerminalSnapshot> {
        self.run(|vt| {
            let snapshot = vt.snapshot().map_err(|_| MobileError::Terminal)?;
            let cols = snapshot.rows.first().ok_or(MobileError::Terminal)?.len();
            let rows = snapshot.rows.len();
            let argb = |[r, g, b]: [u8; 3]| u32::from_be_bytes([255, r, g, b]);
            let mut cells = Vec::with_capacity(rows * cols);
            let mut text_bytes = 0;
            for cell in snapshot.rows.iter().flat_map(|row| row.iter()) {
                text_bytes += cell.text.len();
                if text_bytes > MAX_TEXT {
                    return Err(MobileError::Limit);
                }
                cells.push(TerminalCell {
                    text: cell.text.clone(),
                    foreground_argb: argb(cell.foreground),
                    background_argb: argb(cell.background),
                    bold: cell.bold,
                    italic: cell.italic,
                    underline: cell.underline,
                    strikethrough: cell.strikethrough,
                    overline: cell.overline,
                    invisible: cell.invisible,
                });
            }
            Ok(TerminalSnapshot {
                cols: cols as u16,
                rows: rows as u16,
                cursor: snapshot
                    .cursor
                    .map(|(col, row)| TerminalCursor { col, row }),
                cells,
            })
        })
        .await
    }

    pub async fn hyperlink_at(&self, col: u16, row: u16) -> Result<Option<String>> {
        self.run(move |vt| {
            let uri = vt
                .hyperlink_at(col, row)
                .map_err(|_| MobileError::Terminal)?;
            if uri.as_ref().is_some_and(|s| s.len() > 8192) {
                return Err(MobileError::Limit);
            }
            Ok(uri)
        })
        .await
    }

    pub async fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        self.writable()?;
        check_size(cols, rows)?;
        self.run(move |vt| vt.resize(cols, rows).map_err(|_| MobileError::Terminal))
            .await
    }

    pub async fn encode_key(&self, key: TerminalKey) -> Result<Vec<u8>> {
        self.writable()?;
        check_input(key.text.len())?;
        self.run(move |vt| {
            let data = vt
                .encode_key(Key {
                    action: match key.action {
                        TerminalKeyAction::Press => KeyAction::Press,
                        TerminalKeyAction::Repeat => KeyAction::Repeat,
                        TerminalKeyAction::Release => KeyAction::Release,
                    },
                    key: key.key,
                    mods: key.mods,
                    consumed_mods: key.consumed_mods,
                    composing: key.composing,
                    unshifted_codepoint: key.unshifted_codepoint,
                    text: &key.text,
                })
                .map_err(|_| MobileError::Terminal)?;
            check_input(data.len())?;
            Ok(data)
        })
        .await
    }

    pub async fn encode_paste(&self, text: String) -> Result<Vec<u8>> {
        self.writable()?;
        check_input(text.len())?;
        self.run(move |vt| {
            let data = vt.encode_paste(&text).map_err(|_| MobileError::Terminal)?;
            check_input(data.len())?;
            Ok(data)
        })
        .await
    }

    pub async fn shutdown(&self) -> Result<()> {
        self.jobs.lock().map_err(|_| MobileError::Closed)?.take();
        let mut worker = self.worker.lock().await;
        if let Some(task) = worker.as_mut() {
            let result = task.await;
            worker.take();
            result.map_err(|_| MobileError::Terminal)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn split_utf8_csi_and_osc_survive_snapshots_and_resize() -> Result<()> {
        let vt = open_terminal(12, 4, false).await?;
        for chunk in [
            b"\xe7".as_slice(),
            b"\x95\x8c\x1b[",
            b"1mA\x1b]8;;https://ex",
            b"ample.org/\x1b",
            b"\\B\x1b]8;;\x07",
        ] {
            assert!(vt.feed(chunk.to_vec()).await?.is_empty());
            vt.snapshot().await?;
        }
        let screen = vt.snapshot().await?;
        assert_eq!(screen.cells[0].text, "界");
        assert_eq!(screen.cells[2].text, "A");
        assert!(screen.cells[2].bold);
        assert_eq!(screen.cells[3].text, "B");
        assert_eq!(
            vt.hyperlink_at(3, 0).await?.as_deref(),
            Some("https://example.org/")
        );
        vt.resize(16, 5).await?;
        let resized = vt.snapshot().await?;
        assert_eq!(
            (resized.cols, resized.rows, resized.cells.len()),
            (16, 5, 80)
        );
        assert_eq!(resized.cells[2].text, "A");
        vt.shutdown().await
    }

    #[tokio::test]
    async fn replay_observation_and_shutdown_cannot_leak_replies() -> Result<()> {
        let vt = open_terminal(12, 4, false).await?;
        let observer = open_terminal(12, 4, true).await?;
        assert_eq!(vt.feed(b"\x1b[5n".to_vec()).await?, [b"\x1b[0n"]);
        vt.replay(b"old\x1b[5n\x1b[6n\x1b[?2004h".to_vec()).await?;
        assert!(vt.feed(b"\x1b[6".to_vec()).await?.is_empty());
        assert_eq!(vt.feed(b"n".to_vec()).await?, [b"\x1b[1;4R"]);
        assert_eq!(vt.encode_paste("a".into()).await?, b"\x1b[200~a\x1b[201~");
        assert!(observer.feed(b"X\x1b[6n".to_vec()).await?.is_empty());
        assert!(matches!(
            observer.encode_paste("a".into()).await,
            Err(MobileError::ReadOnly)
        ));
        assert!(matches!(
            observer.resize(4, 4).await,
            Err(MobileError::ReadOnly)
        ));
        vt.shutdown().await?;
        vt.shutdown().await?;
        assert!(matches!(vt.snapshot().await, Err(MobileError::Closed)));
        assert_eq!(observer.snapshot().await?.cells[0].text, "X");
        observer.shutdown().await
    }

    #[tokio::test]
    async fn rejects_oversize_work_and_drains_excess_replies() -> Result<()> {
        assert!(matches!(
            open_terminal(1000, 500, false).await,
            Err(MobileError::Limit)
        ));
        let vt = open_terminal(10, 4, false).await?;
        assert!(matches!(
            vt.feed(vec![0; TERMINAL_WRITE_MAX_LENGTH + 1]).await,
            Err(MobileError::Limit)
        ));
        let mut flood = b"\x1b[5n".repeat(MAX_REPLIES * 3);
        flood.push(b'Z');
        assert!(matches!(vt.feed(flood).await, Err(MobileError::Limit)));
        assert_eq!(vt.snapshot().await?.cells[0].text, "Z");
        assert_eq!(vt.feed(b"\x1b[5n".to_vec()).await?, [b"\x1b[0n"]);
        vt.shutdown().await
    }
}

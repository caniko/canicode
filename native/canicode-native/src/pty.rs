use anyhow::{Result, bail};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use piying::{
    Actor,
    actor::{ActorId, ActorRef, Spawn, WeakActorRef},
    error::{ActorStopReason, PanicError},
    mailbox,
    message::{Context, Message},
};
#[cfg(not(windows))]
use portable_pty::{Child, CommandBuilder, MasterPty, native_pty_system};
use portable_pty::PtySize;
#[cfg(windows)]
use crate::pty_windows::{self, Console, PtyJob, WinChild};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashMap},
    convert::Infallible,
    io::{Read, Write},
    ops::ControlFlow,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{broadcast, oneshot};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Frame<'a> {
    Output(&'a [u8]),
    Input(&'a [u8]),
    Resize { cols: u16, rows: u16 },
    Exit(u32),
}

pub fn encode_frame(frame: Frame<'_>) -> Vec<u8> {
    match frame {
        Frame::Output(data) | Frame::Input(data) => {
            let mut out = Vec::with_capacity(data.len() + 1);
            out.push(if matches!(frame, Frame::Output(_)) {
                0
            } else {
                1
            });
            out.extend_from_slice(data);
            out
        }
        Frame::Resize { cols, rows } => [
            vec![2],
            cols.to_be_bytes().to_vec(),
            rows.to_be_bytes().to_vec(),
        ]
        .concat(),
        Frame::Exit(code) => [vec![3], code.to_be_bytes().to_vec()].concat(),
    }
}

pub fn decode_frame(frame: &[u8]) -> Result<Frame<'_>> {
    Ok(match frame {
        [0, data @ ..] => Frame::Output(data),
        [1, data @ ..] => Frame::Input(data),
        [2, a, b, c, d] => Frame::Resize {
            cols: u16::from_be_bytes([*a, *b]),
            rows: u16::from_be_bytes([*c, *d]),
        },
        [3, a, b, c, d] => Frame::Exit(u32::from_be_bytes([*a, *b, *c, *d])),
        _ => bail!("invalid PTY binary frame"),
    })
}

pub fn encode_base64(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}
pub fn decode_base64(data: &str) -> Result<Vec<u8>> {
    Ok(STANDARD.decode(data)?)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnPty {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub replace_env: bool,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Clone, Debug)]
pub enum PtyEvent {
    Output(Arc<[u8]>),
    Exit(u32),
}

#[derive(Debug)]
pub struct PtySession {
    pub actor: ActorRef<PtyActor>,
    pub pid: u32,
    pub device: Option<PathBuf>,
    pub events: broadcast::Receiver<PtyEvent>,
}

impl Drop for PtySession {
    fn drop(&mut self) {
        self.actor.kill();
    }
}

#[derive(Default)]
pub struct PtySupervisor {
    sessions: HashMap<ActorId, ActorRef<PtyActor>>,
}

impl PtySupervisor {
    pub fn start() -> ActorRef<Self> {
        Self::spawn_with_mailbox(Self::default(), mailbox::bounded(32))
    }
}

impl Actor for PtySupervisor {
    type Args = Self;
    type Error = Infallible;
    async fn on_start(state: Self, _: ActorRef<Self>) -> Result<Self, Self::Error> {
        Ok(state)
    }
    async fn on_link_died(
        &mut self,
        _: WeakActorRef<Self>,
        id: ActorId,
        reason: ActorStopReason,
    ) -> Result<ControlFlow<ActorStopReason>, Self::Error> {
        if self.sessions.remove(&id).is_some() || matches!(reason, ActorStopReason::Normal) {
            Ok(ControlFlow::Continue(()))
        } else {
            Ok(ControlFlow::Break(reason))
        }
    }
    async fn on_stop(
        &mut self,
        _: WeakActorRef<Self>,
        _: ActorStopReason,
    ) -> Result<(), Self::Error> {
        for actor in self.sessions.values() {
            actor.kill();
        }
        futures::future::join_all(self.sessions.values().map(ActorRef::wait_for_shutdown)).await;
        Ok(())
    }
}
impl Message<SpawnPty> for PtySupervisor {
    type Reply = Result<PtySession>;

    async fn handle(
        &mut self,
        spec: SpawnPty,
        ctx: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        let (mut state, mut reader) =
            tokio::task::spawn_blocking(move || PtyActor::open(spec)).await??;
        let pid = state.process.pid;
        #[cfg(unix)]
        let device = state.master.tty_name();
        #[cfg(not(unix))]
        let device = None;
        let events = state.events.subscribe();
        let output = state.events.clone();
        let (reader_done, drained) = oneshot::channel();
        state.drained = Some(drained);
        let actor =
            PtyActor::spawn_link_with_mailbox(ctx.actor_ref(), state, mailbox::bounded(32)).await;
        let monitor = actor.downgrade();
        tokio::task::spawn_blocking(move || {
            let mut buf = [0; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let _ = output.send(PtyEvent::Output(Arc::from(&buf[..n])));
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            let _ = reader_done.send(());
        });
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(100));
            loop {
                interval.tick().await;
                let Some(actor) = monitor.upgrade() else {
                    break;
                };
                if actor.tell(CheckExit).await.is_err() {
                    break;
                }
            }
        });
        self.sessions.insert(actor.id(), actor.clone());
        Ok(PtySession {
            actor,
            pid,
            device,
            events,
        })
    }
}

// Session failures do not restart the session or disturb other sessions.
impl Drop for PtySupervisor {
    fn drop(&mut self) {
        for actor in self.sessions.values() {
            actor.kill();
        }
    }
}

pub struct PtyActor {
    process: ProcessGuard,
    #[cfg(not(windows))]
    master: Box<dyn MasterPty + Send>,
    #[cfg(windows)]
    master: Console,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    events: broadcast::Sender<PtyEvent>,
    drained: Option<oneshot::Receiver<()>>,
}

impl PtyActor {
    fn open(spec: SpawnPty) -> Result<(Self, Box<dyn Read + Send>)> {
        #[cfg(target_os = "linux")]
        let session = crate::pty_tree::new_session()?;
        #[cfg(target_os = "linux")]
        let leader_owner;
        #[cfg(not(windows))]
        let (master, child, pid, reader, writer) = {
            let pair = native_pty_system().openpty(size(spec.cols, spec.rows)?)?;
            let mut command = CommandBuilder::new(spec.command);
            if spec.replace_env {
                command.env_clear();
            }
            command.args(spec.args);
            if let Some(cwd) = spec.cwd {
                command.cwd(cwd);
            }
            for (key, value) in spec.env {
                command.env(key, value);
            }
            #[cfg(target_os = "linux")]
            command.env(crate::pty_tree::SESSION_ENV, &session);
            let reader = pair.master.try_clone_reader()?;
            let writer = pair.master.take_writer()?;
            #[cfg(target_os = "linux")]
            let (mut child, owner) = crate::pty_tree::ChildOwner::spawn(
                || pair.slave.spawn_command(command),
                |child| child.process_id(),
            )?;
            #[cfg(target_os = "linux")]
            { leader_owner = owner; }
            #[cfg(not(target_os = "linux"))]
            let mut child = pair.slave.spawn_command(command)?;
            let Some(pid) = child.process_id() else {
                let _ = child.kill();
                let _ = child.wait();
                bail!("PTY child has no process ID");
            };
            (pair.master, child, pid, reader, writer)
        };
        #[cfg(windows)]
        let pty_windows::Opened { console: master, child, job, reader, writer } =
            pty_windows::open(size(spec.cols, spec.rows)?, spec)?;
        #[cfg(windows)]
        let pid = child.pid();
        let (events, _) = broadcast::channel(128);
        Ok((
            Self {
                process: ProcessGuard {
                    child: Some(child),
                    pid,
                    #[cfg(target_os = "linux")]
                    session,
                    #[cfg(target_os = "linux")]
                    leader_owner,
                    #[cfg(windows)]
                    job: Some(job),
                },
                master,
                writer: Arc::new(Mutex::new(writer)),
                events,
                drained: None,
            },
            reader,
        ))
    }
}

fn size(cols: u16, rows: u16) -> Result<PtySize> {
    if !(1..=1000).contains(&cols) || !(1..=500).contains(&rows) {
        bail!("PTY size must be 1–1000 columns by 1–500 rows");
    }
    Ok(PtySize {
        cols,
        rows,
        pixel_width: 0,
        pixel_height: 0,
    })
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub enum PtySignal {
    SIGHUP,
    SIGINT,
    SIGTERM,
    SIGKILL,
}

struct ProcessGuard {
    #[cfg(not(windows))]
    child: Option<Box<dyn Child + Send + Sync>>,
    #[cfg(windows)]
    child: Option<WinChild>,
    #[cfg(target_os = "linux")]
    session: String,
    #[cfg(target_os = "linux")]
    leader_owner: Option<crate::pty_tree::ChildOwner>,
    pid: u32,
    #[cfg(windows)]
    job: Option<PtyJob>,
}

impl ProcessGuard {
    #[cfg(unix)]
    fn signal(&self, signal: PtySignal) -> Result<()> {
        use nix::sys::signal::{Signal, killpg};
        let signal = match signal {
            PtySignal::SIGHUP => Signal::SIGHUP,
            PtySignal::SIGINT => Signal::SIGINT,
            PtySignal::SIGTERM => Signal::SIGTERM,
            PtySignal::SIGKILL => Signal::SIGKILL,
        };
        killpg(nix::unistd::Pid::from_raw(i32::try_from(self.pid)?), signal)?;
        Ok(())
    }

    #[cfg(not(unix))]
    fn signal(&mut self, signal: PtySignal) -> Result<()> {
        if !matches!(signal, PtySignal::SIGTERM | PtySignal::SIGKILL) {
            bail!("POSIX PTY signals are unsupported on this platform");
        }
        #[cfg(windows)]
        if let Some(job) = &self.job {
            return job.terminate();
        }
        if let Some(child) = &mut self.child {
            child.kill()?;
        }
        Ok(())
    }

    fn terminate(&mut self) -> Option<u32> {
        let child = self.child.take()?;
        #[cfg(not(windows))]
        let mut child = child;
        #[cfg(unix)]
        if let Ok(pid) = i32::try_from(self.pid) {
            let pid = nix::unistd::Pid::from_raw(pid);
            #[cfg(target_os = "linux")]
            let descendants = crate::pty_tree::terminate(pid, &self.session);
            #[cfg(not(target_os = "linux"))]
            crate::pty_tree::terminate(pid);
            let code = child.wait().ok().map(|status| status.exit_code());
            // Keep the leader registered through wait so another PTY cannot reap it first.
            #[cfg(target_os = "linux")]
            drop(self.leader_owner.take());
            #[cfg(target_os = "linux")]
            crate::pty_tree::reap(descendants, &self.session);
            return code;
        } else {
            let _ = child.kill();
        }
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            let _ = job.terminate();
        }
        #[cfg(not(any(unix, windows)))]
        let _ = child.kill();
        #[cfg(not(windows))]
        {
            child.wait().ok().map(|status| status.exit_code())
        }
        #[cfg(windows)]
        child.wait().ok()
    }
}

impl Drop for ProcessGuard {
    fn drop(&mut self) {
        self.terminate();
    }
}
impl Actor for PtyActor {
    type Args = Self;
    type Error = Infallible;
    async fn on_start(state: Self, _: ActorRef<Self>) -> Result<Self, Self::Error> {
        Ok(state)
    }
    async fn on_panic(
        &mut self,
        _: WeakActorRef<Self>,
        err: PanicError,
    ) -> Result<ControlFlow<ActorStopReason>, Self::Error> {
        Ok(ControlFlow::Break(ActorStopReason::Panicked(err)))
    }
    async fn on_stop(
        &mut self,
        _: WeakActorRef<Self>,
        _: ActorStopReason,
    ) -> Result<(), Self::Error> {
        let mut process = ProcessGuard {
            child: self.process.child.take(),
            pid: self.process.pid,
            #[cfg(target_os = "linux")]
            session: std::mem::take(&mut self.process.session),
            #[cfg(target_os = "linux")]
            leader_owner: self.process.leader_owner.take(),
            #[cfg(windows)]
            job: self.process.job.take(),
        };
        let code = tokio::task::spawn_blocking(move || process.terminate())
            .await
            .ok()
            .flatten();
        if let Some(drained) = self.drained.take() {
            let _ = tokio::time::timeout(Duration::from_secs(1), drained).await;
        }
        let _ = self.events.send(PtyEvent::Exit(code.unwrap_or(1)));
        Ok(())
    }
}

pub struct WritePty(pub Vec<u8>);
pub struct ResizePty {
    pub cols: u16,
    pub rows: u16,
}
pub struct ClosePty;
struct CheckExit;

impl Message<WritePty> for PtyActor {
    type Reply = Result<()>;
    async fn handle(&mut self, msg: WritePty, ctx: &mut Context<Self, Self::Reply>) -> Self::Reply {
        if msg.0.len() > 262_144 {
            bail!("PTY write exceeds 256 KiB");
        }
        let writer = self.writer.clone();
        let write = tokio::task::spawn_blocking(move || -> Result<()> {
            let mut writer = writer
                .lock()
                .map_err(|_| anyhow::anyhow!("PTY writer failed"))?;
            writer.write_all(&msg.0)?;
            writer.flush()?;
            Ok(())
        });
        match tokio::time::timeout(Duration::from_secs(2), write).await {
            Ok(result) => result?,
            Err(_) => {
                ctx.stop();
                bail!("PTY stopped reading input");
            }
        }
    }
}

impl Message<ResizePty> for PtyActor {
    type Reply = Result<()>;
    async fn handle(&mut self, msg: ResizePty, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        self.master.resize(size(msg.cols, msg.rows)?)
    }
}

impl Message<PtySignal> for PtyActor {
    type Reply = Result<()>;
    async fn handle(
        &mut self,
        signal: PtySignal,
        _: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        self.process.signal(signal)
    }
}

impl Message<ClosePty> for PtyActor {
    type Reply = ();
    async fn handle(&mut self, _: ClosePty, ctx: &mut Context<Self, Self::Reply>) {
        ctx.stop();
    }
}

impl Message<CheckExit> for PtyActor {
    type Reply = ();
    async fn handle(&mut self, _: CheckExit, ctx: &mut Context<Self, Self::Reply>) {
        #[cfg(unix)]
        if !i32::try_from(self.process.pid).ok().is_some_and(|pid| {
            crate::pty_tree::leader_running(nix::unistd::Pid::from_raw(pid))
        }) {
            ctx.stop();
        }
        #[cfg(not(unix))]
        if let Some(child) = self.process.child.as_mut()
            && !matches!(child.try_wait(), Ok(None))
        {
            ctx.stop();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    static PTY_TESTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    struct Crash;

    impl Message<Crash> for PtyActor {
        type Reply = ();
        async fn handle(&mut self, _: Crash, _: &mut Context<Self, ()>) {
            panic!("deliberate PTY panic");
        }
    }

    #[test]
    fn framing_round_trips_bytes_and_rejects_bad_lengths() {
        for frame in [
            Frame::Input(&[0, 0x80, 0xff]),
            Frame::Output(&[0, 0x80, 0xff]),
            Frame::Resize {
                cols: 120,
                rows: 80,
            },
            Frame::Exit(137),
        ] {
            assert_eq!(decode_frame(&encode_frame(frame.clone())).unwrap(), frame);
        }
        for malformed in [&[][..], &[2, 0, 0][..], &[3, 0, 0, 0, 0, 0][..], &[99][..]] {
            assert!(decode_frame(malformed).is_err());
        }
        let bytes = [0, 0x80, 0xff];
        assert_eq!(decode_base64(&encode_base64(&bytes)).unwrap(), bytes);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn panic_reaps_child_but_sibling_keeps_doing_io() {
        #[cfg(target_os = "linux")]
        let _serial = PTY_TESTS.lock().await;
        async fn read_until(session: &mut PtySession, marker: &[u8]) {
            tokio::time::timeout(Duration::from_secs(5), async {
                let mut data = Vec::new();
                while let PtyEvent::Output(chunk) = session.events.recv().await.unwrap() {
                    data.extend_from_slice(&chunk);
                    if data.windows(marker.len()).any(|part| part == marker) {
                        return;
                    }
                }
                panic!("PTY exited before expected output");
            })
            .await
            .unwrap();
        }
        let supervisor = PtySupervisor::start();
        let make = || {
            SpawnPty { command: "/bin/sh".into(), args: vec!["-c".into(), "stty -echo; printf 'ready\\n'; while IFS= read -r line; do printf 'reply:%s\\n' \"$line\"; done".into()], cwd: None, env: BTreeMap::new(), replace_env: false, cols: 80, rows: 24 }
        };
        let mut victim = supervisor.ask(make()).await.unwrap();
        let mut sibling = supervisor.ask(make()).await.unwrap();
        read_until(&mut victim, b"ready").await;
        read_until(&mut sibling, b"ready").await;
        victim.actor.tell(Crash).await.unwrap();
        victim.actor.wait_for_shutdown().await;
        assert_eq!(
            nix::sys::wait::waitpid(
                nix::unistd::Pid::from_raw(victim.pid.try_into().unwrap()),
                Some(nix::sys::wait::WaitPidFlag::WNOHANG)
            ),
            Err(nix::errno::Errno::ECHILD)
        );
        sibling
            .actor
            .ask(WritePty(b"still-running\n".to_vec()))
            .await
            .unwrap();
        read_until(&mut sibling, b"reply:still-running").await;
        sibling.actor.ask(ClosePty).await.unwrap();
        sibling.actor.wait_for_shutdown().await;
        supervisor.stop_gracefully().await.unwrap();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn close_drop_and_panic_kill_detached_descendants() -> Result<()> {
        use anyhow::Context as _;
        use nix::{libc, sys::wait::{WaitPidFlag, waitpid}, unistd::{Pid, getpgid}};
        use std::os::fd::{FromRawFd, OwnedFd};
        use tokio::io::unix::AsyncFd;

        let _serial = PTY_TESTS.lock().await;

        tokio::time::timeout(Duration::from_secs(8), async {
            let supervisor = PtySupervisor::start();
            for teardown in ["close", "drop", "panic", "shutdown"] {
                let mut session = supervisor.ask(SpawnPty {
                    command: "/bin/sh".into(),
                    args: vec!["-c".into(),
                        "setsid -f /bin/sh -c 'trap \"\" TERM; printf \"detached:%s\\n\" \"$$\"; exec sleep 30'; printf 'reparented\\n'; read -r line".into()],
                    cwd: None, env: BTreeMap::new(), replace_env: false, cols: 80, rows: 24,
                }).await.map_err(|err| anyhow::anyhow!("{err}"))?;
                let leader = Pid::from_raw(session.pid.try_into()?);
                let mut output = Vec::new();
                let child = loop {
                    match session.events.recv().await? {
                        PtyEvent::Output(bytes) => output.extend_from_slice(&bytes),
                        PtyEvent::Exit(_) => bail!("PTY exited before its detached child started"),
                    }
                    let text = String::from_utf8_lossy(&output);
                    if text.lines().any(|line| line == "reparented")
                        && let Some(pid) = text.split_inclusive('\n').find_map(|line| {
                        line.ends_with('\n').then_some(line)?.strip_prefix("detached:")?.trim().parse::<i32>().ok()
                    }) {
                        break Pid::from_raw(pid);
                    }
                };
                assert_eq!(getpgid(Some(child))?, child);
                assert_ne!(child, getpgid(Some(leader))?);
                assert!(crate::pty_tree::is_direct_child(child), "{teardown}");
                // SAFETY: pidfd_open takes a live PID and zero flags, and returns a new fd.
                let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, child.as_raw(), 0) };
                if fd < 0 {
                    return Err(std::io::Error::last_os_error()).context("opening detached child pidfd");
                }
                // SAFETY: a successful pidfd_open transferred ownership of this fd.
                let fd = unsafe { OwnedFd::from_raw_fd(i32::try_from(fd)?) };
                // SAFETY: AsyncFd exclusively owns the fd until deregistration.
                let exited = unsafe { AsyncFd::register_with_interest(fd, tokio::io::Interest::READABLE) }?;
                let actor = session.actor.clone();
                match teardown {
                    "close" => actor.ask(ClosePty).await?,
                    "drop" => drop(session),
                    "panic" => actor.tell(Crash).await?,
                    "shutdown" => {
                        supervisor.stop_gracefully().await?;
                        supervisor.wait_for_shutdown().await;
                    }
                    _ => unreachable!(),
                }
                actor.wait_for_shutdown().await;
                let _ = exited.readable().await?;
                assert!(!crate::pty_tree::process_exists(child), "{teardown}: child was not reaped");
                assert_eq!(waitpid(leader, Some(WaitPidFlag::WNOHANG)), Err(nix::errno::Errno::ECHILD), "{teardown}");
            }
            Ok(())
        }).await?
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn close_reaps_an_already_exited_detached_grandchild_but_not_owned_commands() -> Result<()> {
        use nix::unistd::{Pid, getsid};
        use std::process::Command;

        let _serial = PTY_TESTS.lock().await;
        tokio::time::timeout(Duration::from_secs(5), async {
            let supervisor = PtySupervisor::start();
            let mut session = supervisor.ask(SpawnPty {
                command: "/bin/sh".into(),
                args: vec!["-c".into(),
                    "setsid -f /bin/sh -c 'printf \"detached:%s\\n\" \"$$\"; exit 0'; read -r line".into()],
                cwd: None, env: BTreeMap::new(), replace_env: false, cols: 80, rows: 24,
            }).await.map_err(|err| anyhow::anyhow!("{err}"))?;
            let mut output = Vec::new();
            let zombie = loop {
                match session.events.recv().await? {
                    PtyEvent::Output(bytes) => output.extend_from_slice(&bytes),
                    PtyEvent::Exit(_) => bail!("PTY exited before reporting its detached child"),
                }
                if let Some(pid) = String::from_utf8_lossy(&output).split_inclusive('\n').find_map(|line| {
                    line.ends_with('\n').then_some(line)?.strip_prefix("detached:")?.trim().parse::<i32>().ok()
                }) {
                    break Pid::from_raw(pid);
                }
            };
            assert_eq!(getsid(Some(zombie))?, zombie);

            let (mut command, _owner) = crate::pty_tree::ChildOwner::spawn(
                || Command::new("/bin/sh").args(["-c", "exit 37"]).spawn(),
                |child| Some(child.id()),
            )?;
            let owned_pid = Pid::from_raw(command.id().try_into()?);
            while !crate::pty_tree::is_child_zombie(zombie)
                || !crate::pty_tree::is_child_zombie(owned_pid)
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            session.actor.ask(ClosePty).await?;
            session.actor.wait_for_shutdown().await;
            assert!(!crate::pty_tree::process_exists(zombie));
            assert_eq!(command.wait()?.code(), Some(37));
            supervisor.stop_gracefully().await?;
            Ok(())
        }).await?
    }
}

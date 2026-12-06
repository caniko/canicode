use nix::{
    sys::signal::{Signal, kill, killpg},
    unistd::{Pid, getpgrp},
};
use std::{collections::{HashMap, HashSet}, time::Duration};

#[cfg(target_os = "linux")]
pub(crate) const SESSION_ENV: &str = "CANICODE_PTY_SESSION_ID";

#[cfg(target_os = "linux")]
pub(crate) fn new_session() -> anyhow::Result<String> {
    nix::sys::prctl::set_child_subreaper(true)?;
    Ok(uuid::Uuid::new_v4().to_string())
}

#[cfg(target_os = "linux")]
static CHILD_OWNERS: std::sync::LazyLock<std::sync::Mutex<HashMap<u32, usize>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

#[cfg(target_os = "linux")]
fn child_owners() -> std::sync::MutexGuard<'static, HashMap<u32, usize>> {
    CHILD_OWNERS.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(target_os = "linux")]
pub(crate) struct ChildOwner(u32);

#[cfg(target_os = "linux")]
impl ChildOwner {
    pub(crate) fn spawn<T, E>(
        spawn: impl FnOnce() -> Result<T, E>,
        pid: impl FnOnce(&T) -> Option<u32>,
    ) -> Result<(T, Option<Self>), E> {
        // A fast exit must not be visible to the reaper before registration.
        let mut owners = child_owners();
        let child = spawn()?;
        let owner = pid(&child).map(|pid| {
            *owners.entry(pid).or_default() += 1;
            Self(pid)
        });
        Ok((child, owner))
    }
}

#[cfg(target_os = "linux")]
impl Drop for ChildOwner {
    fn drop(&mut self) {
        let mut owners = child_owners();
        // The kernel can reuse a PID after wait returns but before its owner drops.
        if let std::collections::hash_map::Entry::Occupied(mut count) = owners.entry(self.0) {
            *count.get_mut() -= 1;
            if *count.get() == 0 {
                count.remove();
            }
        }
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn command_output(command: &mut std::process::Command) -> std::io::Result<std::process::Output> {
    use std::process::Stdio;

    let (child, _owner) = ChildOwner::spawn(
        || command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn(),
        |child| Some(child.id()),
    )?;
    child.wait_with_output()
}

#[cfg(target_os = "linux")]
fn has_session(pid: Pid, marker: &[u8]) -> bool {
    use std::os::unix::fs::MetadataExt;
    let path = format!("/proc/{}/environ", pid.as_raw());
    std::fs::metadata(&path).is_ok_and(|meta| meta.uid() == nix::unistd::geteuid().as_raw())
        && std::fs::read(path).is_ok_and(|env| env.split(|&byte| byte == 0).any(|var| var == marker))
}

struct Process {
    pid: Pid,
    parent: Pid,
    group: Pid,
    session: Option<Pid>,
    started: u64,
    exited: bool,
    #[cfg(target_os = "linux")]
    zombie: bool,
}

#[cfg(target_os = "linux")]
fn read_process(pid: Pid) -> Option<Process> {
    let stat = std::fs::read(format!("/proc/{}/stat", pid.as_raw())).ok()?;
    let fields = stat.get(stat.iter().rposition(|&b| b == b')')? + 1..)?;
    let mut fields = std::str::from_utf8(fields).ok()?.split_ascii_whitespace();
    let state = fields.next()?;
    let exited = matches!(state, "Z" | "X");
    let parent = Pid::from_raw(fields.next()?.parse().ok()?);
    let group = Pid::from_raw(fields.next()?.parse().ok()?);
    let session = Pid::from_raw(fields.next()?.parse().ok()?);
    let started = fields.nth(15)?.parse().ok()?;
    Some(Process { pid, parent, group, session: Some(session), started, exited, zombie: state == "Z" })
}

#[cfg(target_os = "linux")]
fn processes() -> impl Iterator<Item = Process> {
    std::fs::read_dir("/proc").into_iter().flatten().filter_map(|entry| {
        let pid = entry.ok()?.file_name().to_str()?.parse().ok()?;
        read_process(Pid::from_raw(pid))
    })
}

#[cfg(not(target_os = "linux"))]
fn processes() -> impl Iterator<Item = Process> {
    use sysinfo::{ProcessesToUpdate, ProcessRefreshKind, System};
    let mut system = System::new();
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    system.processes().values().filter_map(|process| {
        let raw = process.pid().as_u32();
        let pid = Pid::from_raw(raw.try_into().ok()?);
        #[cfg(target_os = "macos")]
        {
            let info = crate::darwin_process::bsd_info(raw)?;
            Some(Process {
                pid,
                parent: Pid::from_raw(info.pbi_ppid.try_into().ok()?),
                group: Pid::from_raw(info.pbi_pgid.try_into().ok()?),
                session: nix::unistd::getsid(Some(pid)).ok(),
                started: crate::darwin_process::start_time_micros(&info),
                exited: info.pbi_status == nix::libc::SZOMB,
            })
        }
        #[cfg(not(target_os = "macos"))]
        Some(Process {
            pid,
            parent: Pid::from_raw(process.parent()?.as_u32().try_into().ok()?),
            group: nix::unistd::getpgid(Some(pid)).ok()?,
            session: nix::unistd::getsid(Some(pid)).ok(),
            started: process.start_time(),
            exited: matches!(process.status(), sysinfo::ProcessStatus::Zombie | sysinfo::ProcessStatus::Dead),
        })
    }).collect::<Vec<_>>().into_iter()
}

fn owned(
    leader: Option<Pid>,
    known: &HashMap<Pid, Process>,
    #[cfg(target_os = "linux")] marker: &[u8],
) -> HashMap<Pid, Process> {
    let mut by_parent = HashMap::<_, Vec<_>>::new();
    let mut queue = leader.into_iter().collect::<Vec<_>>();
    let mut result = HashMap::new();
    for process in processes() {
        #[cfg(target_os = "linux")]
        let marked = !process.exited && has_session(process.pid, marker);
        #[cfg(not(target_os = "linux"))]
        let marked = false;
        if marked
            || leader.is_some_and(|pid| process.pid == pid || process.session == Some(pid))
            || known.get(&process.pid).is_some_and(|prior| prior.started == process.started)
        {
            queue.push(process.pid);
            result.insert(process.pid, process);
        } else {
            by_parent.entry(process.parent).or_default().push(process);
        }
    }
    while let Some(parent) = queue.pop() {
        for child in by_parent.remove(&parent).into_iter().flatten() {
            queue.push(child.pid);
            result.insert(child.pid, child);
        }
    }
    result
}

fn signal(leader: Pid, tree: &HashMap<Pid, Process>, signal: Signal) {
    let own_group = getpgrp();
    let mut groups = HashSet::new();
    for process in tree.values().filter(|process| !process.exited) {
        if process.group.as_raw() > 0 && process.group != own_group && groups.insert(process.group) {
            let _ = killpg(process.group, signal);
        }
        if process.pid != leader {
            let _ = kill(process.pid, signal);
        }
    }
    // The unreaped PTY session leader pins its process-group ID even after exit.
    if leader != own_group && groups.insert(leader) {
        let _ = killpg(leader, signal);
    }
    let _ = kill(leader, signal);
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn terminate(leader: Pid) {
    let tree = owned(Some(leader), &HashMap::new());
    signal(leader, &tree, Signal::SIGTERM);
    std::thread::sleep(Duration::from_millis(100));
    signal(leader, &owned(Some(leader), &tree), Signal::SIGKILL);
}

#[cfg(target_os = "linux")]
pub(crate) struct Descendants(HashMap<Pid, Process>);

#[cfg(target_os = "linux")]
pub(crate) fn terminate(leader: Pid, session: &str) -> Descendants {
    let marker = format!("{SESSION_ENV}={session}");
    let tree = owned(Some(leader), &HashMap::new(), marker.as_bytes());
    signal(leader, &tree, Signal::SIGTERM);
    std::thread::sleep(Duration::from_millis(100));
    let mut tree = owned(Some(leader), &tree, marker.as_bytes());
    signal(leader, &tree, Signal::SIGKILL);
    tree.remove(&leader);
    Descendants(tree)
}

#[cfg(target_os = "linux")]
pub(crate) fn reap(mut descendants: Descendants, session: &str) {
    use nix::{errno::Errno, sys::wait::{WaitPidFlag, WaitStatus, waitpid}};
    use nix::unistd::getpid;

    let marker = format!("{SESSION_ENV}={session}");
    // waitpid(-1) would steal child statuses from other PTYs and subprocess owners.
    let ourselves = getpid();
    let deadline = std::time::Instant::now() + Duration::from_secs(1);
    loop {
        let mut tree = owned(None, &descendants.0, marker.as_bytes());
        if tree.is_empty() {
            break;
        }
        let owners = child_owners();
        tree.retain(|pid, process| {
            if owners.contains_key(&(pid.as_raw() as u32)) {
                return false;
            }
            if !process.exited {
                let _ = kill(*pid, Signal::SIGKILL);
            }
            if process.parent == ourselves {
                matches!(waitpid(*pid, Some(WaitPidFlag::WNOHANG)),
                    Ok(WaitStatus::StillAlive) | Err(Errno::EINTR))
            } else {
                true
            }
        });
        drop(owners);
        if tree.is_empty() || std::time::Instant::now() >= deadline {
            break;
        }
        descendants.0 = tree;
        std::thread::sleep(Duration::from_millis(5));
    }
    reap_adopted_zombies();
}

#[cfg(target_os = "linux")]
fn reap_adopted_zombies() {
    use nix::{errno::Errno, sys::wait::{WaitPidFlag, waitpid}, unistd::getpid};

    let ourselves = getpid();
    let owners = child_owners();
    // Exited orphans have no readable session marker, so ownership is exclusion-based here.
    for process in processes().filter(|process| process.zombie && process.parent == ourselves) {
        if !owners.contains_key(&(process.pid.as_raw() as u32)) {
            while waitpid(process.pid, Some(WaitPidFlag::WNOHANG)) == Err(Errno::EINTR) {}
        }
    }
}

#[cfg(all(target_os = "linux", not(target_env = "uclibc")))]
pub(crate) fn leader_running(pid: Pid) -> bool {
    use nix::sys::wait::{Id, WaitPidFlag, WaitStatus, waitid};
    matches!(waitid(Id::Pid(pid), WaitPidFlag::WEXITED | WaitPidFlag::WNOHANG | WaitPidFlag::WNOWAIT),
        Ok(WaitStatus::StillAlive) | Err(nix::errno::Errno::EINTR))
}

#[cfg(all(target_os = "linux", target_env = "uclibc"))]
pub(crate) fn leader_running(pid: Pid) -> bool {
    read_process(pid).is_some_and(|process| !process.exited)
}

#[cfg(target_os = "macos")]
pub(crate) fn leader_running(pid: Pid) -> bool {
    crate::darwin_process::bsd_info(pid.as_raw() as u32)
        .is_some_and(|info| info.pbi_status != nix::libc::SZOMB)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(crate) fn leader_running(pid: Pid) -> bool {
    processes().any(|process| process.pid == pid && !process.exited)
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) fn process_exists(pid: Pid) -> bool {
    read_process(pid).is_some()
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) fn is_direct_child(pid: Pid) -> bool {
    read_process(pid).is_some_and(|process| process.parent == nix::unistd::getpid())
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) fn is_child_zombie(pid: Pid) -> bool {
    read_process(pid).is_some_and(|process| process.zombie && process.parent == nix::unistd::getpid())
}

use nix::libc;
use std::mem::{MaybeUninit, size_of};

pub(crate) fn bsd_info(pid: u32) -> Option<libc::proc_bsdinfo> {
    let mut info = MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let size = size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: the buffer is correctly aligned, writable, and sized for PROC_PIDTBSDINFO.
    let read = unsafe {
        libc::proc_pidinfo(pid.try_into().ok()?, libc::PROC_PIDTBSDINFO, 0, info.as_mut_ptr().cast(), size)
    };
    if read != size {
        return None;
    }
    // SAFETY: a full PROC_PIDTBSDINFO result initialized the complete struct.
    Some(unsafe { info.assume_init() })
}

pub(crate) fn start_time_micros(info: &libc::proc_bsdinfo) -> u64 {
    info.pbi_start_tvsec.saturating_mul(1_000_000).saturating_add(info.pbi_start_tvusec)
}

#[test]
fn current_process_identity_matches_the_kernel_process_group() {
    let pid = std::process::id();
    let info = bsd_info(pid).unwrap();
    assert_eq!(info.pbi_pid, pid);
    assert_eq!(info.pbi_pgid, nix::unistd::getpgrp().as_raw() as u32);
    assert!(info.pbi_start_tvsec > 0);
    assert!(info.pbi_start_tvusec < 1_000_000);
    assert_eq!(start_time_micros(&info) % 1_000_000, info.pbi_start_tvusec);
}

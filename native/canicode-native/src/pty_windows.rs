use crate::pty::SpawnPty;
use anyhow::{Result, bail, ensure};
use portable_pty::PtySize;
use std::{
    collections::BTreeMap,
    ffi::{OsStr, OsString},
    fs::File,
    io::{self, Read, Write},
    mem::size_of,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{Console::*, JobObjects::*, Pipes::CreatePipe, Threading::*},
};

fn dimensions(size: PtySize) -> COORD {
    COORD {
        X: size.cols as i16,
        Y: size.rows as i16,
    }
}

pub(crate) struct Console(HPCON);

impl Console {
    pub(crate) fn resize(&self, size: PtySize) -> Result<()> {
        // SAFETY: this object owns a live pseudoconsole.
        let result = unsafe { ResizePseudoConsole(self.0, dimensions(size)) };
        ensure!(result >= 0, "resizing ConPTY: HRESULT {result:#x}");
        Ok(())
    }
}

impl Drop for Console {
    fn drop(&mut self) {
        // SAFETY: this is the unique owner of the pseudoconsole.
        unsafe { ClosePseudoConsole(self.0) }
    }
}

pub(crate) struct PtyJob(OwnedHandle);

impl PtyJob {
    fn new() -> Result<Self> {
        // SAFETY: null attributes and name create an unnamed, non-inheritable job handle.
        let handle = unsafe { CreateJobObjectW(null(), null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error().into());
        }
        // SAFETY: the successful call transferred ownership.
        let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: handle and initialized info are valid for this information class.
        if unsafe {
            SetInformationJobObject(
                handle.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error().into());
        }
        Ok(Self(handle))
    }

    pub(crate) fn terminate(&self) -> Result<()> {
        // SAFETY: the job handle is owned for the duration of this call.
        if unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) } == 0 {
            return Err(io::Error::last_os_error().into());
        }
        Ok(())
    }
}

pub(crate) struct WinChild {
    process: OwnedHandle,
    pid: u32,
}

impl WinChild {
    pub(crate) fn pid(&self) -> u32 {
        self.pid
    }

    pub(crate) fn kill(&self) -> io::Result<()> {
        // SAFETY: process is an owned process handle.
        if unsafe { TerminateProcess(self.process.as_raw_handle(), 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn wait_for_exit(&self, timeout: u32) -> io::Result<Option<u32>> {
        let process = self.process.as_raw_handle();
        // SAFETY: process is an owned, waitable process handle.
        match unsafe { WaitForSingleObject(process, timeout) } {
            WAIT_TIMEOUT => Ok(None),
            WAIT_OBJECT_0 => {
                let mut code = 0;
                // SAFETY: process is live as a handle and code is writable.
                if unsafe { GetExitCodeProcess(process, &mut code) } == 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(Some(code))
            }
            _ => Err(io::Error::last_os_error()),
        }
    }

    pub(crate) fn try_wait(&self) -> io::Result<Option<u32>> {
        self.wait_for_exit(0)
    }

    pub(crate) fn wait(&self) -> io::Result<u32> {
        self.wait_for_exit(INFINITE)?
            .ok_or(io::ErrorKind::TimedOut.into())
    }
}

struct Attributes {
    ptr: LPPROC_THREAD_ATTRIBUTE_LIST,
    _storage: Vec<usize>,
}

impl Attributes {
    fn new(console: &Console) -> Result<Self> {
        let mut bytes = 0;
        // SAFETY: null list asks Windows for the buffer size through bytes.
        unsafe { InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut bytes) };
        ensure!(bytes != 0, "querying ConPTY attribute list size");
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let ptr = storage.as_mut_ptr().cast();
        // SAFETY: ptr is aligned and points to at least bytes writable bytes.
        if unsafe { InitializeProcThreadAttributeList(ptr, 1, 0, &mut bytes) } == 0 {
            return Err(io::Error::last_os_error().into());
        }
        let attributes = Self {
            ptr,
            _storage: storage,
        };
        // SAFETY: the list is initialized and this attribute takes the live HPCON by value.
        if unsafe {
            UpdateProcThreadAttribute(
                ptr,
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                console.0 as *const _,
                size_of::<HPCON>(),
                null_mut(),
                null(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error().into());
        }
        Ok(attributes)
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        // SAFETY: ptr points into the owned storage and was initialized once.
        unsafe { DeleteProcThreadAttributeList(self.ptr) };
    }
}

fn pipe() -> io::Result<(File, File)> {
    let (mut read, mut write): (HANDLE, HANDLE) = (null_mut(), null_mut());
    // SAFETY: both out pointers are valid; null attributes make the handles non-inheritable.
    if unsafe { CreatePipe(&mut read, &mut write, null(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: CreatePipe transferred ownership of two distinct handles.
    Ok(unsafe { (File::from_raw_handle(read), File::from_raw_handle(write)) })
}

fn wide(value: &OsStr) -> Result<Vec<u16>> {
    let mut chars: Vec<_> = value.encode_wide().collect();
    ensure!(
        !chars.contains(&0),
        "embedded NUL in PTY command or environment"
    );
    chars.push(0);
    Ok(chars)
}

fn quote_arg(line: &mut Vec<u16>, value: &OsStr) -> Result<()> {
    const QUOTE: u16 = b'"' as u16;
    const SLASH: u16 = b'\\' as u16;
    let mut quote = value.is_empty();
    for unit in value.encode_wide() {
        ensure!(unit != 0, "embedded NUL in PTY command line");
        quote |= matches!(unit, 9 | 32 | QUOTE);
    }
    if !quote {
        line.extend(value.encode_wide());
        return Ok(());
    }
    line.push(QUOTE);
    let mut slashes = 0;
    for unit in value.encode_wide() {
        if unit == SLASH {
            slashes += 1;
            continue;
        }
        line.extend(std::iter::repeat_n(
            SLASH,
            if unit == QUOTE {
                2 * slashes + 1
            } else {
                slashes
            },
        ));
        slashes = 0;
        line.push(unit);
    }
    line.extend(std::iter::repeat_n(SLASH, 2 * slashes));
    line.push(QUOTE);
    Ok(())
}

fn spawn(console: &Console, job: &PtyJob, spec: SpawnPty) -> Result<WinChild> {
    let mut env = BTreeMap::<_, (OsString, OsString)>::new();
    if !spec.replace_env {
        for (name, value) in std::env::vars_os() {
            env.insert(name.to_string_lossy().to_uppercase(), (name, value));
        }
    }
    for (name, value) in spec.env {
        ensure!(
            !name.is_empty() && !name.contains('='),
            "invalid PTY environment key"
        );
        env.insert(name.to_uppercase(), (name.into(), value.into()));
    }
    ensure!(!spec.command.is_empty(), "empty PTY command");
    let command = Path::new(&spec.command);
    let executable = if command.extension().is_none() {
        command.with_extension("exe")
    } else {
        command.to_path_buf()
    };
    let application = if command.components().count() == 1 {
        env.get("PATH")
            .into_iter()
            .flat_map(|(_, path)| std::env::split_paths(path))
            .map(|dir| dir.join(&executable))
            .find(|path| path.is_file())
            .unwrap_or(executable)
    } else {
        executable
    };
    let application = wide(application.as_os_str())?;
    let mut line = Vec::new();
    quote_arg(&mut line, command.as_os_str())?;
    for arg in &spec.args {
        line.push(b' ' as u16);
        quote_arg(&mut line, OsStr::new(arg))?;
    }
    line.push(0);
    let cwd = spec
        .cwd
        .as_deref()
        .map(Path::as_os_str)
        .or_else(|| {
            env.get("USERPROFILE")
                .map(|(_, value)| value.as_os_str())
                .filter(|path| Path::new(path).is_dir())
        })
        .map(wide)
        .transpose()?;
    let mut block = Vec::new();
    for (key, value) in env.into_values() {
        let key = wide(&key)?;
        block.extend_from_slice(&key[..key.len() - 1]);
        block.push(b'=' as u16);
        block.extend(wide(&value)?);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);

    let attributes = Attributes::new(console)?;
    let mut startup = STARTUPINFOEXW {
        lpAttributeList: attributes.ptr,
        ..Default::default()
    };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    let mut process = PROCESS_INFORMATION::default();
    // SAFETY: strings and environment block are terminated; startup, attributes and process storage live through the call.
    if unsafe {
        CreateProcessW(
            application.as_ptr(),
            line.as_mut_ptr(),
            null(),
            null(),
            0,
            CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
            block.as_ptr().cast(),
            cwd.as_ref().map_or(null(), |cwd| cwd.as_ptr()),
            &startup.StartupInfo,
            &mut process,
        )
    } == 0
    {
        return Err(io::Error::last_os_error().into());
    }
    // SAFETY: successful CreateProcessW transferred both handles to us.
    let (handle, thread) = unsafe {
        (
            OwnedHandle::from_raw_handle(process.hProcess),
            OwnedHandle::from_raw_handle(process.hThread),
        )
    };
    let child = WinChild {
        process: handle,
        pid: process.dwProcessId,
    };
    // SAFETY: both handles are valid; the initial thread is still suspended.
    if unsafe { AssignProcessToJobObject(job.0.as_raw_handle(), child.process.as_raw_handle()) }
        == 0
    {
        let error = io::Error::last_os_error();
        child.kill()?;
        child.wait()?;
        return Err(error.into());
    }
    // SAFETY: thread is the live, suspended primary thread of the job-contained process.
    if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
        let error = io::Error::last_os_error();
        job.terminate()?;
        child.wait()?;
        return Err(error.into());
    }
    Ok(child)
}

pub(crate) struct Opened {
    pub(crate) console: Console,
    pub(crate) child: WinChild,
    pub(crate) job: PtyJob,
    pub(crate) reader: Box<dyn Read + Send>,
    pub(crate) writer: Box<dyn Write + Send>,
}

pub(crate) fn open(size: PtySize, spec: SpawnPty) -> Result<Opened> {
    let job = PtyJob::new()?;
    let (input, writer) = pipe()?;
    let (reader, output) = pipe()?;
    let mut console = 0;
    // SAFETY: the input/output handles and out pointer are valid during creation.
    let result = unsafe {
        CreatePseudoConsole(
            dimensions(size),
            input.as_raw_handle(),
            output.as_raw_handle(),
            0,
            &mut console,
        )
    };
    if result < 0 {
        bail!("creating ConPTY: HRESULT {result:#x}");
    }
    let console = Console(console);
    drop(input);
    drop(output);
    match spawn(&console, &job, spec) {
        Ok(child) => Ok(Opened {
            console,
            child,
            job,
            reader: Box::new(reader),
            writer: Box::new(writer),
        }),
        Err(err) => {
            // Older ConPTY versions can block on close while the output pipe is still open.
            drop(reader);
            Err(err)
        }
    }
}

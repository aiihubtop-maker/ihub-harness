//! 唯一进程管理器：`execute_command`、`execute_powershell`、`execute_cmd` 三个入口
//! 共用启动、编码解码、Job Object 进程树、限时等待、输出游标、任务归属与停止逻辑。
//! 解释器与输出查询开关由设置层通过 `configure_shells` / `configure_output_query` 注入。

use super::files;
use super::paths;
use super::registry::{Context, PathRule, Risk, Tool};
use super::*;
use serde_json::Value;
use std::io::ErrorKind;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar};
use std::thread;
use std::time::{Duration, Instant};

const ALL_MODES: &[&str] = &["write_approval", "auto_review", "full_access"];
const FULL_ONLY: &[&str] = &["full_access"];

const MAX_COMMAND_BYTES: usize = 4096;
const MIN_TIMEOUT_MS: u64 = 1;
const MAX_TIMEOUT_MS: u64 = 120_000;
const GENERAL_TIMEOUT_MS: u64 = 120_000;
const SHELL_TIMEOUT_MS: u64 = 30_000;
const MAX_RUNNING_JOBS: usize = 4;
const MAX_JOBS: usize = 32;
const FOREGROUND_WAIT_MS: u64 = 2_000;
const OUTPUT_RETENTION_BYTES: usize = 64 * 1024;
const OUTPUT_PAGE_MAX: usize = 16_000;
const OUTPUT_PAGE_DEFAULT: usize = 16_000;
const MAX_WAIT_MS: u64 = 2_000;
const STOP_CONFIRM_MS: u64 = 5_000;
const DRAIN_FINALIZE_MS: u64 = 2_000;

// ---------- 能力开关（解释器与输出查询） ----------

/// 由设置层根据工具/解释器开关注入；缺省通用入口同时可用 PowerShell 与 CMD，输出查询开启。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Capabilities {
    pub output_query: bool,
    pub powershell: bool,
    pub cmd: bool,
}

impl Capabilities {
    fn all_enabled() -> Self {
        Self {
            output_query: true,
            powershell: true,
            cmd: true,
        }
    }
}

static CAPABILITIES: LazyLock<Mutex<Capabilities>> =
    LazyLock::new(|| Mutex::new(Capabilities::all_enabled()));

fn current_capabilities() -> Capabilities {
    CAPABILITIES
        .lock()
        .map(|caps| *caps)
        .unwrap_or_else(|_| Capabilities::all_enabled())
}

/// 集成接入点：设置层在解释器开关变化时同步调用，关闭某个解释器后通用入口不能再选择它。
pub fn configure_shells(powershell: bool, cmd: bool) {
    if let Ok(mut caps) = CAPABILITIES.lock() {
        caps.powershell = powershell;
        caps.cmd = cmd;
    }
}

/// 集成接入点：设置层在 `get_command_output` 开关变化时调用；关闭后拒绝启动外部命令。
pub fn configure_output_query(enabled: bool) {
    if let Ok(mut caps) = CAPABILITIES.lock() {
        caps.output_query = enabled;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Shell {
    PowerShell,
    Cmd,
}

impl Shell {
    fn parse(value: &str) -> Result<Self> {
        match value {
            "powershell" => Ok(Self::PowerShell),
            "cmd" => Ok(Self::Cmd),
            _ => Err(format!("未知的解释器：{value}")),
        }
    }

    fn display(self) -> &'static str {
        match self {
            Self::PowerShell => "PowerShell",
            Self::Cmd => "CMD",
        }
    }
}

// ---------- 输出缓冲与增量解码 ----------

struct OutputBuffer {
    text: String,
    start_offset: u64,
    total_len: u64,
}

impl OutputBuffer {
    fn new() -> Self {
        Self {
            text: String::new(),
            start_offset: 0,
            total_len: 0,
        }
    }

    /// 只保留最近 `limit` 字节已解码输出，裁剪位置对齐 UTF-8 字符边界。
    fn push(&mut self, chunk: &str, limit: usize) {
        if chunk.is_empty() {
            return;
        }
        self.total_len = self.total_len.saturating_add(chunk.len() as u64);
        self.text.push_str(chunk);
        if self.text.len() > limit {
            let mut cut = self.text.len() - limit;
            while cut < self.text.len() && !self.text.is_char_boundary(cut) {
                cut += 1;
            }
            self.text.drain(..cut);
        }
        self.start_offset = self.total_len - self.text.len() as u64;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DecoderKind {
    Utf8,
    CodePage(u32),
}

struct DecodedChunk {
    text: String,
    lossy: bool,
    undecodable: u64,
}

impl DecodedChunk {
    fn empty() -> Self {
        Self {
            text: String::new(),
            lossy: false,
            undecodable: 0,
        }
    }
}

struct Decoder {
    kind: DecoderKind,
    pending: Vec<u8>,
}

impl Decoder {
    fn new(kind: DecoderKind) -> Self {
        let kind = match kind {
            DecoderKind::CodePage(65001) => DecoderKind::Utf8,
            other => other,
        };
        Self {
            kind,
            pending: Vec::new(),
        }
    }

    fn push(&mut self, bytes: &[u8]) -> DecodedChunk {
        match self.kind {
            DecoderKind::Utf8 => self.push_utf8(bytes),
            DecoderKind::CodePage(codepage) => self.push_codepage(codepage, bytes),
        }
    }

    /// UTF-8 优先；遇到无法解码的字节显式替换并标记 lossy。
    fn push_utf8(&mut self, bytes: &[u8]) -> DecodedChunk {
        let mut data = std::mem::take(&mut self.pending);
        data.extend_from_slice(bytes);
        let mut out = String::new();
        let mut lossy = false;
        let mut undecodable = 0u64;
        let mut idx = 0;
        while idx < data.len() {
            match std::str::from_utf8(&data[idx..]) {
                Ok(text) => {
                    out.push_str(text);
                    idx = data.len();
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    if valid > 0 {
                        if let Ok(text) = std::str::from_utf8(&data[idx..idx + valid]) {
                            out.push_str(text);
                        }
                        idx += valid;
                    }
                    match error.error_len() {
                        Some(len) => {
                            out.push('\u{FFFD}');
                            lossy = true;
                            undecodable += len as u64;
                            idx += len;
                        }
                        None => {
                            // 末尾是不完整的 UTF-8 序列，留到下一块拼接。
                            self.pending.extend_from_slice(&data[idx..]);
                            idx = data.len();
                        }
                    }
                }
            }
        }
        DecodedChunk {
            text: out,
            lossy,
            undecodable,
        }
    }

    /// 按控制台/系统代码页解码，跨块保留未成对的 DBCS 前导字节。
    fn push_codepage(&mut self, codepage: u32, bytes: &[u8]) -> DecodedChunk {
        let mut data = std::mem::take(&mut self.pending);
        data.extend_from_slice(bytes);
        let mut index = 0;
        let mut hold_from = data.len();
        while index < data.len() {
            if is_dbcs_lead(codepage, data[index]) {
                if index + 1 >= data.len() {
                    hold_from = index;
                    break;
                }
                index += 2;
            } else {
                index += 1;
            }
        }
        self.pending = data[hold_from..].to_vec();
        let complete = &data[..hold_from];
        if complete.is_empty() {
            return DecodedChunk::empty();
        }
        match multi_byte_to_wide(codepage, complete) {
            Some(text) => DecodedChunk {
                text,
                lossy: false,
                undecodable: 0,
            },
            None => DecodedChunk {
                text: String::from_utf8_lossy(complete).into_owned(),
                lossy: true,
                undecodable: complete.len() as u64,
            },
        }
    }

    fn finish(&mut self) -> DecodedChunk {
        if self.pending.is_empty() {
            return DecodedChunk::empty();
        }
        let pending = std::mem::take(&mut self.pending);
        match self.kind {
            DecoderKind::Utf8 => DecodedChunk {
                text: String::from_utf8_lossy(&pending).into_owned(),
                lossy: true,
                undecodable: pending.len() as u64,
            },
            DecoderKind::CodePage(codepage) => match multi_byte_to_wide(codepage, &pending) {
                Some(text) => DecodedChunk {
                    text,
                    lossy: false,
                    undecodable: 0,
                },
                None => DecodedChunk {
                    text: String::from_utf8_lossy(&pending).into_owned(),
                    lossy: true,
                    undecodable: pending.len() as u64,
                },
            },
        }
    }
}

#[cfg(windows)]
#[allow(non_snake_case)]
#[link(name = "kernel32")]
extern "system" {
    fn MultiByteToWideChar(
        CodePage: u32,
        dwFlags: u32,
        lpMultiByteStr: *const u8,
        cbMultiByte: i32,
        lpWideCharStr: *mut u16,
        cchWideChar: i32,
    ) -> i32;
    fn GetOEMCP() -> u32;
    fn IsDBCSLeadByteEx(CodePage: u32, TestChar: u8) -> i32;
}

#[cfg(windows)]
fn cmd_codepage() -> u32 {
    let cp = unsafe { GetOEMCP() };
    if cp == 0 {
        65001
    } else {
        cp
    }
}

#[cfg(windows)]
fn is_dbcs_lead(codepage: u32, byte: u8) -> bool {
    unsafe { IsDBCSLeadByteEx(codepage, byte) != 0 }
}

#[cfg(windows)]
fn multi_byte_to_wide(codepage: u32, bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() {
        return Some(String::new());
    }
    let len = i32::try_from(bytes.len()).ok()?;
    let needed = unsafe {
        MultiByteToWideChar(
            codepage,
            0,
            bytes.as_ptr(),
            len,
            std::ptr::null_mut(),
            0,
        )
    };
    if needed <= 0 {
        return None;
    }
    let mut wide = vec![0u16; needed as usize];
    let written = unsafe {
        MultiByteToWideChar(
            codepage,
            0,
            bytes.as_ptr(),
            len,
            wide.as_mut_ptr(),
            needed,
        )
    };
    if written <= 0 {
        return None;
    }
    wide.truncate(written as usize);
    Some(String::from_utf16_lossy(&wide))
}

#[cfg(not(windows))]
fn cmd_codepage() -> u32 {
    65001
}

#[cfg(not(windows))]
fn is_dbcs_lead(_codepage: u32, _byte: u8) -> bool {
    false
}

#[cfg(not(windows))]
fn multi_byte_to_wide(_codepage: u32, bytes: &[u8]) -> Option<String> {
    String::from_utf8(bytes.to_vec()).ok()
}

// ---------- Job / 进程树 ----------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum JobStatus {
    Running,
    Exited,
    Stopped,
    Timeout,
}

impl JobStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Exited => "exited",
            Self::Stopped => "stopped",
            Self::Timeout => "timeout",
        }
    }

    fn terminal(self) -> bool {
        self != Self::Running
    }
}

#[cfg(windows)]
pub(super) struct WinJob(windows::Win32::Foundation::HANDLE);

// 句柄只在 JobInner 互斥锁内使用，跨线程转移安全。
#[cfg(windows)]
unsafe impl Send for WinJob {}

#[cfg(windows)]
impl WinJob {
    pub(super) fn create() -> Result<Self> {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        let handle = unsafe { CreateJobObjectW(None, PCWSTR::null()) }
            .map_err(|e| format!("无法创建任务对象：{e}"))?;
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let size = std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
        if let Err(e) = unsafe {
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const std::ffi::c_void,
                size,
            )
        } {
            let _ = unsafe { CloseHandle(handle) };
            return Err(format!("无法配置任务对象：{e}"));
        }
        Ok(Self(handle))
    }

    pub(super) fn assign(&self, child: &Child) -> Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::JobObjects::AssignProcessToJobObject;
        let process = HANDLE(child.as_raw_handle());
        unsafe { AssignProcessToJobObject(self.0, process) }
            .map_err(|e| format!("无法将进程纳入任务对象，拒绝启动：{e}"))
    }

    pub(super) fn terminate(&self) -> Result<()> {
        use windows::Win32::System::JobObjects::TerminateJobObject;
        unsafe { TerminateJobObject(self.0, 1) }.map_err(|e| format!("无法终止进程树：{e}"))
    }
}

#[cfg(windows)]
impl Drop for WinJob {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

struct Process {
    child: Child,
    #[cfg(windows)]
    job: Option<WinJob>,
}

impl Process {
    fn terminate(&mut self) -> Result<()> {
        #[cfg(windows)]
        {
            if let Some(job) = &self.job {
                return job.terminate();
            }
        }
        self.child
            .kill()
            .map_err(|e| format!("无法终止进程：{e}"))
    }

    /// 主进程结束后清理进程树中残留后代，并释放 Job 句柄（KILL_ON_JOB_CLOSE 兜底）。
    fn cleanup_tree(&mut self) {
        #[cfg(windows)]
        {
            if let Some(job) = self.job.take() {
                let _ = job.terminate();
            }
        }
        #[cfg(not(windows))]
        {
            let _ = self.child.kill();
        }
    }
}

struct JobInner {
    status: JobStatus,
    exit_code: Option<i32>,
    output: OutputBuffer,
    process: Option<Process>,
    drains_pending: usize,
    stop_requested: bool,
    timed_out: bool,
    encoding: String,
    lossy: bool,
    undecodable_bytes: u64,
}

struct Job {
    id: String,
    root: PathBuf,
    full: bool,
    started: Instant,
    timeout: Duration,
    inner: Mutex<JobInner>,
    cv: Condvar,
}

impl Job {
    fn append(&self, decoded: DecodedChunk) {
        if decoded.text.is_empty() && !decoded.lossy {
            return;
        }
        if let Ok(mut state) = self.inner.lock() {
            if !decoded.text.is_empty() {
                state.output.push(&decoded.text, OUTPUT_RETENTION_BYTES);
            }
            if decoded.lossy {
                state.lossy = true;
            }
            state.undecodable_bytes = state.undecodable_bytes.saturating_add(decoded.undecodable);
            self.cv.notify_all();
        }
    }

    fn drain_finished(&self) {
        if let Ok(mut state) = self.inner.lock() {
            state.drains_pending = state.drains_pending.saturating_sub(1);
            self.cv.notify_all();
        }
    }

    fn is_terminal(&self) -> bool {
        self.inner
            .lock()
            .map(|state| state.status.terminal())
            .unwrap_or(true)
    }
}

static JOBS: LazyLock<Mutex<Vec<Arc<Job>>>> = LazyLock::new(|| Mutex::new(Vec::new()));

// ---------- 参数校验与公共辅助 ----------

fn validate_command(command: &str) -> Result<()> {
    if command.trim().is_empty() || command.contains('\0') {
        return Err("命令不能为空白且不能包含 NUL 字符".into());
    }
    if command.len() > MAX_COMMAND_BYTES {
        return Err(format!("命令超过 {MAX_COMMAND_BYTES} 字节上限"));
    }
    Ok(())
}

fn canonical_root(root: &Path) -> Result<PathBuf> {
    root.canonicalize()
        .map_err(|e| format!("工作目录不可用：{e}"))
}

fn resolve_cwd(root: &Path, raw: Option<&str>, full: bool) -> Result<PathBuf> {
    let cwd = match raw {
        Some(value) => {
            if value.is_empty() {
                return Err("参数 cwd 不能为空".into());
            }
            let resolved = paths::resolve(root, value, full, false)?;
            paths::check_target(root, &resolved, full)?;
            resolved
        }
        None => {
            let resolved = canonical_root(root)?;
            paths::check_target(root, &resolved, full)?;
            resolved
        }
    };
    if !cwd.is_dir() {
        return Err("工作目录不存在或不是目录".into());
    }
    Ok(cwd)
}

fn check_shell_enabled(shell: Shell, caps: Capabilities, explicit: bool) -> Result<()> {
    let enabled = match shell {
        Shell::PowerShell => caps.powershell,
        Shell::Cmd => caps.cmd,
    };
    if enabled {
        return Ok(());
    }
    if !caps.powershell && !caps.cmd {
        return Err("未启用任何解释器，完全访问下不提供通用 Shell 能力；请先在设置中开启 PowerShell 或 CMD".into());
    }
    match (shell, explicit) {
        (Shell::PowerShell, false) => Err(
            "默认解释器 PowerShell 未启用，请显式指定已启用的解释器或在设置中开启 PowerShell".into(),
        ),
        (Shell::PowerShell, true) => Err("PowerShell 解释器未启用，请在设置中开启".into()),
        (Shell::Cmd, _) => Err("CMD 解释器未启用，请在设置中开启".into()),
    }
}

fn parse_cursor(args: &Value) -> Result<Option<u64>> {
    let map = args.as_object().ok_or("参数必须是对象")?;
    match map.get("cursor") {
        None => Ok(None),
        Some(Value::String(text)) => {
            if text.is_empty() || text.len() > 20 || !text.bytes().all(|b| b.is_ascii_digit()) {
                return Err("参数 cursor 必须为非负整数偏移字符串".into());
            }
            text.parse::<u64>()
                .map(Some)
                .map_err(|_| "参数 cursor 超出范围".to_owned())
        }
        Some(Value::Number(number)) => number
            .as_u64()
            .map(Some)
            .ok_or_else(|| "参数 cursor 必须为非负整数偏移".to_owned()),
        Some(_) => Err("参数 cursor 必须为字节偏移字符串或非负整数".into()),
    }
}

fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    let mut chunks = data.chunks_exact(3);
    for chunk in &mut chunks {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | chunk[2] as u32;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
    }
    let rest = chunks.remainder();
    match rest.len() {
        0 => {}
        1 => {
            let n = (rest[0] as u32) << 16;
            out.push(TABLE[((n >> 18) & 63) as usize] as char);
            out.push(TABLE[((n >> 12) & 63) as usize] as char);
            out.push_str("==");
        }
        2 => {
            let n = ((rest[0] as u32) << 16) | ((rest[1] as u32) << 8);
            out.push(TABLE[((n >> 18) & 63) as usize] as char);
            out.push(TABLE[((n >> 12) & 63) as usize] as char);
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

/// 以 UTF-16LE + Base64 传递脚本，原样保留 PowerShell 的引号、管道与多行语义。
fn encode_powershell(command: &str) -> String {
    let script = format!(
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; {command}"
    );
    let bytes: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    base64_encode(&bytes)
}

// ---------- 操作系统进程启动 ----------

#[cfg(windows)]
pub(super) fn resume_process(process_id: u32) -> Result<()> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
    };
    use windows::Win32::System::Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};

    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) }
        .map_err(|e| format!("无法枚举进程线程：{e}"))?;
    let mut entry = THREADENTRY32 {
        dwSize: std::mem::size_of::<THREADENTRY32>() as u32,
        ..Default::default()
    };
    let mut resumed = 0u32;
    let mut has_entry = unsafe { Thread32First(snapshot, &mut entry) }.is_ok();
    while has_entry {
        if entry.th32OwnerProcessID == process_id {
            if let Ok(thread) =
                unsafe { OpenThread(THREAD_SUSPEND_RESUME, false, entry.th32ThreadID) }
            {
                let previous = unsafe { ResumeThread(thread) };
                let _ = unsafe { CloseHandle(thread) };
                if previous != u32::MAX {
                    resumed += 1;
                }
            }
        }
        has_entry = unsafe { Thread32Next(snapshot, &mut entry) }.is_ok();
    }
    let _ = unsafe { CloseHandle(snapshot) };
    if resumed == 0 {
        return Err("无法恢复进程执行：未找到可恢复的主线程".into());
    }
    Ok(())
}

#[cfg(windows)]
fn spawn_process(shell: Shell, command: &str, cwd: &Path) -> Result<Process> {
    use std::os::windows::process::CommandExt;
    const CREATE_FLAGS: u32 = 0x0800_0000 | 0x0000_0004; // CREATE_NO_WINDOW | CREATE_SUSPENDED

    let system_root = env::var_os("SystemRoot")
        .map(PathBuf::from)
        .ok_or("缺少 SystemRoot，无法定位系统解释器")?;
    let system32 = system_root.join("System32");
    let mut builder = match shell {
        Shell::PowerShell => {
            let exe = system32
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe");
            let mut builder = Command::new(exe);
            builder.args([
                "-NoProfile",
                "-NonInteractive",
                "-EncodedCommand",
                &encode_powershell(command),
            ]);
            builder
        }
        Shell::Cmd => {
            let mut builder = Command::new(system32.join("cmd.exe"));
            builder.raw_arg(format!("/d /s /c \"{command}\""));
            builder
        }
    };
    builder
        .creation_flags(CREATE_FLAGS)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // 先创建 Job 并以挂起方式启动，确保纳管成功后才允许进程执行。
    let job = WinJob::create()?;
    let mut child = builder.spawn().map_err(|e| format!("命令启动失败：{e}"))?;
    if let Err(e) = job.assign(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(e);
    }
    if let Err(e) = resume_process(child.id()) {
        let _ = job.terminate();
        let _ = child.kill();
        let _ = child.wait();
        return Err(e);
    }
    Ok(Process {
        child,
        job: Some(job),
    })
}

#[cfg(not(windows))]
fn spawn_process(_shell: Shell, command: &str, cwd: &Path) -> Result<Process> {
    let mut builder = Command::new("/bin/sh");
    builder
        .arg("-c")
        .arg(command)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = builder
        .spawn()
        .map_err(|e| format!("命令启动失败：{e}"))?;
    Ok(Process { child })
}

fn spawn_drain(job: Arc<Job>, mut pipe: impl Read + Send + 'static, kind: DecoderKind) {
    thread::spawn(move || {
        let mut decoder = Decoder::new(kind);
        let mut buf = [0u8; 4096];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let decoded = decoder.push(&buf[..n]);
                    job.append(decoded);
                }
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let tail = decoder.finish();
        job.append(tail);
        job.drain_finished();
    });
}

fn finalize_job(job: &Arc<Job>, status: JobStatus) {
    let process = match job.inner.lock() {
        Ok(mut state) => state.process.take(),
        Err(_) => return,
    };
    if let Some(mut process) = process {
        process.cleanup_tree();
        let _ = process.child.wait();
    }
    // 进程退出后先读完剩余输出再进入终态。
    let deadline = Instant::now() + Duration::from_millis(DRAIN_FINALIZE_MS);
    let mut state = match job.inner.lock() {
        Ok(state) => state,
        Err(_) => return,
    };
    while state.drains_pending > 0 {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        match job.cv.wait_timeout(state, deadline - now) {
            Ok((guard, _)) => state = guard,
            Err(_) => return,
        }
    }
    state.status = status;
    job.cv.notify_all();
}

fn spawn_monitor(job: Arc<Job>) {
    thread::spawn(move || {
        let mut last_terminate_attempt: Option<Instant> = None;
        let final_status = loop {
            let mut state = match job.inner.lock() {
                Ok(state) => state,
                Err(_) => return,
            };
            if state.status.terminal() {
                return;
            }
            let exit_code = match state.process.as_mut() {
                Some(process) => match process.child.try_wait() {
                    Ok(Some(status)) => Some(status.code()),
                    Ok(None) => None,
                    Err(_) => None,
                },
                None => None,
            };
            if let Some(code) = exit_code {
                state.exit_code = code;
                let status = if state.stop_requested {
                    JobStatus::Stopped
                } else if state.timed_out {
                    JobStatus::Timeout
                } else {
                    JobStatus::Exited
                };
                break status;
            }
            if state.process.is_some() && job.started.elapsed() >= job.timeout {
                let retry = last_terminate_attempt
                    .map_or(true, |attempt| attempt.elapsed() >= Duration::from_secs(1));
                if !state.timed_out {
                    state.timed_out = true;
                    last_terminate_attempt = Some(Instant::now());
                    if let Some(process) = state.process.as_mut() {
                        let _ = process.terminate();
                    }
                    job.cv.notify_all();
                } else if retry {
                    last_terminate_attempt = Some(Instant::now());
                    if let Some(process) = state.process.as_mut() {
                        let _ = process.terminate();
                    }
                }
            }
            let wait = if state.timed_out && state.process.is_some() {
                Duration::from_millis(250)
            } else {
                Duration::from_millis(25)
            };
            match job.cv.wait_timeout(state, wait) {
                Ok((guard, _)) => drop(guard),
                Err(_) => return,
            }
        };
        finalize_job(&job, final_status);
    });
}

struct Page {
    output: String,
    truncated: bool,
    next_cursor: u64,
    has_more: bool,
    earliest_cursor: u64,
    gap_bytes: u64,
}

fn build_page(buffer: &OutputBuffer, cursor: Option<u64>, limit: usize) -> Result<Page> {
    let earliest = buffer.start_offset;
    let end = buffer.total_len;
    let text = &buffer.text;
    let (start, gap) = match cursor {
        None => {
            let mut start = end.saturating_sub(limit as u64).max(earliest);
            let mut offset = (start - earliest) as usize;
            while offset < text.len() && !text.is_char_boundary(offset) {
                offset += 1;
            }
            start = earliest + offset as u64;
            (start, earliest)
        }
        Some(c) => {
            if c > end {
                return Err(format!(
                    "游标超出当前输出范围，当前可读范围为 {earliest}..{end}"
                ));
            }
            if c < earliest {
                (earliest, earliest - c)
            } else {
                let offset = (c - earliest) as usize;
                if !text.is_char_boundary(offset) {
                    return Err("游标未对齐 UTF-8 字符边界".into());
                }
                (c, 0)
            }
        }
    };
    let start_offset = (start - earliest) as usize;
    let mut end_offset = start_offset.saturating_add(limit).min(text.len());
    while end_offset > start_offset && !text.is_char_boundary(end_offset) {
        end_offset -= 1;
    }
    if end_offset == start_offset && start_offset < text.len() {
        let mut next = start_offset + 1;
        while next < text.len() && !text.is_char_boundary(next) {
            next += 1;
        }
        end_offset = next;
    }
    let page_end = earliest + end_offset as u64;
    let output = text[start_offset..end_offset].to_owned();
    let has_more = page_end < end;
    let truncated = match cursor {
        None => start > 0 || has_more,
        Some(_) => gap > 0 || has_more,
    };
    Ok(Page {
        output,
        truncated,
        next_cursor: page_end,
        has_more,
        earliest_cursor: earliest,
        gap_bytes: gap,
    })
}

fn page_snapshot(job: &Arc<Job>, cursor: Option<u64>, limit: usize) -> Result<Value> {
    let state = job.inner.lock().map_err(err)?;
    let page = build_page(&state.output, cursor, limit)?;
    Ok(json!({
        "command_id": job.id,
        "status": state.status.as_str(),
        "exit_code": state.exit_code,
        "output": page.output,
        "truncated": page.truncated,
        "next_cursor": page.next_cursor.to_string(),
        "has_more": page.has_more,
        "earliest_cursor": page.earliest_cursor.to_string(),
        "gap_bytes": page.gap_bytes,
        "output_encoding": state.encoding,
        "output_lossy": state.lossy,
    }))
}

fn snapshot(job: &Arc<Job>) -> Result<Value> {
    page_snapshot(job, None, OUTPUT_PAGE_DEFAULT)
}

fn find_job(root: &Path, full: bool, command_id: &str) -> Result<Arc<Job>> {
    let root = canonical_root(root)?;
    let jobs = JOBS.lock().map_err(err)?;
    jobs.iter()
        .find(|job| job.id == command_id && job.root == root && job.full == full)
        .cloned()
        .ok_or_else(|| "命令已过期、工作目录或授权范围不匹配".into())
}

fn make_room(jobs: &mut Vec<Arc<Job>>) -> Result<()> {
    if jobs.len() < MAX_JOBS {
        return Ok(());
    }
    let index = jobs
        .iter()
        .position(|job| job.is_terminal())
        .ok_or("命令队列已满，请先停止运行中的命令")?;
    jobs.remove(index);
    Ok(())
}

fn wait_terminal(job: &Arc<Job>, duration: Duration) -> Result<()> {
    let deadline = Instant::now() + duration;
    let mut state = job.inner.lock().map_err(err)?;
    while !state.status.terminal() {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let (guard, _) = job.cv.wait_timeout(state, deadline - now).map_err(err)?;
        state = guard;
    }
    Ok(())
}

// ---------- 任务启动与停止 ----------

fn start_builtin(root: &Path, full: bool, text: String) -> Result<Arc<Job>> {
    let root = canonical_root(root)?;
    let mut output = OutputBuffer::new();
    output.push(&text, OUTPUT_RETENTION_BYTES);
    let job = Arc::new(Job {
        id: uuid::Uuid::new_v4().to_string(),
        root,
        full,
        started: Instant::now(),
        timeout: Duration::from_millis(MAX_TIMEOUT_MS),
        inner: Mutex::new(JobInner {
            status: JobStatus::Exited,
            exit_code: Some(0),
            output,
            process: None,
            drains_pending: 0,
            stop_requested: false,
            timed_out: false,
            encoding: "utf-8".into(),
            lossy: false,
            undecodable_bytes: 0,
        }),
        cv: Condvar::new(),
    });
    let mut jobs = JOBS.lock().map_err(err)?;
    make_room(&mut jobs)?;
    jobs.push(job.clone());
    Ok(job)
}

fn launch_external(
    root: &Path,
    full: bool,
    shell: Shell,
    command: &str,
    cwd: &Path,
    timeout_ms: u64,
) -> Result<Arc<Job>> {
    let root = canonical_root(root)?;
    let mut jobs = JOBS.lock().map_err(err)?;
    let running = jobs.iter().filter(|job| !job.is_terminal()).count();
    if running >= MAX_RUNNING_JOBS {
        return Err(format!(
            "最多同时运行 {MAX_RUNNING_JOBS} 条命令，请先停止或等待现有命令结束"
        ));
    }
    make_room(&mut jobs)?;
    let started = Instant::now();
    let mut process = spawn_process(shell, command, cwd)?;
    let stdout = process
        .child
        .stdout
        .take()
        .ok_or_else(|| "无法获取命令标准输出管道".to_owned())?;
    let stderr = process
        .child
        .stderr
        .take()
        .ok_or_else(|| "无法获取命令标准错误管道".to_owned())?;
    let codepage = match shell {
        Shell::PowerShell => 65001,
        Shell::Cmd => cmd_codepage(),
    };
    let (kind, encoding) = if codepage == 65001 {
        (DecoderKind::Utf8, "utf-8".to_owned())
    } else {
        (DecoderKind::CodePage(codepage), format!("cp{codepage}"))
    };
    let job = Arc::new(Job {
        id: uuid::Uuid::new_v4().to_string(),
        root,
        full,
        started,
        timeout: Duration::from_millis(timeout_ms),
        inner: Mutex::new(JobInner {
            status: JobStatus::Running,
            exit_code: None,
            output: OutputBuffer::new(),
            process: Some(process),
            drains_pending: 2,
            stop_requested: false,
            timed_out: false,
            encoding,
            lossy: false,
            undecodable_bytes: 0,
        }),
        cv: Condvar::new(),
    });
    jobs.push(job.clone());
    spawn_drain(job.clone(), stdout, kind);
    spawn_drain(job.clone(), stderr, kind);
    spawn_monitor(job.clone());
    Ok(job)
}

fn start_external(
    root: &Path,
    full: bool,
    shell: Shell,
    command: &str,
    cwd: &Path,
    timeout_ms: u64,
    background: bool,
    caps: Capabilities,
) -> Result<Value> {
    if !caps.output_query {
        return Err(
            "输出查询能力已关闭，拒绝启动可能遗留不可查询句柄的外部命令；请先开启 get_command_output"
                .into(),
        );
    }
    validate_command(command)?;
    let job = launch_external(root, full, shell, command, cwd, timeout_ms)?;
    if !background {
        wait_terminal(&job, Duration::from_millis(FOREGROUND_WAIT_MS))?;
    }
    snapshot(&job)
}

fn stop_job(job: &Arc<Job>) -> Result<Value> {
    let deadline = Instant::now() + Duration::from_millis(STOP_CONFIRM_MS);
    let mut state = job.inner.lock().map_err(err)?;
    if state.status.terminal() {
        drop(state);
        return snapshot(job);
    }
    // 先识别自然退出：已退出时不改写为 stopped。
    let already_exited = match state.process.as_mut() {
        Some(process) => match process.child.try_wait() {
            Ok(Some(_)) => true,
            Ok(None) => false,
            Err(error) => return Err(format!("无法确认进程状态：{error}")),
        },
        None => true,
    };
    if !already_exited {
        if state.process.is_some() {
            state.stop_requested = true;
            let terminated = match state.process.as_mut() {
                Some(process) => process.terminate(),
                None => Ok(()),
            };
            if let Err(error) = terminated {
                state.stop_requested = false;
                job.cv.notify_all();
                return Err(error);
            }
            job.cv.notify_all();
        }
    }
    loop {
        if state.status.terminal() {
            break;
        }
        let now = Instant::now();
        if now >= deadline {
            return Err("无法确认进程已停止，状态未知".into());
        }
        let (guard, _) = job.cv.wait_timeout(state, deadline - now).map_err(err)?;
        state = guard;
    }
    drop(state);
    snapshot(job)
}

pub fn cleanup() {
    let jobs: Vec<Arc<Job>> = match JOBS.lock() {
        Ok(jobs) => jobs.clone(),
        Err(_) => return,
    };
    for job in jobs {
        let running = job
            .inner
            .lock()
            .map(|state| !state.status.terminal())
            .unwrap_or(false);
        if running {
            if let Err(error) = stop_job(&job) {
                eprintln!("终止命令失败 {error}");
            }
        }
    }
}

/// 本机人工停止入口：不经过模型工具开关，仅校验任务与工作目录/授权范围绑定。
/// 界面入口尚未接入（不按工具增加 IPC），当前仅由测试覆盖。
#[allow(dead_code)]
pub fn manual_stop(root: &Path, full: bool, command_id: &str) -> Result<Value> {
    if command_id.is_empty() {
        return Err("缺少命令句柄".into());
    }
    let job = find_job(root, full, command_id)?;
    stop_job(&job)
}

// ---------- 三个入口的执行实现 ----------

fn get_output_impl(root: &Path, call: &Call, full: bool) -> Result<Value> {
    let args = &call.arguments;
    files::reject_unknown(args, &["command_id", "cursor", "limit_bytes", "wait_ms"])?;
    let command_id = files::arg_str(args, "command_id", true)?;
    let cursor = parse_cursor(args)?;
    let limit = files::opt_u64(
        args,
        "limit_bytes",
        1,
        OUTPUT_PAGE_MAX as u64,
        OUTPUT_PAGE_DEFAULT as u64,
    )? as usize;
    let wait_ms = files::opt_u64(args, "wait_ms", 0, MAX_WAIT_MS, 0)?;
    let job = find_job(root, full, &command_id)?;
    if wait_ms > 0 {
        let deadline = Instant::now() + Duration::from_millis(wait_ms);
        let mut state = job.inner.lock().map_err(err)?;
        if let Some(c) = cursor {
            if c > state.output.total_len {
                return Err(format!(
                    "游标超出当前输出范围，当前共 {} 字节",
                    state.output.total_len
                ));
            }
        }
        let baseline = match cursor {
            Some(c) => c,
            None => state.output.total_len,
        };
        loop {
            if state.status.terminal() || state.output.total_len > baseline {
                break;
            }
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let (guard, _) = job.cv.wait_timeout(state, deadline - now).map_err(err)?;
            state = guard;
        }
    }
    page_snapshot(&job, cursor, limit)
}

fn stop_command_impl(root: &Path, call: &Call, full: bool) -> Result<Value> {
    let args = &call.arguments;
    files::reject_unknown(args, &["command_id"])?;
    let command_id = files::arg_str(args, "command_id", true)?;
    let job = find_job(root, full, &command_id)?;
    stop_job(&job)
}

/// 受限模式内建 `ls`：只列一层，跳过链接与敏感路径，超出上限时截断并标记。
fn builtin_ls(cwd: &Path) -> Result<Value> {
    const MAX_ENTRIES: usize = 200;
    const MAX_BYTES: usize = 16_000;
    let mut entries = Vec::new();
    let mut skipped = 0usize;
    let mut size = 0usize;
    let mut truncated = false;
    for entry in fs::read_dir(cwd).map_err(err)? {
        let path = entry.map_err(err)?.path();
        let meta = fs::symlink_metadata(&path).map_err(err)?;
        if link(&meta) || sensitive(&path) {
            skipped += 1;
            continue;
        }
        let rel = path.strip_prefix(cwd).map_err(err)?.display().to_string();
        size += rel.len();
        if entries.len() >= MAX_ENTRIES || size >= MAX_BYTES {
            truncated = true;
            break;
        }
        entries.push(json!({"path": rel, "directory": meta.is_dir()}));
    }
    Ok(json!({"entries": entries, "truncated": truncated, "skipped": skipped}))
}

pub(crate) fn execute_general_with_caps(
    root: &Path,
    call: &Call,
    full: bool,
    caps: Capabilities,
) -> Result<Value> {
    let args = &call.arguments;
    files::reject_unknown(args, &["command", "cwd", "shell", "timeout_ms", "background"])?;
    let command = files::arg_str(args, "command", true)?;
    validate_command(&command)?;
    let timeout_ms = files::opt_u64(
        args,
        "timeout_ms",
        MIN_TIMEOUT_MS,
        MAX_TIMEOUT_MS,
        GENERAL_TIMEOUT_MS,
    )?;
    let background = files::opt_bool(args, "background", true)?;
    let cwd_raw = files::opt_str(args, "cwd")?;
    let shell_raw = files::opt_str(args, "shell")?;
    if !full {
        if shell_raw.is_some() {
            return Err("受限模式不支持指定解释器，仅允许内建 pwd 或 ls".into());
        }
        let cwd = resolve_cwd(root, cwd_raw.as_deref(), false)?;
        let text = match command.trim() {
            "pwd" => normalize(&cwd),
            "ls" => builtin_ls(&cwd)?.to_string(),
            _ => {
                return Err(
                    "受限模式仅允许内建 pwd 或 ls，拒绝附加参数、管道和重定向".into(),
                )
            }
        };
        let _ = (timeout_ms, background);
        let job = start_builtin(root, full, text)?;
        return snapshot(&job);
    }
    let shell = match shell_raw.as_deref() {
        Some(value) => Shell::parse(value)?,
        None => Shell::PowerShell,
    };
    check_shell_enabled(shell, caps, shell_raw.is_some())?;
    let cwd = resolve_cwd(root, cwd_raw.as_deref(), true)?;
    start_external(
        root,
        full,
        shell,
        &command,
        &cwd,
        timeout_ms,
        background,
        caps,
    )
}

pub(crate) fn execute_dedicated_with_caps(
    root: &Path,
    call: &Call,
    full: bool,
    shell: Shell,
    caps: Capabilities,
) -> Result<Value> {
    if !full {
        return Err(format!(
            "{} 工具仅在完全访问模式下可用",
            shell.display()
        ));
    }
    #[cfg(not(windows))]
    {
        let _ = (root, call, shell, caps);
        return Err("当前版本仅支持 Windows".into());
    }
    #[cfg(windows)]
    {
        let args = &call.arguments;
        files::reject_unknown(args, &["command", "cwd", "timeout_ms", "background"])?;
        let command = files::arg_str(args, "command", true)?;
        validate_command(&command)?;
        let timeout_ms = files::opt_u64(
            args,
            "timeout_ms",
            MIN_TIMEOUT_MS,
            MAX_TIMEOUT_MS,
            SHELL_TIMEOUT_MS,
        )?;
        let background = files::opt_bool(args, "background", false)?;
        let cwd_raw = files::opt_str(args, "cwd")?;
        let enabled = match shell {
            Shell::PowerShell => caps.powershell,
            Shell::Cmd => caps.cmd,
        };
        if !enabled {
            return Err(format!(
                "{} 解释器未启用，请在设置中开启",
                shell.display()
            ));
        }
        let cwd = resolve_cwd(root, cwd_raw.as_deref(), true)?;
        start_external(
            root,
            full,
            shell,
            &command,
            &cwd,
            timeout_ms,
            background,
            caps,
        )
    }
}

// ---------- 工具入口 ----------

fn execute_command_tool(c: &Context) -> Result<Value> {
    execute_general_with_caps(c.root, c.call, c.full, current_capabilities())
}

fn execute_powershell_tool(c: &Context) -> Result<Value> {
    execute_dedicated_with_caps(
        c.root,
        c.call,
        c.full,
        Shell::PowerShell,
        current_capabilities(),
    )
}

fn execute_cmd_tool(c: &Context) -> Result<Value> {
    execute_dedicated_with_caps(c.root, c.call, c.full, Shell::Cmd, current_capabilities())
}

fn get_command_output_tool(c: &Context) -> Result<Value> {
    get_output_impl(c.root, c.call, c.full)
}

fn stop_command_tool(c: &Context) -> Result<Value> {
    stop_command_impl(c.root, c.call, c.full)
}

// ---------- 工具注册定义 ----------

fn object_schema(properties: Value, required: &[&str]) -> Value {
    json!({
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": false
    })
}

fn command_param(description: &str, min_length: usize, max_length: usize) -> Value {
    json!({
        "type": "string",
        "description": description,
        "minLength": min_length,
        "maxLength": max_length
    })
}

fn cwd_param() -> Value {
    json!({
        "type": "string",
        "description": "工作目录路径，省略时使用当前工作目录",
        "minLength": 1
    })
}

fn timeout_param(default_ms: u64) -> Value {
    json!({
        "type": "integer",
        "description": format!("超时毫秒数，范围 1-{MAX_TIMEOUT_MS}，默认 {default_ms}"),
        "minimum": MIN_TIMEOUT_MS,
        "maximum": MAX_TIMEOUT_MS,
        "default": default_ms
    })
}

fn background_param(default: bool) -> Value {
    json!({
        "type": "boolean",
        "description": format!("是否后台执行，默认 {default}"),
        "default": default
    })
}

fn command_id_param() -> Value {
    json!({
        "type": "string",
        "description": "命令句柄 command_id",
        "minLength": 1
    })
}

pub fn tools() -> Vec<Tool> {
    vec![
        Tool {
            name: "execute_command",
            description: "执行命令并返回命令句柄；完全访问默认后台执行，受限模式仅支持内建 pwd 或 ls",
            parameters: object_schema(
                json!({
                    "command": command_param("命令文本，1-4096 字节且非空白；受限模式仅支持内建 pwd 或 ls", 1, MAX_COMMAND_BYTES),
                    "cwd": cwd_param(),
                    "shell": {
                        "type": "string",
                        "description": "完全访问下使用的解释器，默认 powershell；受限模式禁止指定",
                        "enum": ["powershell", "cmd"],
                        "default": "powershell"
                    },
                    "timeout_ms": timeout_param(GENERAL_TIMEOUT_MS),
                    "background": background_param(true)
                }),
                &["command"],
            ),
            risk: Risk::Execute,
            execution: "desktop",
            revision: "2",
            supported_modes: ALL_MODES,
            path_rule: PathRule::None,
            execute: execute_command_tool,
        },
        Tool {
            name: "execute_powershell",
            description: "使用系统目录中的 Windows PowerShell 执行命令，保留管道、引号与多行语义",
            parameters: object_schema(
                json!({
                    "command": command_param("PowerShell 命令文本，1-4096 字节且非空白", 1, MAX_COMMAND_BYTES),
                    "cwd": cwd_param(),
                    "timeout_ms": timeout_param(SHELL_TIMEOUT_MS),
                    "background": background_param(false)
                }),
                &["command"],
            ),
            risk: Risk::Execute,
            execution: "desktop",
            revision: "1",
            supported_modes: FULL_ONLY,
            path_rule: PathRule::None,
            execute: execute_powershell_tool,
        },
        Tool {
            name: "execute_cmd",
            description: "使用系统目录中的 cmd.exe 执行命令，保留管道与重定向语义",
            parameters: object_schema(
                json!({
                    "command": command_param("CMD 命令文本，1-4096 字节且非空白", 1, MAX_COMMAND_BYTES),
                    "cwd": cwd_param(),
                    "timeout_ms": timeout_param(SHELL_TIMEOUT_MS),
                    "background": background_param(false)
                }),
                &["command"],
            ),
            risk: Risk::Execute,
            execution: "desktop",
            revision: "1",
            supported_modes: FULL_ONLY,
            path_rule: PathRule::None,
            execute: execute_cmd_tool,
        },
        Tool {
            name: "get_command_output",
            description: "按游标分页查询命令句柄的输出、状态与退出码",
            parameters: object_schema(
                json!({
                    "command_id": command_id_param(),
                    "cursor": {
                        "type": "string",
                        "description": "输出 UTF-8 字节偏移游标，0 表示从头读取；省略时返回最近一页",
                        "pattern": "^[0-9]+$",
                        "minLength": 1
                    },
                    "limit_bytes": {
                        "type": "integer",
                        "description": "单页最大字节数，1-16000，默认 16000",
                        "minimum": 1,
                        "maximum": OUTPUT_PAGE_MAX,
                        "default": OUTPUT_PAGE_DEFAULT
                    },
                    "wait_ms": {
                        "type": "integer",
                        "description": "等待新输出或结束的最长毫秒数，0-2000，默认 0",
                        "minimum": 0,
                        "maximum": MAX_WAIT_MS,
                        "default": 0
                    }
                }),
                &["command_id"],
            ),
            risk: Risk::Read,
            execution: "desktop",
            revision: "2",
            supported_modes: ALL_MODES,
            path_rule: PathRule::None,
            execute: get_command_output_tool,
        },
        Tool {
            name: "stop_command",
            description: "停止受管命令及其进程树，并返回任务终态",
            parameters: object_schema(json!({"command_id": command_id_param()}), &["command_id"]),
            risk: Risk::Execute,
            execution: "desktop",
            revision: "2",
            supported_modes: ALL_MODES,
            path_rule: PathRule::None,
            execute: stop_command_tool,
        },
    ]
}

//! On-demand process-inspection pairing for live agent processes.
//!
//! Each call walks every Acorn session's PTY descendant tree, picks
//! the `claude` / `codex` / `antigravity` / `grok` processes, and resolves each one
//! to the transcript file it is currently writing. The returned UUID is
//! what `claude --resume <id>` / `codex fork <id>` expect, or the
//! Antigravity brain id for Antigravity sessions.
//!
//! `collect_live_mappings` returns every live agent process for UI affordances
//! such as Fork. `collect_session_owner_mappings` stops at the first agent
//! boundary in each process-tree branch so durable resume markers track the
//! user-facing session owner instead of a nested sub-agent.
//!
//! Algorithm (mirrors agent-sessions' approach):
//!   1. List PTY descendants by basename.
//!   2. Map process cwd → transcript directory:
//!      claude: `~/.claude/projects/<slugified-cwd>/`, with a metadata scan
//!              fallback for Claude versions whose cwd slug differs
//!      codex:  scan `${CODEX_HOME:-~/.codex}/sessions/<y>/<m>/<d>/`
//!              (filename does not encode cwd, so read each candidate's
//!              first line `payload.cwd` and match).
//!      antigravity: scan `${ANTIGRAVITY_DIR:-~/.gemini}/antigravity*/brain/<uuid>/.system_generated/logs/transcript.jsonl`
//!      grok: `${GROK_HOME:-~/.grok}/sessions/<percent-encoded-cwd>/<uuid>/updates.jsonl` (`summary.json` cwd/lineage; recency only when this cwd has one grok, else `--resume` UUID)
//!   3. Sort processes by start-time DESC so newer fork chains claim
//!      newer transcripts first; an `assigned` set keeps each
//!      transcript pinned to one session per scan.
//!   4. Filter by transcript mtime ≥ process start to never pair a
//!      process with its predecessor's file.
//!   5. Extract the provider's session id from the transcript path or
//!      metadata line.
//!
//! No disk markers, no `lsof` (claude does not keep the JSONL open
//! between writes; macOS lsof can hang on stale vnodes). The fresh
//! scan happens at `detect_session_agent` invocation time, so a Fork
//! menu opened seconds after spawning a new agent always sees the
//! latest process state.

use std::collections::HashSet;
use std::ffi::OsString;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime};

use acorn_agent::AgentKind;
use chrono::{Datelike, Local, TimeZone, Utc};
use parking_lot::Mutex;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, RefreshKind, System, UpdateKind};

mod line;

pub use line::{
    assistant_message_text, collapse_preview, grok_tail_has_pending_followup,
    grok_transcript_has_pending_monitors, latest_turn_observation, latest_turn_state,
    parse_transcript_line, parse_transcript_value, read_tail, ParsedTranscriptLine, TailRead,
    TranscriptRole, TurnObservation, TurnState,
};

// Maximum age (mtime → now) of a transcript that will be paired with
// a live agent process. Generous so an idle agent waiting on user
// input still surfaces as a Fork target.
pub(crate) const RECENCY_WINDOW_SECS: u64 = 24 * 60 * 60;

/// How long a transcript must sit un-appended (mtime → now) before we
/// treat it as no longer being written. Used on both sides of the
/// `/new` rotation: the birth-anchored pairing only rolls forward off a
/// *dormant* anchor (the signal that the same process abandoned its
/// first JSONL), and only onto a successor that is still *hot* — a file
/// left behind by an exited sibling tab or one-shot `claude -p` run
/// goes dormant within seconds of its writer dying, so it can never be
/// adopted by mistake. Public so the resume persister can apply the
/// same activity window when deciding whether a backwards marker move
/// is a real `--resume` or a stale post-rotation echo.
pub const DORMANT_TRANSCRIPT_SECS: u64 = 10;

// Throttle window for `collect_live_mappings`. The scan walks every
// process on the host plus several directory trees, so back-to-back
// calls (e.g. a user flicking the right-click menu open repeatedly)
// would multiply that cost without changing the answer. A short hold
// returns the cached result for repeat calls within this window.
const SCAN_CACHE_TTL_MS: u64 = 300;
const LIVE_SCAN_SESSION_LIMIT: usize = 2_000;
const LIVE_AGENT_PROCESS_LIMIT: usize = 2_000;

const PROVIDER_SCAN_LIMITS: ProviderScanLimits = ProviderScanLimits {
    directory_entries: 10_000,
    candidates: 2_000,
    head_opens: 500,
    head_bytes: 1024 * 1024,
    line_bytes: 256 * 1024,
    head_lines: 50,
};

#[derive(Clone, Copy)]
struct ProviderScanLimits {
    directory_entries: usize,
    candidates: usize,
    head_opens: usize,
    head_bytes: usize,
    line_bytes: usize,
    head_lines: usize,
}

struct ProviderScanBudget {
    limits: ProviderScanLimits,
    directory_entries: usize,
    candidates: usize,
    head_opens: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ProviderScanError {
    #[error("provider transcript scan limit exceeded")]
    LimitExceeded,
    #[error("failed to access provider transcript path {path}: {message}")]
    Access {
        path: PathBuf,
        kind: std::io::ErrorKind,
        message: String,
    },
}

impl From<ProviderScanError> for std::io::Error {
    fn from(error: ProviderScanError) -> Self {
        let kind = match &error {
            ProviderScanError::Access { kind, .. } => *kind,
            ProviderScanError::LimitExceeded => std::io::ErrorKind::Other,
        };
        std::io::Error::new(kind, error)
    }
}

pub type ProviderScanResult<T> = Result<T, ProviderScanError>;

impl ProviderScanBudget {
    fn new(limits: ProviderScanLimits) -> Self {
        Self {
            limits,
            directory_entries: 0,
            candidates: 0,
            head_opens: 0,
        }
    }

    fn charge_directory_entry(&mut self) -> ProviderScanResult<()> {
        charge_limit(&mut self.directory_entries, self.limits.directory_entries)
    }

    fn charge_candidate(&mut self) -> ProviderScanResult<()> {
        charge_limit(&mut self.candidates, self.limits.candidates)
    }

    fn charge_head_open(&mut self) -> ProviderScanResult<()> {
        charge_limit(&mut self.head_opens, self.limits.head_opens)
    }
}

fn charge_limit(used: &mut usize, limit: usize) -> ProviderScanResult<()> {
    if *used >= limit {
        return Err(ProviderScanError::LimitExceeded);
    }
    *used += 1;
    Ok(())
}

fn provider_access_error(path: &Path, error: std::io::Error) -> ProviderScanError {
    ProviderScanError::Access {
        path: path.to_path_buf(),
        kind: error.kind(),
        message: error.to_string(),
    }
}

fn complete_io<T>(path: &Path, result: std::io::Result<T>) -> ProviderScanResult<T> {
    result.map_err(|error| provider_access_error(path, error))
}

struct ScanCache {
    captured_at: Instant,
    session_key: Vec<(uuid::Uuid, Option<u32>)>,
    outcome: ProviderScanResult<Vec<(uuid::Uuid, AgentKind, String)>>,
}

type OwnerTranscriptQuarantine = std::collections::HashMap<uuid::Uuid, HashSet<PathBuf>>;
type OwnerRotationQuarantine = std::collections::HashMap<OwnerRotationScope, SystemTime>;

fn owner_transcript_quarantine() -> &'static Mutex<OwnerTranscriptQuarantine> {
    static QUARANTINE: OnceLock<Mutex<OwnerTranscriptQuarantine>> = OnceLock::new();
    QUARANTINE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn owner_rotation_quarantine() -> &'static Mutex<OwnerRotationQuarantine> {
    static QUARANTINE: OnceLock<Mutex<OwnerRotationQuarantine>> = OnceLock::new();
    QUARANTINE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn scan_cache() -> &'static Mutex<Option<ScanCache>> {
    static CACHE: OnceLock<Mutex<Option<ScanCache>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn owner_scan_cache() -> &'static Mutex<Option<ScanCache>> {
    static CACHE: OnceLock<Mutex<Option<ScanCache>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MappingScope {
    AllDescendants,
    SessionOwners,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CodexRolloutScope {
    AnyTerminal,
    SessionOwner,
    ResumedOwner,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AgentProcessRole {
    Emit,
    Quarantine,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AgentProcessShape {
    Launcher,
    Runtime,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct AgentProcessIdentity {
    kind: AgentKind,
    shape: AgentProcessShape,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct AgentProcessNode {
    identity: AgentProcessIdentity,
    cwd: Option<PathBuf>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct AgentProcessObservation {
    pid: Pid,
    parent: Option<Pid>,
    node: AgentProcessNode,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct AgentProcessMatch {
    pid: Pid,
    kind: AgentKind,
    role: AgentProcessRole,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct OwnerRotationScope {
    session_id: uuid::Uuid,
    kind: AgentKind,
    cwd: Option<PathBuf>,
}

/// Per-session input handed to [`collect_live_mappings`]: the Acorn
/// session id and the PTY root pid (if any) whose descendant tree
/// should be walked for live agent processes. The host crate builds
/// this slice from its `AppState` (sessions list + stream/pty pid
/// lookups) so this crate stays decoupled from acorn's app state.
#[derive(Clone, Debug)]
pub struct SessionPid {
    pub session_id: uuid::Uuid,
    pub root_pid: Option<u32>,
}

/// Convert a filesystem cwd into the dash-slug directory name Claude
/// uses to bucket its JSONL transcripts.
///
/// Claude Code replaces every non-alphanumeric character with `-`. Unix
/// `/Users/me/proj` becomes `-Users-me-proj`. Windows `X:\foo\bar_baz`
/// becomes `X--foo-bar-baz`. A `\\?\` verbatim prefix is dropped first so
/// `\\?\W:\repo` slugs as `W--repo` instead of embedding `:` / `\` into
/// the directory name (those characters are illegal on Windows).
pub fn slug_for_cwd(cwd: &Path) -> String {
    let raw = cwd.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(raw.as_ref());
    stripped
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
        .collect()
}

/// True when `slug` is a single path component with no parent-dir escape.
/// Windows drive-letter slugs (`W--repo`) do not start with `-`.
pub fn is_safe_claude_project_slug(slug: &str) -> bool {
    if slug.is_empty() || slug.contains("..") {
        return false;
    }
    let mut components = Path::new(slug).components();
    matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
}

/// Convert a filesystem cwd into Grok's session-directory bucket name.
///
/// Grok percent-encodes the absolute path, leaving RFC 3986 unreserved
/// characters (`A-Z a-z 0-9 - . _ ~`) intact. `/Users/me/proj` becomes
/// `%2FUsers%2Fme%2Fproj`.
fn grok_cwd_bucket(cwd: &Path) -> String {
    percent_encode_except_unreserved(&acorn_paths::agent_cwd(cwd).to_string_lossy())
}

fn percent_encode_except_unreserved(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &byte in input.as_bytes() {
        if is_rfc3986_unreserved(byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn is_rfc3986_unreserved(byte: u8) -> bool {
    matches!(
        byte,
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~'
    )
}

/// On-demand pairing scan. `detect_session_agent` calls this every
/// time the Fork menu opens; results are cached for `SCAN_CACHE_TTL_MS`
/// so repeated menu opens within a short window do not multiply the
/// per-process syscall cost.
pub fn collect_live_mappings(sessions: &[SessionPid]) -> Vec<(uuid::Uuid, AgentKind, String)> {
    collect_live_mappings_checked(sessions).unwrap_or_default()
}

/// Checked form of [`collect_live_mappings`]. An empty vector means the scan
/// completed and found no live provider transcript; access and safety-budget
/// failures remain visible to interactive callers.
pub fn collect_live_mappings_checked(
    sessions: &[SessionPid],
) -> ProviderScanResult<Vec<(uuid::Uuid, AgentKind, String)>> {
    collect_mappings_cached(scan_cache(), sessions, MappingScope::AllDescendants)
}

/// Pair the top-level user-facing agent process in each Acorn session branch.
/// Non-agent wrappers are transparent, but once an agent process is found its
/// children are excluded so nested sub-agents cannot overwrite the parent
/// session's durable resume marker.
pub fn collect_session_owner_mappings(
    sessions: &[SessionPid],
) -> Vec<(uuid::Uuid, AgentKind, String)> {
    collect_session_owner_mappings_checked(sessions).unwrap_or_default()
}

/// Checked form of [`collect_session_owner_mappings`]. Background callers can
/// keep their existing marker state when this returns an error instead of
/// treating a failed scan as proof that no owner exists.
pub fn collect_session_owner_mappings_checked(
    sessions: &[SessionPid],
) -> ProviderScanResult<Vec<(uuid::Uuid, AgentKind, String)>> {
    collect_mappings_cached(owner_scan_cache(), sessions, MappingScope::SessionOwners)
}

fn collect_mappings_cached(
    cache: &'static Mutex<Option<ScanCache>>,
    sessions: &[SessionPid],
    scope: MappingScope,
) -> ProviderScanResult<Vec<(uuid::Uuid, AgentKind, String)>> {
    if sessions.len() > LIVE_SCAN_SESSION_LIMIT {
        return Err(ProviderScanError::LimitExceeded);
    }
    let session_key = scan_cache_session_key(sessions);
    {
        let guard = cache.lock();
        if let Some(cache) = guard.as_ref() {
            if cache.session_key == session_key
                && cache.captured_at.elapsed() < Duration::from_millis(SCAN_CACHE_TTL_MS)
            {
                return cache.outcome.clone();
            }
        }
    }
    let outcome = scan_live_mappings(sessions, scope);
    *cache.lock() = Some(ScanCache {
        captured_at: Instant::now(),
        session_key,
        outcome: outcome.clone(),
    });
    outcome
}

fn scan_cache_session_key(sessions: &[SessionPid]) -> Vec<(uuid::Uuid, Option<u32>)> {
    let mut key = sessions
        .iter()
        .map(|session| (session.session_id, session.root_pid))
        .collect::<Vec<_>>();
    key.sort_unstable();
    key
}

/// Resolve the provider conversation id created by an agent run in `cwd`.
/// Native chat uses this after non-interactive one-shot CLI calls that
/// create provider-side transcripts but do not print their id on stdout;
/// the path-returning sibling below also serves live processes.
///
/// The helper intentionally returns `None` for ambiguous matches instead
/// of guessing. A wrong provider cursor would silently resume another chat,
/// while `None` only falls back to Acorn's compiled context on the next turn.
pub fn find_completed_agent_run(
    cwd: &Path,
    kind: AgentKind,
    process_start: SystemTime,
) -> Option<String> {
    find_completed_agent_run_checked(cwd, kind, process_start)
        .ok()
        .flatten()
}

/// Checked form of [`find_completed_agent_run`].
pub fn find_completed_agent_run_checked(
    cwd: &Path,
    kind: AgentKind,
    process_start: SystemTime,
) -> ProviderScanResult<Option<String>> {
    Ok(find_agent_run_transcript_checked(cwd, kind, process_start)?.map(|(_, id)| id))
}

/// Path-returning form of [`find_completed_agent_run`]. The status poll's
/// codex marker fallback needs the transcript path (to read status and
/// previews) alongside the id it persists, under the same conservative
/// matching policy.
pub fn find_agent_run_transcript(
    cwd: &Path,
    kind: AgentKind,
    process_start: SystemTime,
) -> Option<(PathBuf, String)> {
    find_agent_run_transcript_checked(cwd, kind, process_start)
        .ok()
        .flatten()
}

/// Checked form of [`find_agent_run_transcript`].
pub fn find_agent_run_transcript_checked(
    cwd: &Path,
    kind: AgentKind,
    process_start: SystemTime,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    let now = SystemTime::now();
    let recency_cutoff = now
        .checked_sub(Duration::from_secs(RECENCY_WINDOW_SECS))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    match kind {
        // `allow_rotation: false` — this path resolves a finished one-shot
        // run, not a long-lived interactive process, so there is no
        // in-session `/new` to follow and no process-table context to
        // prove the cwd has a single claude. Keep the plain birth anchor.
        AgentKind::Claude => {
            let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
            find_recent_claude_jsonl_budgeted(
                cwd,
                claude_projects_root().as_deref(),
                recency_cutoff,
                process_start,
                now,
                false,
                &HashSet::new(),
                &mut budget,
            )
        }
        AgentKind::Codex => {
            let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
            find_completed_codex_jsonl_budgeted(
                cwd,
                codex_sessions_root().as_deref(),
                recency_cutoff,
                process_start,
                CodexRolloutScope::SessionOwner,
                &mut budget,
            )
        }
        AgentKind::Antigravity => {
            let roots = antigravity_brain_roots_checked()?;
            let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
            find_completed_antigravity_jsonl_budgeted(
                cwd,
                &roots,
                recency_cutoff,
                process_start,
                &mut budget,
            )
        }
        AgentKind::Grok => {
            // One-shots have no process table, so sole-grok cannot be proven
            // here. Recency stays on; the live path is what refuses to guess.
            let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
            find_recent_grok_jsonl_budgeted(
                cwd,
                grok_sessions_root().as_deref(),
                recency_cutoff,
                process_start,
                now,
                false,
                &HashSet::new(),
                &mut budget,
            )
        }
    }
}

/// Resolve a Codex rollout for an explicit `codex resume` invocation whose
/// picker/flag did not expose the selected UUID in argv. A rollout retains its
/// original `source.subagent` metadata when the user deliberately resumes it
/// as a top-level conversation, so this narrow path allows such a writer.
pub fn find_resumed_codex_run_transcript(
    cwd: &Path,
    process_start: SystemTime,
) -> Option<(PathBuf, String)> {
    find_resumed_codex_run_transcript_checked(cwd, process_start)
        .ok()
        .flatten()
}

/// Checked form of [`find_resumed_codex_run_transcript`].
pub fn find_resumed_codex_run_transcript_checked(
    cwd: &Path,
    process_start: SystemTime,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    let now = SystemTime::now();
    let recency_cutoff = now
        .checked_sub(Duration::from_secs(RECENCY_WINDOW_SECS))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    find_completed_codex_jsonl_budgeted(
        cwd,
        codex_sessions_root().as_deref(),
        recency_cutoff,
        process_start,
        CodexRolloutScope::ResumedOwner,
        &mut budget,
    )
}

fn scan_live_mappings(
    sessions: &[SessionPid],
    scope: MappingScope,
) -> ProviderScanResult<Vec<(uuid::Uuid, AgentKind, String)>> {
    if sessions.len() > LIVE_SCAN_SESSION_LIMIT {
        return Err(ProviderScanError::LimitExceeded);
    }
    let mut out = Vec::new();
    let refresh = ProcessRefreshKind::nothing()
        .with_cwd(UpdateKind::Always)
        .with_exe(UpdateKind::Always)
        .with_cmd(UpdateKind::Always);
    let Ok(mut sys) = System::new_with_specifics(RefreshKind::nothing().with_processes(refresh))
    else {
        return Ok(Vec::new());
    };
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, refresh);

    let mut children: std::collections::HashMap<Pid, Vec<Pid>> = std::collections::HashMap::new();
    // Host-wide process observations (tracked by Acorn or not) feed the
    // logical invocation counts below. The `/new` rotation in
    // `pick_anchor_or_rotate` is only safe
    // when the paired invocation is the sole agent in scope — any second
    // live agent could be the writer of the hot later-born transcript,
    // so rotation stays off while one is around. Claude/Codex bucket their
    // transcripts by cwd. Antigravity transcripts carry no cwd, but the CLI's
    // exact cwd-keyed owner cursor identifies its rotation successor, so only
    // another logical invocation in that same cwd makes rotation ambiguous.
    let mut observations = Vec::new();
    for (pid, proc) in sys.processes() {
        if let Some(parent) = proc.parent() {
            children.entry(parent).or_default().push(*pid);
        }
        if let Some(node) = agent_process_node(proc) {
            observations.push(AgentProcessObservation {
                pid: *pid,
                parent: proc.parent(),
                node,
            });
        }
    }
    let (claude_cwd_counts, codex_cwd_counts, antigravity_cwd_counts, grok_cwd_counts) =
        logical_agent_process_counts(&observations);

    // Tracks transcripts that have already been claimed by some session
    // this cycle so two sessions running claude in the same cwd do not
    // collide on the same JSONL.
    let now = SystemTime::now();
    let recency_cutoff = now
        .checked_sub(Duration::from_secs(RECENCY_WINDOW_SECS))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    let mut assigned: HashSet<PathBuf> = HashSet::new();
    let mut owner_quarantined = if scope == MappingScope::SessionOwners {
        active_owner_quarantined_paths(now)
    } else {
        std::collections::HashMap::new()
    };
    let mut owner_rotation_quarantined = if scope == MappingScope::SessionOwners {
        active_owner_rotation_quarantines(now)
    } else {
        HashSet::new()
    };

    let claude_root = claude_projects_root();
    let codex_root = codex_sessions_root();
    let antigravity_storage_root = google_agent_storage_root();
    let grok_root = grok_sessions_root();

    // Collect every (session, agent-process) candidate first so we can
    // sort by process-start-time before matching. Newest agent runs get
    // first pick of the transcript pool, which gives a stable answer
    // when two sessions are running the same agent in the same cwd:
    // the more recently spawned process pairs with the more recently
    // created transcript, and the older one falls back to its own
    // older file (or nothing).
    struct Candidate {
        session_id: uuid::Uuid,
        kind: AgentKind,
        pid: u32,
        cwd: PathBuf,
        start_time: SystemTime,
        explicit_transcript_id: Option<String>,
        codex_resume_requested: bool,
        role: AgentProcessRole,
    }
    let mut candidates: Vec<Candidate> = Vec::new();

    for session in sessions {
        let Some(root_pid) = session.root_pid else {
            continue;
        };

        let remaining_processes = LIVE_AGENT_PROCESS_LIMIT.saturating_sub(candidates.len());
        let matches = match collect_agent_processes_in_tree_bounded(
            &children,
            Pid::from_u32(root_pid),
            scope,
            remaining_processes,
            |pid| sys.process(pid).and_then(agent_process_node),
        ) {
            Ok(matches) => matches,
            Err(_) => return Err(ProviderScanError::LimitExceeded),
        };

        for process_match in matches {
            if let Some(proc) = sys.process(process_match.pid) {
                if let Some(cwd) = agent_process_node(proc).and_then(|node| node.cwd) {
                    let start_time =
                        SystemTime::UNIX_EPOCH + Duration::from_secs(proc.start_time());
                    let explicit_transcript_id = match process_match.kind {
                        AgentKind::Claude => claude_resume_id_from_process(proc),
                        AgentKind::Codex => codex_resume_id_from_process(proc),
                        AgentKind::Antigravity => None,
                        AgentKind::Grok => grok_transcript_id_from_process(proc).or_else(|| {
                            grok_manifest_transcript_id(
                                grok_root.as_deref(),
                                process_match.pid.as_u32(),
                                &cwd,
                                start_time,
                            )
                        }),
                    };
                    let codex_resume_requested = process_match.kind == AgentKind::Codex
                        && codex_resume_requested_from_process(proc);
                    candidates.push(Candidate {
                        session_id: session.session_id,
                        kind: process_match.kind,
                        pid: process_match.pid.as_u32(),
                        cwd,
                        start_time,
                        explicit_transcript_id,
                        codex_resume_requested,
                        role: process_match.role,
                    });
                }
            }
        }
    }

    let antigravity_roots = if candidates
        .iter()
        .any(|candidate| candidate.kind == AgentKind::Antigravity)
    {
        antigravity_brain_roots_checked()?
    } else {
        Vec::new()
    };

    if scope == MappingScope::SessionOwners {
        for c in candidates
            .iter()
            .filter(|c| c.role == AgentProcessRole::Quarantine)
        {
            let rotation_scope = owner_rotation_scope(c.session_id, c.kind, &c.cwd);
            remember_owner_rotation_quarantine(&rotation_scope, now);
            owner_rotation_quarantined.insert(rotation_scope);
        }
    }

    // Codex owner scans must let the top-level logical invocation claim its
    // transcript before an independent nested invocation reserves one. Other
    // providers and all-descendant scans retain newest-first ordering.
    candidates.sort_by(|a, b| {
        let is_codex_owner = |candidate: &Candidate| {
            scope == MappingScope::SessionOwners
                && candidate.kind == AgentKind::Codex
                && candidate.role == AgentProcessRole::Emit
        };
        is_codex_owner(b)
            .cmp(&is_codex_owner(a))
            .then_with(|| b.start_time.cmp(&a.start_time))
    });

    let mut claude_budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    let mut codex_budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    let mut antigravity_budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    let mut grok_budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    let antigravity_owner_cursors = if candidates
        .iter()
        .any(|candidate| candidate.kind == AgentKind::Antigravity)
    {
        load_antigravity_owner_cursors_checked(antigravity_storage_root.as_deref())?
    } else {
        std::collections::HashMap::new()
    };
    for c in candidates {
        let mut reserved = assigned.clone();
        if c.role == AgentProcessRole::Emit {
            if let Some(paths) = owner_quarantined.get(&c.session_id) {
                reserved.extend(paths.iter().cloned());
            }
        }
        let candidate = (|| -> ProviderScanResult<Option<(PathBuf, String)>> {
            match c.kind {
                AgentKind::Claude => {
                    let sole_claude_in_cwd =
                        claude_cwd_counts.get(&c.cwd).copied().unwrap_or(0) <= 1;
                    let allow_rotation = sole_claude_in_cwd
                        && !owner_rotation_quarantined.contains(&owner_rotation_scope(
                            c.session_id,
                            c.kind,
                            &c.cwd,
                        ));
                    if let Some(id) = c.explicit_transcript_id.as_deref() {
                        if let Some(candidate) = find_claude_jsonl_for_uuid_budgeted(
                            &c.cwd,
                            claude_root.as_deref(),
                            id,
                            &assigned,
                            &mut claude_budget,
                        )? {
                            return Ok(Some(candidate));
                        }
                    }
                    find_recent_claude_jsonl_budgeted(
                        &c.cwd,
                        claude_root.as_deref(),
                        recency_cutoff,
                        c.start_time,
                        now,
                        allow_rotation,
                        &reserved,
                        &mut claude_budget,
                    )
                }
                AgentKind::Codex => {
                    let sole_codex_in_cwd = codex_cwd_counts.get(&c.cwd).copied().unwrap_or(0) <= 1;
                    let allow_rotation = sole_codex_in_cwd
                        && !owner_rotation_quarantined.contains(&owner_rotation_scope(
                            c.session_id,
                            c.kind,
                            &c.cwd,
                        ));
                    // `codex resume <uuid>` may attach to an existing JSONL before
                    // Codex appends a new line, so the normal mtime >= process-start
                    // guard would hide the active transcript.
                    if let Some(id) = c.explicit_transcript_id.as_deref() {
                        if let Some(candidate) = find_codex_jsonl_for_uuid_budgeted(
                            codex_root.as_deref(),
                            id,
                            &assigned,
                            &mut codex_budget,
                        )? {
                            return Ok(Some(candidate));
                        }
                    }
                    let rollout_scope =
                        codex_rollout_scope_for_mapping(scope, c.role, c.codex_resume_requested);
                    find_recent_codex_jsonl_budgeted(
                        &c.cwd,
                        codex_root.as_deref(),
                        recency_cutoff,
                        c.start_time,
                        now,
                        allow_rotation,
                        &reserved,
                        rollout_scope,
                        &mut codex_budget,
                    )
                }
                AgentKind::Antigravity => {
                    let owner_cursor_id =
                        antigravity_owner_cursor_id(&antigravity_owner_cursors, &c.cwd);
                    let sole_antigravity_in_cwd =
                        antigravity_cwd_counts.get(&c.cwd).copied().unwrap_or(0) <= 1;
                    let allow_rotation = sole_antigravity_in_cwd
                        && !owner_rotation_quarantined.contains(&owner_rotation_scope(
                            c.session_id,
                            c.kind,
                            &c.cwd,
                        ));
                    find_recent_antigravity_jsonl_budgeted(
                        &antigravity_roots,
                        recency_cutoff,
                        c.start_time,
                        now,
                        allow_rotation,
                        owner_cursor_id.as_deref(),
                        &reserved,
                        &mut antigravity_budget,
                    )
                }
                AgentKind::Grok => {
                    let sole_grok_in_cwd = grok_cwd_counts.get(&c.cwd).copied().unwrap_or(0) <= 1;
                    let allow_rotation = sole_grok_in_cwd
                        && !owner_rotation_quarantined.contains(&owner_rotation_scope(
                            c.session_id,
                            c.kind,
                            &c.cwd,
                        ));
                    pair_live_grok_transcript(
                        &c.cwd,
                        grok_root.as_deref(),
                        c.explicit_transcript_id.as_deref(),
                        sole_grok_in_cwd,
                        recency_cutoff,
                        c.start_time,
                        now,
                        allow_rotation,
                        &assigned,
                        &reserved,
                        &mut grok_budget,
                    )
                }
            }
        })();
        let candidate = candidate?;
        if let Some((path, uuid)) = candidate {
            tracing::info!(
                session_id = %c.session_id,
                kind = ?c.kind,
                pid = c.pid,
                cwd = ?c.cwd,
                ?path,
                %uuid,
                "transcript_watcher: paired live agent"
            );
            assigned.insert(path.clone());
            if c.role == AgentProcessRole::Quarantine {
                remember_owner_quarantined_path(c.session_id, &path);
                continue;
            }
            if scope == MappingScope::SessionOwners {
                release_owner_quarantined_path(c.session_id, &path);
                if let Some(paths) = owner_quarantined.get_mut(&c.session_id) {
                    paths.remove(&path);
                    if paths.is_empty() {
                        owner_quarantined.remove(&c.session_id);
                    }
                }
            }
            out.push((c.session_id, c.kind, uuid));
        } else {
            // A live agent process with no matching transcript is the
            // failure this scan exists to prevent — downstream, resume
            // and tab-title generation silently stall on it. Keep the
            // miss visible.
            tracing::debug!(
                session_id = %c.session_id,
                kind = ?c.kind,
                pid = c.pid,
                cwd = ?c.cwd,
                role = ?c.role,
                "transcript_watcher: live agent matched no transcript this cycle"
            );
        }
    }

    Ok(out)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct LiveAgentProcessLimitExceeded;

#[cfg(test)]
fn collect_agent_processes_in_tree<F>(
    children: &std::collections::HashMap<Pid, Vec<Pid>>,
    root: Pid,
    scope: MappingScope,
    node_for_pid: F,
) -> Vec<AgentProcessMatch>
where
    F: FnMut(Pid) -> Option<AgentProcessNode>,
{
    collect_agent_processes_in_tree_bounded(children, root, scope, usize::MAX, node_for_pid)
        .expect("unbounded test traversal cannot exceed its match limit")
}

fn collect_agent_processes_in_tree_bounded<F>(
    children: &std::collections::HashMap<Pid, Vec<Pid>>,
    root: Pid,
    scope: MappingScope,
    match_limit: usize,
    mut node_for_pid: F,
) -> Result<Vec<AgentProcessMatch>, LiveAgentProcessLimitExceeded>
where
    F: FnMut(Pid) -> Option<AgentProcessNode>,
{
    let mut out = Vec::new();
    let mut stack = vec![(root, false, None)];
    while let Some((pid, below_agent_boundary, contiguous_parent)) = stack.pop() {
        let mut next_below_agent_boundary = below_agent_boundary;
        let node = node_for_pid(pid);
        let belongs_to_parent = contiguous_parent
            .as_ref()
            .zip(node.as_ref())
            .is_some_and(|(parent, child)| same_logical_agent_invocation(parent, child));
        if let Some(node) = &node {
            if !belongs_to_parent {
                if out.len() >= match_limit {
                    return Err(LiveAgentProcessLimitExceeded);
                }
                let role = if scope == MappingScope::SessionOwners && below_agent_boundary {
                    AgentProcessRole::Quarantine
                } else {
                    AgentProcessRole::Emit
                };
                out.push(AgentProcessMatch {
                    pid,
                    kind: node.identity.kind,
                    role,
                });
            }
            next_below_agent_boundary =
                below_agent_boundary || scope == MappingScope::SessionOwners;
        }
        if let Some(kids) = children.get(&pid) {
            stack.extend(
                kids.iter()
                    .copied()
                    .map(|kid| (kid, next_below_agent_boundary, node.clone())),
            );
        }
    }
    Ok(out)
}

/// Snapshot the by-path owner quarantine, evicting entries that can no
/// longer affect pairing. Every mtime-based picker rejects transcripts
/// older than `RECENCY_WINDOW_SECS`, so once a quarantined file is gone
/// or its mtime has aged out of that window the reservation is dead
/// weight — and session ids are never reused, so without this prune the
/// map would grow for the life of the process.
fn active_owner_quarantined_paths(
    now: SystemTime,
) -> std::collections::HashMap<uuid::Uuid, HashSet<PathBuf>> {
    let recency_cutoff = now
        .checked_sub(Duration::from_secs(RECENCY_WINDOW_SECS))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    let mut guard = owner_transcript_quarantine().lock();
    guard.retain(|_, paths| {
        paths.retain(|path| {
            std::fs::metadata(path)
                .ok()
                .filter(|meta| meta.is_file())
                .and_then(|meta| meta.modified().ok())
                .is_some_and(|mtime| mtime >= recency_cutoff)
        });
        !paths.is_empty()
    });
    guard.clone()
}

fn remember_owner_quarantined_path(session_id: uuid::Uuid, path: &Path) {
    owner_transcript_quarantine()
        .lock()
        .entry(session_id)
        .or_default()
        .insert(path.to_path_buf());
}

fn release_owner_quarantined_path(session_id: uuid::Uuid, path: &Path) {
    let mut guard = owner_transcript_quarantine().lock();
    if let Some(paths) = guard.get_mut(&session_id) {
        paths.remove(path);
        if paths.is_empty() {
            guard.remove(&session_id);
        }
    }
}

fn active_owner_rotation_quarantines(now: SystemTime) -> HashSet<OwnerRotationScope> {
    let mut guard = owner_rotation_quarantine().lock();
    guard.retain(|_, expires_at| *expires_at >= now);
    guard.keys().cloned().collect()
}

fn remember_owner_rotation_quarantine(scope: &OwnerRotationScope, now: SystemTime) {
    let expires_at = now
        .checked_add(Duration::from_secs(DORMANT_TRANSCRIPT_SECS))
        .unwrap_or(now);
    owner_rotation_quarantine()
        .lock()
        .insert(scope.clone(), expires_at);
}

fn owner_rotation_scope(session_id: uuid::Uuid, kind: AgentKind, cwd: &Path) -> OwnerRotationScope {
    OwnerRotationScope {
        session_id,
        kind,
        cwd: match kind {
            AgentKind::Claude | AgentKind::Codex | AgentKind::Grok => Some(cwd.to_path_buf()),
            AgentKind::Antigravity => None,
        },
    }
}

fn basename_matches(s: &str, target: &str) -> bool {
    acorn_platform::executable::agent_cli_matches(s, target)
}

fn agent_kind_for_basename(value: &str) -> Option<AgentKind> {
    if basename_matches(value, "claude") {
        Some(AgentKind::Claude)
    } else if basename_matches(value, "codex") {
        Some(AgentKind::Codex)
    } else if basename_matches(value, "agy")
        || basename_matches(value, "antigravity")
        || basename_matches(value, "antigravity-cli")
    {
        Some(AgentKind::Antigravity)
    } else if basename_matches(value, "grok") {
        Some(AgentKind::Grok)
    } else {
        None
    }
}

fn agent_process_identity_from_parts(
    exe: Option<&Path>,
    name: Option<&str>,
    args: &[String],
) -> Option<AgentProcessIdentity> {
    // A provider executable (or an explicitly provider-named argv[0]) is the
    // runtime itself. Interpreters such as sh/node whose later arguments name
    // the provider are wrapper/watcher/JS launcher processes. Check the
    // interpreter-facing fields before the process-name fallback: on some
    // platforms a shebang process inherits the script basename as its name.
    let primary_kind = exe
        .and_then(|path| agent_kind_for_basename(&path.to_string_lossy()))
        .or_else(|| args.first().and_then(|arg| agent_kind_for_basename(arg)));
    if let Some(kind) = primary_kind {
        return Some(AgentProcessIdentity {
            kind,
            shape: AgentProcessShape::Runtime,
        });
    }

    if let Some(kind) = args
        .iter()
        .skip(1)
        .find_map(|arg| agent_kind_for_basename(arg))
    {
        return Some(AgentProcessIdentity {
            kind,
            shape: AgentProcessShape::Launcher,
        });
    }

    name.and_then(agent_kind_for_basename)
        .map(|kind| AgentProcessIdentity {
            kind,
            shape: AgentProcessShape::Runtime,
        })
}

fn agent_process_node(proc: &sysinfo::Process) -> Option<AgentProcessNode> {
    let args = proc
        .cmd()
        .iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    agent_process_node_from_parts(proc.exe(), proc.name().to_str(), &args, proc.cwd())
}

fn agent_process_node_from_parts(
    exe: Option<&Path>,
    name: Option<&str>,
    args: &[String],
    process_cwd: Option<&Path>,
) -> Option<AgentProcessNode> {
    let identity = agent_process_identity_from_parts(exe, name, args)?;
    let cwd = match identity.kind {
        AgentKind::Codex => codex_effective_cwd_from_args(args, process_cwd)
            .or_else(|| process_cwd.map(Path::to_path_buf)),
        AgentKind::Grok => grok_effective_cwd_from_args(args, process_cwd)
            .or_else(|| process_cwd.map(Path::to_path_buf)),
        AgentKind::Claude | AgentKind::Antigravity => process_cwd.map(Path::to_path_buf),
    };
    Some(AgentProcessNode {
        identity,
        cwd: cwd.map(|path| acorn_paths::agent_cwd(&path)),
    })
}

/// Resolve Codex's working directory override from the global CLI option
/// prefix. Acorn's shell wrapper and the Node launcher keep their original
/// process cwd while the native Codex child applies `-C` / `--cd`; using the
/// effective cwd here lets all three processes remain one logical invocation.
/// Stop at the first positional argument so prompt text can never be mistaken
/// for an option.
fn codex_effective_cwd_from_args(args: &[String], process_cwd: Option<&Path>) -> Option<PathBuf> {
    let mut index = args.iter().position(|arg| basename_matches(arg, "codex"))? + 1;
    let mut requested_cwd = None;
    enum Scope {
        TopLevel,
        Exec,
        ResumeLike,
    }
    let mut scope = Scope::TopLevel;

    while let Some(arg) = args.get(index).map(String::as_str) {
        if arg == "--" {
            break;
        }
        if !arg.starts_with('-') {
            match scope {
                Scope::TopLevel if matches!(arg, "exec" | "e") => {
                    scope = Scope::Exec;
                    index += 1;
                    continue;
                }
                Scope::TopLevel if matches!(arg, "resume" | "fork") => {
                    scope = Scope::ResumeLike;
                    index += 1;
                    continue;
                }
                // `exec resume` has its own option grammar and does not accept
                // a cwd override after this nested subcommand. Every effective
                // `-C` / `--cd` has therefore already been consumed.
                Scope::Exec if arg == "resume" => break,
                _ => break,
            }
        }

        if matches!(arg, "-C" | "--cd") {
            requested_cwd = Some(PathBuf::from(args.get(index + 1)?));
        } else if let Some(value) = arg.strip_prefix("--cd=") {
            if value.is_empty() {
                return None;
            }
            requested_cwd = Some(PathBuf::from(value));
        } else if let Some(value) = arg.strip_prefix("-C") {
            if !value.is_empty() {
                requested_cwd = Some(PathBuf::from(value));
            }
        }

        index = match scope {
            Scope::TopLevel => codex_option_end(args, index, false),
            Scope::Exec => {
                codex_option_end(args, index, false).or_else(|| codex_exec_option_end(args, index))
            }
            Scope::ResumeLike => codex_option_end(args, index, true),
        }?;
    }

    requested_cwd.map(|cwd| {
        let effective = if cwd.is_absolute() {
            cwd
        } else if let Some(process_cwd) = process_cwd {
            process_cwd.join(cwd)
        } else {
            cwd
        };
        acorn_paths::canonicalize(&effective).unwrap_or_else(|_| acorn_paths::agent_cwd(&effective))
    })
}

fn grok_effective_cwd_from_args(args: &[String], process_cwd: Option<&Path>) -> Option<PathBuf> {
    let mut index = args.iter().position(|arg| basename_matches(arg, "grok"))? + 1;
    let mut requested_cwd = None;
    while let Some(arg) = args.get(index).map(String::as_str) {
        if arg == "--" || matches!(arg, "-p" | "--single") || arg.starts_with("--single=") {
            break;
        }
        if arg == "--cwd" {
            requested_cwd = Some(PathBuf::from(args.get(index + 1)?));
            index += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--cwd=") {
            if value.is_empty() {
                return None;
            }
            requested_cwd = Some(PathBuf::from(value));
        }
        index += 1;
    }

    requested_cwd.map(|cwd| {
        let effective = if cwd.is_absolute() {
            cwd
        } else if let Some(process_cwd) = process_cwd {
            process_cwd.join(cwd)
        } else {
            cwd
        };
        acorn_paths::canonicalize(&effective).unwrap_or_else(|_| acorn_paths::agent_cwd(&effective))
    })
}

fn codex_exec_option_end(args: &[String], index: usize) -> Option<usize> {
    let arg = args.get(index)?.as_str();
    if matches!(
        arg,
        "--skip-git-repo-check"
            | "--ephemeral"
            | "--ignore-user-config"
            | "--ignore-rules"
            | "--json"
    ) {
        return Some(index + 1);
    }

    const VALUE_OPTIONS: &[&str] = &["--output-schema", "--color", "-o", "--output-last-message"];
    if VALUE_OPTIONS.contains(&arg) {
        args.get(index + 1)?;
        return Some(index + 2);
    }

    let has_attached_value = VALUE_OPTIONS.iter().any(|option| {
        option.starts_with("--")
            && arg
                .strip_prefix(option)
                .is_some_and(|suffix| suffix.starts_with('='))
    }) || arg.starts_with("-o") && arg.len() > 2;
    has_attached_value.then_some(index + 1)
}

fn same_logical_agent_invocation(parent: &AgentProcessNode, child: &AgentProcessNode) -> bool {
    if parent.identity.kind != child.identity.kind
        || parent.identity.shape != AgentProcessShape::Launcher
    {
        return false;
    }

    match child.identity.kind {
        AgentKind::Antigravity => true,
        AgentKind::Claude | AgentKind::Codex | AgentKind::Grok => {
            parent.cwd.is_some() && parent.cwd == child.cwd
        }
    }
}

fn logical_agent_process_counts(
    processes: &[AgentProcessObservation],
) -> (
    std::collections::HashMap<PathBuf, u32>,
    std::collections::HashMap<PathBuf, u32>,
    std::collections::HashMap<PathBuf, u32>,
    std::collections::HashMap<PathBuf, u32>,
) {
    let by_pid = processes
        .iter()
        .map(|process| (process.pid, &process.node))
        .collect::<std::collections::HashMap<_, _>>();
    let mut claude_cwd_counts = std::collections::HashMap::new();
    let mut codex_cwd_counts = std::collections::HashMap::new();
    let mut antigravity_cwd_counts = std::collections::HashMap::new();
    let mut grok_cwd_counts = std::collections::HashMap::new();

    for process in processes {
        let belongs_to_parent = process
            .parent
            .and_then(|parent| by_pid.get(&parent))
            .is_some_and(|parent| same_logical_agent_invocation(parent, &process.node));
        if belongs_to_parent {
            continue;
        }

        match (process.node.identity.kind, &process.node.cwd) {
            (AgentKind::Claude, Some(cwd)) => {
                *claude_cwd_counts.entry(cwd.clone()).or_default() += 1;
            }
            (AgentKind::Codex, Some(cwd)) => {
                *codex_cwd_counts.entry(cwd.clone()).or_default() += 1;
            }
            (AgentKind::Antigravity, Some(cwd)) => {
                *antigravity_cwd_counts.entry(cwd.clone()).or_default() += 1;
            }
            (AgentKind::Grok, Some(cwd)) => {
                *grok_cwd_counts.entry(cwd.clone()).or_default() += 1;
            }
            (
                AgentKind::Claude | AgentKind::Codex | AgentKind::Antigravity | AgentKind::Grok,
                None,
            ) => {}
        }
    }

    (
        claude_cwd_counts,
        codex_cwd_counts,
        antigravity_cwd_counts,
        grok_cwd_counts,
    )
}

fn codex_resume_id_from_process(proc: &sysinfo::Process) -> Option<String> {
    let args = proc
        .cmd()
        .iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    codex_resume_id_from_args(&args)
}

fn codex_resume_requested_from_process(proc: &sysinfo::Process) -> bool {
    let args = proc
        .cmd()
        .iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    codex_resume_requested_from_args(&args)
}

fn claude_resume_id_from_process(proc: &sysinfo::Process) -> Option<String> {
    let args = proc
        .cmd()
        .iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    claude_resume_id_from_args(&args)
}

fn grok_transcript_id_from_process(proc: &sysinfo::Process) -> Option<String> {
    let args = proc
        .cmd()
        .iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    grok_transcript_id_from_args(&args)
}

fn grok_transcript_id_from_args(args: &[String]) -> Option<String> {
    let start = args.iter().position(|arg| basename_matches(arg, "grok"))? + 1;
    let option_args = args[start..]
        .iter()
        .take_while(|arg| {
            !matches!(arg.as_str(), "--" | "-p" | "--single") && !arg.starts_with("--single=")
        })
        .collect::<Vec<_>>();
    if option_args
        .iter()
        .any(|arg| arg.as_str() == "--fork-session")
    {
        return None;
    }

    // `--continue` and `--resume <title>` are cwd-scoped guesses; recency
    // pairing handles those only when this cwd has one grok. `--session-id`
    // names the new conversation this process will write, so it is a pin.
    option_args.iter().enumerate().find_map(|(index, arg)| {
        let arg = arg.as_str();
        let candidate = if matches!(arg, "--resume" | "-r" | "--session-id" | "-s") {
            option_args.get(index + 1).map(|value| value.as_str())
        } else {
            arg.strip_prefix("--resume=")
                .or_else(|| arg.strip_prefix("--session-id="))
                .or_else(|| arg.strip_prefix("-r").filter(|value| !value.is_empty()))
                .or_else(|| arg.strip_prefix("-s").filter(|value| !value.is_empty()))
        };
        candidate
            .filter(|id| is_uuid_v4_shape(id))
            .map(str::to_string)
    })
}

/// Grok's own registry of live interactive sessions, kept beside the
/// `sessions/` tree: `{session_id, pid, cwd, opened_at}` rows written on
/// boot and pruned on clean exit.
const GROK_ACTIVE_SESSIONS_FILE: &str = "active_sessions.json";
const GROK_ACTIVE_SESSIONS_MAX_BYTES: u64 = 1024 * 1024;

/// How many sibling conversations one dashboard host contributes to a badge.
/// A corrupt manifest must not turn one poll into an unbounded transcript walk.
const DASHBOARD_SESSION_LIMIT: usize = 32;

/// The session id grok's `active_sessions.json` manifest declares for a live
/// grok process. This pins the conversation even when several groks share one
/// cwd and no `--resume` / `--session-id` argument names it — the case where
/// recency pairing must give up.
///
/// Rows outlive the processes that wrote them, because grok does not reliably
/// prune the manifest on exit. A row therefore only describes this process
/// when it names this cwd *and* was opened no earlier than the process
/// started; without the second check a recycled pid would inherit a dead
/// session's conversation and pin the tab to the wrong transcript. A row
/// missing `opened_at` cannot clear that bar and is skipped, which costs at
/// worst the pairing we would not have had anyway.
fn grok_manifest_transcript_id(
    sessions_root: Option<&Path>,
    pid: u32,
    cwd: &Path,
    process_start: SystemTime,
) -> Option<String> {
    grok_manifest_session_ids(sessions_root, pid, cwd, process_start)
        .into_iter()
        .next()
}

/// Every manifest row this live grok process owns, newest append first.
///
/// One pager can host several top-level conversations. The resume pin stays
/// the newest row; a dashboard badge has to classify the others too. The
/// same pid, cwd, and `opened_at` filters apply, so a recycled pid still
/// cannot inherit a dead session.
fn grok_manifest_session_ids(
    sessions_root: Option<&Path>,
    pid: u32,
    cwd: &Path,
    process_start: SystemTime,
) -> Vec<String> {
    let Some(sessions_root) = sessions_root else {
        return Vec::new();
    };
    let Some(manifest_dir) = sessions_root.parent() else {
        return Vec::new();
    };
    let manifest = manifest_dir.join(GROK_ACTIVE_SESSIONS_FILE);
    let Ok(meta) = std::fs::symlink_metadata(&manifest) else {
        return Vec::new();
    };
    if !meta.is_file() || meta.len() > GROK_ACTIVE_SESSIONS_MAX_BYTES {
        return Vec::new();
    }
    let Ok(bytes) = std::fs::read(&manifest) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return Vec::new();
    };
    let Some(entries) = value.as_array() else {
        return Vec::new();
    };
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    // Later rows are newer appends; walk backwards so the freshest claim on a
    // pid stays the resume pin.
    for entry in entries.iter().rev() {
        if ids.len() >= DASHBOARD_SESSION_LIMIT {
            break;
        }
        if entry.get("pid").and_then(serde_json::Value::as_u64) != Some(u64::from(pid)) {
            continue;
        }
        let Some(row_cwd) = entry.get("cwd").and_then(serde_json::Value::as_str) else {
            continue;
        };
        if Path::new(row_cwd) != cwd {
            continue;
        }
        let Some(opened_at) = entry.get("opened_at").and_then(serde_json::Value::as_str) else {
            continue;
        };
        if !grok_row_opened_after(opened_at, process_start) {
            continue;
        }
        let Some(session_id) = entry
            .get("session_id")
            .and_then(serde_json::Value::as_str)
            .filter(|id| is_uuid_v4_shape(id))
        else {
            continue;
        };
        let session_id = session_id.to_string();
        if seen.insert(session_id.clone()) {
            ids.push(session_id);
        }
    }
    ids
}

/// Manifest rows for the grok process at `pid`, from the user grok home.
pub fn grok_live_manifest_session_ids(
    pid: u32,
    cwd: &Path,
    process_start: SystemTime,
) -> Vec<String> {
    grok_manifest_session_ids(grok_sessions_root().as_deref(), pid, cwd, process_start)
}

/// True when RFC 3339 `opened_at` is at or after `process_start`. Process
/// start times arrive from the OS at second granularity, so this compares
/// whole seconds rather than rejecting a row grok wrote in the same second it
/// launched.
fn grok_row_opened_after(opened_at: &str, process_start: SystemTime) -> bool {
    let Ok(opened) = chrono::DateTime::parse_from_rfc3339(opened_at) else {
        return false;
    };
    let Ok(started) = process_start.duration_since(SystemTime::UNIX_EPOCH) else {
        return false;
    };
    opened.timestamp() >= started.as_secs() as i64
}

fn claude_resume_id_from_args(args: &[String]) -> Option<String> {
    let start = args
        .iter()
        .position(|arg| basename_matches(arg, "claude"))?
        + 1;
    let option_args = args[start..]
        .iter()
        .take_while(|arg| arg.as_str() != "--")
        .collect::<Vec<_>>();

    // Claude allocates a fresh session id for a fork. Pinning the resumed id
    // would keep Acorn attached to the source conversation instead of letting
    // the newly-created transcript become the owner.
    if option_args
        .iter()
        .any(|arg| arg.as_str() == "--fork-session")
    {
        return None;
    }

    option_args.iter().enumerate().find_map(|(index, arg)| {
        let arg = arg.as_str();
        let candidate = if matches!(arg, "--resume" | "-r") {
            option_args.get(index + 1).map(|value| value.as_str())
        } else {
            arg.strip_prefix("--resume=")
                .or_else(|| arg.strip_prefix("-r").filter(|value| !value.is_empty()))
        };
        candidate
            .filter(|id| is_uuid_v4_shape(id))
            .map(str::to_string)
    })
}

fn codex_resume_id_from_args(args: &[String]) -> Option<String> {
    let command = codex_resume_subcommand(args)?;
    let mut index = command.index + 1;
    while let Some(arg) = args.get(index).map(String::as_str) {
        if arg == "--" {
            return args
                .get(index + 1)
                .filter(|candidate| is_uuid_v4_shape(candidate))
                .cloned();
        }
        if !arg.starts_with('-') {
            return is_uuid_v4_shape(arg).then(|| arg.to_string());
        }
        index = match command.kind {
            CodexResumeKind::Interactive => codex_option_end(args, index, true),
            CodexResumeKind::Exec => {
                codex_option_end(args, index, true).or_else(|| codex_exec_option_end(args, index))
            }
        }?;
    }
    None
}

#[derive(Clone, Copy)]
enum CodexResumeKind {
    Interactive,
    Exec,
}

#[derive(Clone, Copy)]
struct CodexResumeCommand {
    index: usize,
    kind: CodexResumeKind,
}

/// Return whether `args` select Codex's interactive or non-interactive
/// `resume` subcommand.
///
/// The wrapper injects global `--enable` and `-c` options before the user's
/// arguments, and Node installations put a `codex.js` launcher after the
/// runtime executable. Parse those prefixes while failing closed at the first
/// exec prompt so later prompt text mentioning `resume` never widens owner
/// matching to historical sub-agent rollouts.
pub fn codex_resume_requested_from_args(args: &[String]) -> bool {
    codex_resume_subcommand(args).is_some()
}

fn codex_resume_subcommand(args: &[String]) -> Option<CodexResumeCommand> {
    let mut index = args.iter().position(|arg| basename_matches(arg, "codex"))? + 1;

    while let Some(arg) = args.get(index).map(String::as_str) {
        if arg == "resume" {
            return Some(CodexResumeCommand {
                index,
                kind: CodexResumeKind::Interactive,
            });
        }
        if matches!(arg, "exec" | "e") {
            return codex_exec_resume_subcommand(args, index + 1);
        }
        if arg == "--" || !arg.starts_with('-') {
            return None;
        }

        if matches!(arg, "-h" | "--help" | "-V" | "--version") {
            return None;
        }
        index = codex_option_end(args, index, false)?;
    }
    None
}

fn codex_exec_resume_subcommand(args: &[String], mut index: usize) -> Option<CodexResumeCommand> {
    while let Some(arg) = args.get(index).map(String::as_str) {
        if arg == "resume" {
            return Some(CodexResumeCommand {
                index,
                kind: CodexResumeKind::Exec,
            });
        }
        if arg == "--"
            || !arg.starts_with('-')
            || matches!(arg, "-h" | "--help" | "-V" | "--version")
        {
            return None;
        }
        index =
            codex_option_end(args, index, false).or_else(|| codex_exec_option_end(args, index))?;
    }
    None
}

fn codex_option_end(args: &[String], index: usize, after_resume: bool) -> Option<usize> {
    let arg = args.get(index)?.as_str();
    let is_flag = matches!(
        arg,
        "--strict-config"
            | "--oss"
            | "--dangerously-bypass-approvals-and-sandbox"
            | "--yolo"
            | "--dangerously-bypass-hook-trust"
            | "--search"
            | "--no-alt-screen"
    ) || (after_resume
        && matches!(arg, "--last" | "--all" | "--include-non-interactive"));
    if is_flag {
        return Some(index + 1);
    }

    const VALUE_OPTIONS: &[&str] = &[
        "-c",
        "--config",
        "--enable",
        "--disable",
        "--remote",
        "--remote-auth-token-env",
        "-i",
        "--image",
        "-m",
        "--model",
        "--local-provider",
        "-p",
        "--profile",
        "-s",
        "--sandbox",
        "-C",
        "--cd",
        "--add-dir",
        "-a",
        "--ask-for-approval",
    ];
    if VALUE_OPTIONS.contains(&arg) {
        args.get(index + 1)?;
        return Some(index + 2);
    }
    let has_attached_value = VALUE_OPTIONS.iter().any(|option| {
        option.starts_with("--")
            && arg
                .strip_prefix(option)
                .is_some_and(|suffix| suffix.starts_with('='))
    }) || ["-c", "-i", "-m", "-p", "-s", "-C", "-a"]
        .iter()
        .any(|option| arg.starts_with(option) && arg.len() > option.len());
    has_attached_value.then_some(index + 1)
}

fn codex_rollout_scope_for_mapping(
    scope: MappingScope,
    role: AgentProcessRole,
    codex_resume_requested: bool,
) -> CodexRolloutScope {
    if scope != MappingScope::SessionOwners || role != AgentProcessRole::Emit {
        CodexRolloutScope::AnyTerminal
    } else if codex_resume_requested {
        CodexRolloutScope::ResumedOwner
    } else {
        CodexRolloutScope::SessionOwner
    }
}

fn claude_projects_root() -> Option<PathBuf> {
    directories::UserDirs::new()
        .map(|d| d.home_dir().to_path_buf())
        .map(|h| h.join(".claude").join("projects"))
}

/// One background job hosted by the Claude supervisor, not by the
/// `claude agents` PTY. The roster object key is an 8-character prefix;
/// `sessionId` is the conversation uuid the transcript is named after.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClaudeRosterWorker {
    pub session_id: String,
    pub pid: u32,
    pub cwd: PathBuf,
}

const CLAUDE_ROSTER_MAX_BYTES: u64 = 1024 * 1024;

pub fn parse_claude_roster_workers(bytes: &[u8]) -> Vec<ClaudeRosterWorker> {
    if bytes.len() as u64 > CLAUDE_ROSTER_MAX_BYTES {
        return Vec::new();
    }
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return Vec::new();
    };
    let Some(workers) = value.get("workers").and_then(serde_json::Value::as_object) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for worker in workers.values() {
        let Some(session_id) = worker
            .get("sessionId")
            .and_then(serde_json::Value::as_str)
            .filter(|id| is_uuid_v4_shape(id))
        else {
            continue;
        };
        let Some(pid) = worker.get("pid").and_then(serde_json::Value::as_u64) else {
            continue;
        };
        let Ok(pid) = u32::try_from(pid) else {
            continue;
        };
        if pid == 0 {
            continue;
        }
        let Some(cwd) = worker
            .get("cwd")
            .and_then(serde_json::Value::as_str)
            .filter(|cwd| !cwd.is_empty())
        else {
            continue;
        };
        out.push(ClaudeRosterWorker {
            session_id: session_id.to_string(),
            pid,
            cwd: PathBuf::from(cwd),
        });
    }
    out
}

/// Workers currently listed in `~/.claude/daemon/roster.json`.
///
/// A missing or unreadable roster is empty. Callers that are looking at a
/// `claude agents` screen treat that as no background jobs.
pub fn claude_daemon_roster_workers() -> Vec<ClaudeRosterWorker> {
    let Some(home) = directories::UserDirs::new() else {
        return Vec::new();
    };
    let path = home
        .home_dir()
        .join(".claude")
        .join("daemon")
        .join("roster.json");
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
        return Vec::new();
    };
    if !meta.is_file() || meta.len() > CLAUDE_ROSTER_MAX_BYTES {
        return Vec::new();
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return Vec::new();
    };
    parse_claude_roster_workers(&bytes)
}

fn codex_sessions_root() -> Option<PathBuf> {
    codex_sessions_root_from(
        std::env::var_os("CODEX_HOME"),
        directories::UserDirs::new().map(|d| d.home_dir().to_path_buf()),
    )
}

fn codex_sessions_root_from(
    codex_home: Option<OsString>,
    home: Option<PathBuf>,
) -> Option<PathBuf> {
    codex_home
        .map(PathBuf::from)
        .or_else(|| home.map(|home| home.join(".codex")))
        .map(|p| p.join("sessions"))
}

fn grok_sessions_root() -> Option<PathBuf> {
    std::env::var_os("GROK_HOME")
        .map(PathBuf::from)
        .or_else(|| directories::UserDirs::new().map(|d| d.home_dir().join(".grok")))
        .map(|p| p.join("sessions"))
}

fn is_missing_or_illegal_path(error: &io::Error) -> bool {
    match error.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::InvalidInput | io::ErrorKind::InvalidFilename => {
            true
        }
        // Windows ERROR_INVALID_NAME (`:` / `\` in a path component).
        _ => error.raw_os_error() == Some(123),
    }
}

fn safe_is_directory(path: &Path) -> ProviderScanResult<bool> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => Ok(meta.file_type().is_dir()),
        Err(error) if is_missing_or_illegal_path(&error) => Ok(false),
        Err(error) => Err(provider_access_error(path, error)),
    }
}

fn safe_read_dir(path: &Path) -> ProviderScanResult<Option<std::fs::ReadDir>> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if is_missing_or_illegal_path(&error) => return Ok(None),
        Err(error) => return Err(provider_access_error(path, error)),
    };
    if !meta.file_type().is_dir() {
        return Ok(None);
    }
    complete_io(path, std::fs::read_dir(path)).map(Some)
}

fn safe_directory_entry_path(entry: &std::fs::DirEntry) -> ProviderScanResult<Option<PathBuf>> {
    let path = entry.path();
    Ok(complete_io(&path, entry.file_type())?
        .is_dir()
        .then_some(path))
}

fn safe_regular_file_metadata(path: &Path) -> ProviderScanResult<Option<std::fs::Metadata>> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(provider_access_error(path, error)),
    };
    Ok(meta.file_type().is_file().then_some(meta))
}

#[cfg(unix)]
fn same_file_metadata(before: &std::fs::Metadata, opened: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;

    before.dev() == opened.dev() && before.ino() == opened.ino()
}

#[cfg(not(unix))]
fn same_file_metadata(_before: &std::fs::Metadata, _opened: &std::fs::Metadata) -> bool {
    true
}

fn safe_regular_file_entry_metadata(
    entry: &std::fs::DirEntry,
) -> ProviderScanResult<Option<std::fs::Metadata>> {
    let path = entry.path();
    if !complete_io(&path, entry.file_type())?.is_file() {
        return Ok(None);
    }
    let meta = complete_io(&path, std::fs::symlink_metadata(&path))?;
    Ok(meta.file_type().is_file().then_some(meta))
}

/// Locate a Codex rollout JSONL by its transcript UUID.
///
/// Codex stores rollouts under `<sessions>/<yyyy>/<mm>/<dd>/`, while the
/// resume command only carries the trailing UUID. Modern Codex UUIDs are v7,
/// so their first 48 bits identify the rollout's timestamp; check that date
/// first and keep a small recent fallback for non-v7 or unusual layouts.
pub fn locate_codex_transcript(uuid: &str) -> Option<PathBuf> {
    locate_codex_transcript_checked(uuid).ok().flatten()
}

/// Checked form of [`locate_codex_transcript`]. Missing transcript roots and
/// UUIDs return `Ok(None)`; access failures and exhausted safety budgets remain
/// distinguishable so interactive callers do not report false absence.
pub fn locate_codex_transcript_checked(uuid: &str) -> ProviderScanResult<Option<PathBuf>> {
    let Some(root) = codex_sessions_root() else {
        return Ok(None);
    };
    locate_codex_transcript_in_checked(&root, uuid)
}

/// Open child threads of `parent` recorded in Codex's state database.
///
/// Spawn edges stay `open` after the child process exits, so this is only
/// meaningful while that parent Codex process is still alive. A missing,
/// locked, or unfamiliar database returns no children and the parent
/// status stands on its own.
pub fn codex_open_child_thread_ids(database: &Path, parent: &str) -> Vec<String> {
    if !is_uuid_v4_shape(parent) {
        return Vec::new();
    }
    let flags =
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = rusqlite::Connection::open_with_flags(database, flags) else {
        return Vec::new();
    };
    // A writer inside the live Codex process owns this file. Don't stall
    // the status poll waiting for it.
    let _ = conn.busy_timeout(Duration::from_millis(50));
    let Ok(mut stmt) = conn.prepare(
        "SELECT child_thread_id FROM thread_spawn_edges \
         WHERE parent_thread_id = ?1 AND status = 'open' LIMIT 32",
    ) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map(rusqlite::params![parent], |row| row.get::<_, String>(0)) else {
        return Vec::new();
    };
    let mut ids = Vec::new();
    for row in rows {
        if ids.len() >= DASHBOARD_SESSION_LIMIT {
            break;
        }
        let Ok(id) = row else {
            continue;
        };
        if is_uuid_v4_shape(&id) {
            ids.push(id);
        }
    }
    ids
}

/// Open child threads of `parent` in the user Codex state database.
pub fn codex_live_open_child_thread_ids(parent: &str) -> Vec<String> {
    let Some(sessions) = codex_sessions_root() else {
        return Vec::new();
    };
    let Some(codex_home) = sessions.parent() else {
        return Vec::new();
    };
    let database = codex_home.join("state_5.sqlite");
    let Ok(meta) = std::fs::symlink_metadata(&database) else {
        return Vec::new();
    };
    if !meta.is_file() {
        return Vec::new();
    }
    codex_open_child_thread_ids(&database, parent)
}

#[cfg(test)]
fn locate_codex_transcript_in(sessions_root: &Path, uuid: &str) -> Option<PathBuf> {
    locate_codex_transcript_in_checked(sessions_root, uuid)
        .ok()
        .flatten()
}

fn locate_codex_transcript_in_checked(
    sessions_root: &Path,
    uuid: &str,
) -> ProviderScanResult<Option<PathBuf>> {
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    locate_codex_transcript_in_budgeted(sessions_root, uuid, &mut budget)
}

fn locate_codex_transcript_in_budgeted(
    sessions_root: &Path,
    uuid: &str,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<PathBuf>> {
    if !is_uuid_v4_shape(uuid) {
        return Ok(None);
    }

    for day_dir in codex_day_dirs_for_uuid(sessions_root, uuid) {
        if let Some(path) = find_rollout_for_uuid_budgeted(&day_dir, uuid, budget)? {
            return Ok(Some(path));
        }
    }

    let Some(years) = iter_subdirs_desc_budgeted(sessions_root, budget)? else {
        return Ok(None);
    };
    for year in years.into_iter().take(2) {
        let Some(months) = iter_subdirs_desc_budgeted(&year, budget)? else {
            continue;
        };
        for month in months.into_iter().take(2) {
            let Some(days) = iter_subdirs_desc_budgeted(&month, budget)? else {
                continue;
            };
            for day in days.into_iter().take(7) {
                if let Some(path) = find_rollout_for_uuid_budgeted(&day, uuid, budget)? {
                    return Ok(Some(path));
                }
            }
        }
    }
    Ok(None)
}

#[cfg(test)]
fn find_codex_jsonl_for_uuid(
    sessions_root: Option<&Path>,
    uuid: &str,
    assigned: &HashSet<PathBuf>,
) -> Option<(PathBuf, String)> {
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    find_codex_jsonl_for_uuid_budgeted(sessions_root, uuid, assigned, &mut budget)
        .ok()
        .flatten()
}

fn find_codex_jsonl_for_uuid_budgeted(
    sessions_root: Option<&Path>,
    uuid: &str,
    assigned: &HashSet<PathBuf>,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    let Some(root) = sessions_root else {
        return Ok(None);
    };
    let Some(path) = locate_codex_transcript_in_budgeted(root, uuid, budget)? else {
        return Ok(None);
    };
    if assigned.contains(&path) {
        return Ok(None);
    }
    Ok(Some((path, uuid.to_string())))
}

fn find_claude_jsonl_for_uuid_budgeted(
    cwd: &Path,
    projects_root: Option<&Path>,
    uuid: &str,
    assigned: &HashSet<PathBuf>,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    let Some(root) = projects_root else {
        return Ok(None);
    };
    if !safe_is_directory(root)? {
        return Ok(None);
    }
    if !is_uuid_v4_shape(uuid) {
        return Ok(None);
    }
    let filename = format!("{uuid}.jsonl");
    let slug_dir = root.join(slug_for_cwd(cwd));
    if safe_is_directory(&slug_dir)? {
        let slug_path = slug_dir.join(&filename);
        if claude_uuid_path_matches_cwd_budgeted(&slug_path, cwd, assigned, budget)? {
            return Ok(Some((slug_path, uuid.to_string())));
        }
    }

    let Some(projects) = safe_read_dir(root)? else {
        return Ok(None);
    };
    for raw_project in projects {
        budget.charge_directory_entry()?;
        let project = complete_io(root, raw_project)?;
        let Some(project_dir) = safe_directory_entry_path(&project)? else {
            continue;
        };
        let path = project_dir.join(&filename);
        if claude_uuid_path_matches_cwd_budgeted(&path, cwd, assigned, budget)? {
            return Ok(Some((path, uuid.to_string())));
        }
    }
    Ok(None)
}

/// Claude JSONL whose session id is `uuid` and whose cwd metadata matches
/// `cwd`. The slug directory is tried first, then the other project dirs,
/// same as resume lookup.
pub fn locate_claude_session_transcript(cwd: &Path, uuid: &str) -> Option<PathBuf> {
    let root = claude_projects_root()?;
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    find_claude_jsonl_for_uuid_budgeted(cwd, Some(&root), uuid, &HashSet::new(), &mut budget)
        .ok()
        .flatten()
        .map(|(path, _)| path)
}

/// True when an explicit resume may attach a transcript that records
/// `transcript_cwd`.
///
/// The shell cwd and the recorded cwd match for a normal resume. They
/// diverge when History starts the shell at the main checkout because the
/// conversation's worktree directory was missing: the provider keeps the
/// worktree path. That path is accepted only when this repository still
/// registers it as a linked worktree. Recency pairing does not use this
/// helper, so a guess cannot cross into another checkout.
fn explicit_resume_cwd_matches(process_cwd: &Path, transcript_cwd: &Path) -> bool {
    process_cwd == transcript_cwd || same_repository_linked_worktree(process_cwd, transcript_cwd)
}

/// True when `transcript_cwd` is a linked worktree registered on the
/// repository that contains `process_cwd`.
///
/// The registration is read from the process repository's common dir.
/// A transcript path is only compared against those recorded roots, so a
/// cwd from another project cannot satisfy the check by claiming this repo.
fn same_repository_linked_worktree(process_cwd: &Path, transcript_cwd: &Path) -> bool {
    if transcript_cwd.as_os_str().is_empty() {
        return false;
    }
    let Some(common) = git_common_dir(process_cwd) else {
        return false;
    };
    let Ok(meta) = std::fs::symlink_metadata(&common) else {
        return false;
    };
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return false;
    }
    let Ok(entries) = std::fs::read_dir(common.join("worktrees")) else {
        return false;
    };
    // Pairing runs on the live scan. Stop after a bounded number of
    // registrations so a huge worktrees directory cannot stall it.
    for (index, entry) in entries.enumerate() {
        if index >= MAX_LINKED_WORKTREE_REGISTRATIONS {
            break;
        }
        let Ok(entry) = entry else {
            continue;
        };
        let Some(recorded) = read_worktree_gitdir(&entry.path().join("gitdir")) else {
            continue;
        };
        let Some(root) = recorded.parent() else {
            continue;
        };
        if resume_paths_match(root, transcript_cwd) {
            return true;
        }
    }
    false
}

const MAX_LINKED_WORKTREE_REGISTRATIONS: usize = 256;
const GIT_METADATA_MAX_BYTES: u64 = 4_096;

fn read_worktree_gitdir(path: &Path) -> Option<PathBuf> {
    let text = read_bounded_metadata_text(path)?;
    let recorded = PathBuf::from(text.trim());
    if recorded.as_os_str().is_empty() {
        return None;
    }
    let recorded = if recorded.is_absolute() {
        recorded
    } else {
        path.parent()?.join(recorded)
    };
    Some(lexical_normalize(&recorded))
}

/// True when `left` and `right` are the same directory, or checkouts that
/// share one git common dir. A linked worktree and its main checkout are
/// one repository for dashboard scope; two unrelated repos are not, even
/// when a supervisor hosts jobs from both.
pub fn shares_git_common_dir(left: &Path, right: &Path) -> bool {
    if left.as_os_str().is_empty() || right.as_os_str().is_empty() {
        return false;
    }
    if left == right {
        return true;
    }
    match (git_common_dir(left), git_common_dir(right)) {
        (Some(left_common), Some(right_common)) => left_common == right_common,
        _ => false,
    }
}

fn git_common_dir(start: &Path) -> Option<PathBuf> {
    let mut current = start.to_path_buf();
    for _ in 0..64 {
        let marker = current.join(".git");
        match std::fs::symlink_metadata(&marker) {
            Ok(meta) if meta.file_type().is_symlink() => {}
            Ok(meta) if meta.is_dir() => return Some(marker),
            Ok(meta) if meta.is_file() => return worktree_common_dir(&current, &marker),
            _ => {}
        }
        if !current.pop() {
            break;
        }
    }
    None
}

fn worktree_common_dir(checkout: &Path, git_file: &Path) -> Option<PathBuf> {
    let text = read_bounded_metadata_text(git_file)?;
    let gitdir = text.trim().strip_prefix("gitdir:")?.trim();
    if gitdir.is_empty() {
        return None;
    }
    let gitdir = PathBuf::from(gitdir);
    let gitdir = if gitdir.is_absolute() {
        gitdir
    } else {
        checkout.join(gitdir)
    };
    let gitdir = lexical_normalize(&gitdir);
    let common = match read_bounded_metadata_text(&gitdir.join("commondir")) {
        Some(text) => {
            let relative = PathBuf::from(text.trim());
            if relative.as_os_str().is_empty() {
                return None;
            }
            if relative.is_absolute() {
                relative
            } else {
                gitdir.join(relative)
            }
        }
        None => gitdir.parent()?.parent()?.to_path_buf(),
    };
    Some(lexical_normalize(&common))
}

fn read_bounded_metadata_text(path: &Path) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() || meta.len() > GIT_METADATA_MAX_BYTES {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    if text.len() as u64 > GIT_METADATA_MAX_BYTES {
        return None;
    }
    Some(text)
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn resume_paths_match(left: &Path, right: &Path) -> bool {
    if left == right || acorn_paths::same_cwd(left, right) {
        return true;
    }
    match (std::fs::canonicalize(left), std::fs::canonicalize(right)) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

fn claude_uuid_path_matches_cwd_budgeted(
    path: &Path,
    cwd: &Path,
    assigned: &HashSet<PathBuf>,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<bool> {
    if assigned.contains(path) {
        return Ok(false);
    }
    budget.charge_candidate()?;
    if safe_regular_file_metadata(path)?.is_none() {
        return Ok(false);
    }
    Ok(read_agent_transcript_cwd_budgeted(path, budget)?
        .map(|transcript_cwd| explicit_resume_cwd_matches(cwd, &transcript_cwd))
        .unwrap_or(true))
}

fn codex_day_dirs_for_uuid(sessions_root: &Path, uuid: &str) -> Vec<PathBuf> {
    let Some(ms) = uuid_v7_unix_millis(uuid) else {
        return Vec::new();
    };
    let Ok(ms) = i64::try_from(ms) else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    if let Some(dt) = Local.timestamp_millis_opt(ms).single() {
        dirs.push(codex_day_dir(
            sessions_root,
            dt.year(),
            dt.month(),
            dt.day(),
        ));
    }
    if let Some(dt) = Utc.timestamp_millis_opt(ms).single() {
        let utc = codex_day_dir(sessions_root, dt.year(), dt.month(), dt.day());
        if !dirs.iter().any(|existing| existing == &utc) {
            dirs.push(utc);
        }
    }
    dirs
}

fn codex_day_dir(root: &Path, year: i32, month: u32, day: u32) -> PathBuf {
    root.join(format!("{year:04}"))
        .join(format!("{month:02}"))
        .join(format!("{day:02}"))
}

fn uuid_v7_unix_millis(uuid: &str) -> Option<u64> {
    let mut compact = String::with_capacity(32);
    for ch in uuid.chars() {
        if ch != '-' {
            compact.push(ch);
        }
    }
    if compact.len() != 32 || compact.as_bytes().get(12).copied() != Some(b'7') {
        return None;
    }
    u64::from_str_radix(&compact[..12], 16).ok()
}

fn find_rollout_for_uuid_budgeted(
    day_dir: &Path,
    uuid: &str,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<PathBuf>> {
    let suffix = format!("{uuid}.jsonl");
    let Some(entries) = safe_read_dir(day_dir)? else {
        return Ok(None);
    };
    for raw_entry in entries {
        budget.charge_directory_entry()?;
        let entry = complete_io(day_dir, raw_entry)?;
        let path = entry.path();
        let Some(filename) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !filename.starts_with("rollout-") || !filename.ends_with(&suffix) {
            continue;
        }
        budget.charge_candidate()?;
        if safe_regular_file_entry_metadata(&entry)?.is_some() {
            return Ok(Some(path));
        }
    }
    Ok(None)
}

fn google_agent_storage_root() -> Option<PathBuf> {
    std::env::var_os("ANTIGRAVITY_DIR")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("GEMINI_DIR").map(PathBuf::from))
        .or_else(|| directories::UserDirs::new().map(|d| d.home_dir().join(".gemini")))
}

fn antigravity_brain_roots_checked() -> ProviderScanResult<Vec<PathBuf>> {
    let Some(root) = google_agent_storage_root() else {
        return Ok(Vec::new());
    };
    let mut roots = Vec::new();
    for profile in ["antigravity", "antigravity-ide", "antigravity-cli"] {
        let path = root.join(profile).join("brain");
        if safe_is_directory(&path)? {
            roots.push(path);
        }
    }
    Ok(roots)
}

pub fn locate_antigravity_transcript(uuid: &str) -> Option<PathBuf> {
    locate_antigravity_transcript_checked(uuid).ok().flatten()
}

/// Checked form of [`locate_antigravity_transcript`].
pub fn locate_antigravity_transcript_checked(uuid: &str) -> ProviderScanResult<Option<PathBuf>> {
    locate_antigravity_transcript_in_checked(&antigravity_brain_roots_checked()?, uuid)
}

#[cfg(test)]
fn locate_antigravity_transcript_in(brain_roots: &[PathBuf], uuid: &str) -> Option<PathBuf> {
    locate_antigravity_transcript_in_checked(brain_roots, uuid)
        .ok()
        .flatten()
}

fn locate_antigravity_transcript_in_checked(
    brain_roots: &[PathBuf],
    uuid: &str,
) -> ProviderScanResult<Option<PathBuf>> {
    if !is_uuid_v4_shape(uuid) {
        return Ok(None);
    }
    for root in brain_roots {
        let session_dir = root.join(uuid);
        let path = session_dir
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        if safe_antigravity_transcript_path(&session_dir, &path)?
            && antigravity_uuid_from_transcript_path(&path).as_deref() == Some(uuid)
        {
            return Ok(Some(path));
        }
    }
    Ok(None)
}

#[cfg(test)]
fn load_antigravity_owner_cursors(
    storage_root: Option<&Path>,
) -> std::collections::HashMap<String, String> {
    load_antigravity_owner_cursors_checked(storage_root).unwrap_or_default()
}

fn load_antigravity_owner_cursors_checked(
    storage_root: Option<&Path>,
) -> ProviderScanResult<std::collections::HashMap<String, String>> {
    use std::io::Read;

    let Some(storage_root) = storage_root else {
        return Ok(std::collections::HashMap::new());
    };
    let path = storage_root
        .join("antigravity-cli")
        .join("cache")
        .join("last_conversations.json");
    let Some(before) = safe_regular_file_metadata(&path)? else {
        return Ok(std::collections::HashMap::new());
    };
    let max_bytes = PROVIDER_SCAN_LIMITS.head_bytes as u64;
    if before.len() > max_bytes {
        return Err(ProviderScanError::LimitExceeded);
    }
    let file = complete_io(&path, std::fs::File::open(&path))?;
    let opened = complete_io(&path, file.metadata())?;
    if !opened.is_file() || opened.len() > max_bytes || !same_file_metadata(&before, &opened) {
        return Err(ProviderScanError::LimitExceeded);
    }

    let mut bytes = Vec::with_capacity(opened.len() as usize);
    complete_io(
        &path,
        file.take(max_bytes.saturating_add(1))
            .read_to_end(&mut bytes),
    )?;
    if bytes.len() as u64 > max_bytes {
        return Err(ProviderScanError::LimitExceeded);
    }
    Ok(serde_json::from_slice(&bytes).unwrap_or_default())
}

fn antigravity_owner_cursor_id(
    cursors: &std::collections::HashMap<String, String>,
    cwd: &Path,
) -> Option<String> {
    let simplified = acorn_paths::agent_cwd(cwd);
    for key in [cwd.to_str()?, simplified.to_str()?] {
        if let Some(id) = cursors.get(key).filter(|id| is_uuid_v4_shape(id)) {
            return Some(id.clone());
        }
    }
    None
}

/// Resolve the JSONL transcript a `claude` process is currently writing
/// in the given cwd. Claude normally buckets transcripts by slugified cwd,
/// but the metadata fallback keeps pairing stable when that slug differs.
#[cfg(test)]
fn find_recent_claude_jsonl(
    cwd: &Path,
    projects_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
) -> Option<(PathBuf, String)> {
    find_recent_claude_jsonl_with_limits(
        cwd,
        projects_root,
        recency_cutoff,
        process_start,
        now,
        allow_rotation,
        assigned,
        PROVIDER_SCAN_LIMITS,
    )
}

#[allow(clippy::too_many_arguments)]
#[cfg(test)]
fn find_recent_claude_jsonl_with_limits(
    cwd: &Path,
    projects_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
    limits: ProviderScanLimits,
) -> Option<(PathBuf, String)> {
    let mut budget = ProviderScanBudget::new(limits);
    find_recent_claude_jsonl_budgeted(
        cwd,
        projects_root,
        recency_cutoff,
        process_start,
        now,
        allow_rotation,
        assigned,
        &mut budget,
    )
    .ok()
    .flatten()
}

#[allow(clippy::too_many_arguments)]
fn find_recent_claude_jsonl_budgeted(
    cwd: &Path,
    projects_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    let Some(root) = projects_root else {
        return Ok(None);
    };
    if !safe_is_directory(root)? {
        return Ok(None);
    }
    let slug_dir = root.join(slug_for_cwd(cwd));
    if let Some(candidate) = pick_newest_unassigned_jsonl_budgeted(
        &slug_dir,
        recency_cutoff,
        process_start,
        now,
        allow_rotation,
        assigned,
        budget,
    )? {
        return Ok(Some(candidate));
    }
    find_recent_claude_jsonl_by_cwd_budgeted(
        cwd,
        root,
        recency_cutoff,
        process_start,
        now,
        allow_rotation,
        assigned,
        budget,
    )
}

#[allow(clippy::too_many_arguments)]
fn find_recent_claude_jsonl_by_cwd_budgeted(
    cwd: &Path,
    projects_root: &Path,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    let mut candidates: Vec<TranscriptCandidate> = Vec::new();
    let Some(projects) = safe_read_dir(projects_root)? else {
        return Ok(None);
    };
    for raw_project in projects {
        budget.charge_directory_entry()?;
        let project = complete_io(projects_root, raw_project)?;
        let Some(dir) = safe_directory_entry_path(&project)? else {
            continue;
        };
        let Some(entries) = safe_read_dir(&dir)? else {
            continue;
        };
        for raw_entry in entries {
            budget.charge_directory_entry()?;
            let entry = complete_io(&dir, raw_entry)?;
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            if assigned.contains(&path) {
                continue;
            }
            budget.charge_candidate()?;
            let Some(meta) = safe_regular_file_entry_metadata(&entry)? else {
                continue;
            };
            let mtime = complete_io(&path, meta.modified())?;
            if mtime < recency_cutoff || mtime < process_start {
                continue;
            }
            let Some(transcript_cwd) = read_agent_transcript_cwd_budgeted(&path, budget)? else {
                continue;
            };
            if transcript_cwd != cwd {
                continue;
            }
            let Some(uuid) = extract_uuid_from_path(&path) else {
                continue;
            };
            let birth = meta.created().unwrap_or(mtime);
            candidates.push(TranscriptCandidate {
                path,
                birth,
                mtime,
                uuid,
            });
        }
    }
    Ok(pick_anchor_or_rotate(
        candidates,
        process_start,
        now,
        allow_rotation,
    ))
}

#[cfg(test)]
fn find_recent_codex_jsonl(
    cwd: &Path,
    sessions_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
) -> Option<(PathBuf, String)> {
    find_recent_codex_jsonl_with_limits(
        cwd,
        sessions_root,
        recency_cutoff,
        process_start,
        now,
        allow_rotation,
        assigned,
        PROVIDER_SCAN_LIMITS,
    )
}

#[cfg(test)]
fn find_recent_codex_owner_jsonl(
    cwd: &Path,
    sessions_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
) -> Option<(PathBuf, String)> {
    find_recent_codex_jsonl_with_scope(
        cwd,
        sessions_root,
        recency_cutoff,
        process_start,
        now,
        allow_rotation,
        assigned,
        CodexRolloutScope::SessionOwner,
    )
}

#[cfg(test)]
fn find_recent_resumed_codex_jsonl(
    cwd: &Path,
    sessions_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
) -> Option<(PathBuf, String)> {
    find_recent_codex_jsonl_with_scope(
        cwd,
        sessions_root,
        recency_cutoff,
        process_start,
        now,
        allow_rotation,
        assigned,
        CodexRolloutScope::ResumedOwner,
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn find_recent_codex_jsonl_with_limits(
    cwd: &Path,
    sessions_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
    limits: ProviderScanLimits,
) -> Option<(PathBuf, String)> {
    let mut budget = ProviderScanBudget::new(limits);
    find_recent_codex_jsonl_budgeted(
        cwd,
        sessions_root,
        recency_cutoff,
        process_start,
        now,
        allow_rotation,
        assigned,
        CodexRolloutScope::AnyTerminal,
        &mut budget,
    )
    .ok()
    .flatten()
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn find_recent_codex_jsonl_with_scope(
    cwd: &Path,
    sessions_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
    scope: CodexRolloutScope,
) -> Option<(PathBuf, String)> {
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    find_recent_codex_jsonl_budgeted(
        cwd,
        sessions_root,
        recency_cutoff,
        process_start,
        now,
        allow_rotation,
        assigned,
        scope,
        &mut budget,
    )
    .ok()
    .flatten()
}

fn codex_day_dirs_for_scope_budgeted(
    root: &Path,
    scope: CodexRolloutScope,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Vec<PathBuf>> {
    if scope != CodexRolloutScope::ResumedOwner {
        let Some(year) = newest_subdir_budgeted(root, budget)? else {
            return Ok(Vec::new());
        };
        let Some(month) = newest_subdir_budgeted(&year, budget)? else {
            return Ok(Vec::new());
        };
        let Some(day) = newest_subdir_budgeted(&month, budget)? else {
            return Ok(Vec::new());
        };
        return Ok(vec![day]);
    }

    // A picker, --last, or named resume can reopen a rollout stored under any
    // historical date. Its file mtime becomes current without changing the
    // containing directory, so the resume-only path must inspect every date
    // directory and let the normal mtime/process-start filters discard cold
    // files. New-session scans stay on the newest day above.
    let mut days = Vec::new();
    let Some(years) = iter_subdirs_desc_budgeted(root, budget)? else {
        return Ok(days);
    };
    for year in years {
        let Some(months) = iter_subdirs_desc_budgeted(&year, budget)? else {
            continue;
        };
        for month in months {
            if let Some(month_days) = iter_subdirs_desc_budgeted(&month, budget)? {
                days.extend(month_days);
            }
        }
    }
    Ok(days)
}

#[allow(clippy::too_many_arguments)]
fn find_recent_codex_jsonl_budgeted(
    cwd: &Path,
    sessions_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
    scope: CodexRolloutScope,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    // Codex rollouts live under <root>/<year>/<month>/<day>/. The filename
    // does not encode the cwd, so inspect each bounded candidate head.
    // Resume scans include historical dates because reopening a rollout
    // updates the file rather than its parent directory.
    let Some(root) = sessions_root else {
        return Ok(None);
    };
    let mut candidates: Vec<TranscriptCandidate> = Vec::new();
    for day_dir in codex_day_dirs_for_scope_budgeted(root, scope, budget)? {
        let Some(entries) = safe_read_dir(&day_dir)? else {
            continue;
        };
        for raw_entry in entries {
            budget.charge_directory_entry()?;
            let entry = complete_io(&day_dir, raw_entry)?;
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            if assigned.contains(&path) {
                continue;
            }
            budget.charge_candidate()?;
            let Some(meta) = safe_regular_file_entry_metadata(&entry)? else {
                continue;
            };
            let mtime = complete_io(&path, meta.modified())?;
            if mtime < recency_cutoff || mtime < process_start {
                continue;
            }
            let Some(uuid) = extract_uuid_from_path(&path) else {
                continue;
            };
            let Some(head) = read_codex_rollout_head_budgeted(&path, budget)? else {
                continue;
            };
            if !acorn_paths::same_cwd(&head.cwd, cwd) || !head.is_writer_for_scope(scope) {
                continue;
            }
            let birth = meta.created().unwrap_or(mtime);
            candidates.push(TranscriptCandidate {
                path,
                birth,
                mtime,
                uuid,
            });
        }
    }
    if scope == CodexRolloutScope::ResumedOwner {
        retain_resumed_codex_roots(&mut candidates, root, process_start, budget)?;
    }
    Ok(pick_anchor_or_rotate(
        candidates,
        process_start,
        now,
        allow_rotation,
    ))
}

#[cfg(test)]
fn find_completed_codex_jsonl(
    cwd: &Path,
    sessions_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
) -> Option<(PathBuf, String)> {
    find_completed_codex_jsonl_with_scope(
        cwd,
        sessions_root,
        recency_cutoff,
        process_start,
        CodexRolloutScope::SessionOwner,
    )
}

#[cfg(test)]
fn find_completed_resumed_codex_jsonl(
    cwd: &Path,
    sessions_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
) -> Option<(PathBuf, String)> {
    find_completed_codex_jsonl_with_scope(
        cwd,
        sessions_root,
        recency_cutoff,
        process_start,
        CodexRolloutScope::ResumedOwner,
    )
}

#[cfg(test)]
fn find_completed_codex_jsonl_with_scope(
    cwd: &Path,
    sessions_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    scope: CodexRolloutScope,
) -> Option<(PathBuf, String)> {
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    find_completed_codex_jsonl_budgeted(
        cwd,
        sessions_root,
        recency_cutoff,
        process_start,
        scope,
        &mut budget,
    )
    .ok()
    .flatten()
}

fn find_completed_codex_jsonl_budgeted(
    cwd: &Path,
    sessions_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    scope: CodexRolloutScope,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    let Some(root) = sessions_root else {
        return Ok(None);
    };
    let mut candidates: Vec<TranscriptCandidate> = Vec::new();
    for day_dir in codex_day_dirs_for_scope_budgeted(root, scope, budget)? {
        let Some(entries) = safe_read_dir(&day_dir)? else {
            continue;
        };
        for raw_entry in entries {
            budget.charge_directory_entry()?;
            let entry = complete_io(&day_dir, raw_entry)?;
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            budget.charge_candidate()?;
            let Some(meta) = safe_regular_file_entry_metadata(&entry)? else {
                continue;
            };
            let mtime = complete_io(&path, meta.modified())?;
            if mtime < recency_cutoff || mtime < process_start {
                continue;
            }
            let Some(head) = read_codex_rollout_head_budgeted(&path, budget)? else {
                continue;
            };
            if !acorn_paths::same_cwd(&head.cwd, cwd) || !head.is_writer_for_scope(scope) {
                continue;
            }
            let Some(uuid) = extract_uuid_from_path(&path) else {
                continue;
            };
            let birth = meta.created().unwrap_or(mtime);
            candidates.push(TranscriptCandidate {
                path,
                birth,
                mtime,
                uuid,
            });
        }
    }
    if scope == CodexRolloutScope::ResumedOwner {
        retain_resumed_codex_roots(&mut candidates, root, process_start, budget)?;
    }
    candidates.sort_by_key(|candidate| time_distance(candidate.birth, process_start));
    if candidates.len() == 1 {
        let Some(candidate) = candidates.pop() else {
            return Ok(None);
        };
        Ok(Some((candidate.path, candidate.uuid)))
    } else {
        Ok(None)
    }
}

#[cfg(test)]
fn find_recent_antigravity_jsonl(
    brain_roots: &[PathBuf],
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    owner_cursor_id: Option<&str>,
    assigned: &HashSet<PathBuf>,
) -> Option<(PathBuf, String)> {
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    find_recent_antigravity_jsonl_budgeted(
        brain_roots,
        recency_cutoff,
        process_start,
        now,
        allow_rotation,
        owner_cursor_id,
        assigned,
        &mut budget,
    )
    .ok()
    .flatten()
}

fn find_recent_antigravity_jsonl_budgeted(
    brain_roots: &[PathBuf],
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    owner_cursor_id: Option<&str>,
    assigned: &HashSet<PathBuf>,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    let mut candidates: Vec<TranscriptCandidate> = Vec::new();
    for root in brain_roots {
        let Some(entries) = safe_read_dir(root)? else {
            continue;
        };
        for raw_entry in entries {
            budget.charge_directory_entry()?;
            let entry = complete_io(root, raw_entry)?;
            let Some(session_dir) = safe_directory_entry_path(&entry)? else {
                continue;
            };
            let Some(uuid) = session_dir.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if !is_uuid_v4_shape(uuid) {
                continue;
            }
            let path = session_dir
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            budget.charge_candidate()?;
            if assigned.contains(&path) || !safe_antigravity_transcript_path(&session_dir, &path)? {
                continue;
            }
            let Some(id) = antigravity_uuid_from_transcript_path(&path) else {
                continue;
            };
            let Some(meta) = safe_regular_file_metadata(&path)? else {
                continue;
            };
            let mtime = complete_io(&path, meta.modified())?;
            if mtime < recency_cutoff || mtime < process_start {
                continue;
            }
            let birth = meta.created().unwrap_or(mtime);
            candidates.push(TranscriptCandidate {
                path,
                birth,
                mtime,
                uuid: id,
            });
        }
    }
    Ok(pick_anchor_or_rotate_with_target(
        candidates,
        process_start,
        now,
        allow_rotation && owner_cursor_id.is_some(),
        owner_cursor_id,
    ))
}

#[cfg(test)]
fn find_completed_antigravity_jsonl(
    cwd: &Path,
    brain_roots: &[PathBuf],
    recency_cutoff: SystemTime,
    process_start: SystemTime,
) -> Option<(PathBuf, String)> {
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    find_completed_antigravity_jsonl_budgeted(
        cwd,
        brain_roots,
        recency_cutoff,
        process_start,
        &mut budget,
    )
    .ok()
    .flatten()
}

fn find_completed_antigravity_jsonl_budgeted(
    cwd: &Path,
    brain_roots: &[PathBuf],
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    let mut candidates: Vec<(PathBuf, SystemTime, String)> = Vec::new();
    for root in brain_roots {
        let Some(entries) = safe_read_dir(root)? else {
            continue;
        };
        for raw_entry in entries {
            budget.charge_directory_entry()?;
            let entry = complete_io(root, raw_entry)?;
            let Some(session_dir) = safe_directory_entry_path(&entry)? else {
                continue;
            };
            let path = session_dir
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            budget.charge_candidate()?;
            if !safe_antigravity_transcript_path(&session_dir, &path)? {
                continue;
            }
            let Some(id) = antigravity_uuid_from_transcript_path(&path) else {
                continue;
            };
            let Some(meta) = safe_regular_file_metadata(&path)? else {
                continue;
            };
            let mtime = complete_io(&path, meta.modified())?;
            if mtime < recency_cutoff || mtime < process_start {
                continue;
            }
            let Some(transcript_cwd) = read_agent_transcript_cwd_budgeted(&path, budget)? else {
                continue;
            };
            if transcript_cwd != cwd {
                continue;
            }
            let created = meta.created().unwrap_or(mtime);
            candidates.push((path, created, id));
        }
    }
    candidates.sort_by_key(|candidate| time_distance(candidate.1, process_start));
    if candidates.len() == 1 {
        let Some((path, _, id)) = candidates.pop() else {
            return Ok(None);
        };
        Ok(Some((path, id)))
    } else {
        Ok(None)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GrokSessionSummary {
    pub id: String,
    pub cwd: PathBuf,
    pub generated_title: Option<String>,
    pub session_summary: Option<String>,
    pub hidden: bool,
    pub is_subagent: bool,
}

pub fn locate_grok_transcript(uuid: &str) -> Option<PathBuf> {
    locate_grok_transcript_checked(uuid).ok().flatten()
}

/// Checked form of [`locate_grok_transcript`].
pub fn locate_grok_transcript_checked(uuid: &str) -> ProviderScanResult<Option<PathBuf>> {
    let Some(root) = grok_sessions_root() else {
        return Ok(None);
    };
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    locate_grok_transcript_in_budgeted(&root, uuid, &mut budget)
}

/// Locate a Grok transcript by UUID, preferring the cwd-encoded bucket.
///
/// Isolated worktree sessions pin grok to a unique cwd. Looking there first
/// avoids walking every cwd bucket and racing grok's live `summary.json` rewrite.
pub fn locate_grok_transcript_for_cwd_checked(
    uuid: &str,
    cwd: &Path,
) -> ProviderScanResult<Option<PathBuf>> {
    let Some(root) = grok_sessions_root() else {
        return Ok(None);
    };
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    if let Some(path) = locate_grok_transcript_for_pairing(&root, uuid, Some(cwd), &mut budget)? {
        return Ok(Some(path));
    }
    locate_grok_transcript_in_budgeted(&root, uuid, &mut budget)
}

#[cfg(test)]
fn locate_grok_transcript_in(sessions_root: &Path, uuid: &str) -> Option<PathBuf> {
    locate_grok_transcript_in_checked(sessions_root, uuid)
        .ok()
        .flatten()
}

#[cfg(test)]
fn locate_grok_transcript_in_checked(
    sessions_root: &Path,
    uuid: &str,
) -> ProviderScanResult<Option<PathBuf>> {
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    locate_grok_transcript_in_budgeted(sessions_root, uuid, &mut budget)
}

pub fn read_grok_session_summary(transcript: &Path) -> Option<GrokSessionSummary> {
    read_grok_session_summary_checked(transcript).ok().flatten()
}

const GROK_BACKGROUND_TASKS_MANIFEST: &str = "background_tasks_manifest.json";
const GROK_BACKGROUND_TASKS_MANIFEST_MAX_BYTES: u64 = 64 * 1024;

/// Live Grok *monitor* tasks are listed in a sibling
/// `background_tasks_manifest.json` when Grok writes one. Unmatched
/// `task_backgrounded` monitor events in `updates.jsonl` are an additional
/// source — Grok still returns to its prompt (and writes `turn_completed`)
/// while a monitor is in flight, and often omits the sibling file. A monitor
/// whose log is missing or older than [`RECENCY_WINDOW_SECS`] is treated as
/// dead, because `updates.jsonl` is append-only and would otherwise pin
/// Working forever. Fire-and-forget shells stay listed in the manifest after
/// the prompt returns, so only monitors keep the session from flipping to
/// WaitingForInput.
pub fn grok_has_live_background_tasks(transcript: &Path) -> bool {
    grok_live_background_task_count(transcript) > 0
        || grok_transcript_has_pending_monitors(transcript)
}

const GROK_SUBAGENTS_DIR: &str = "subagents";
const GROK_SUBAGENT_META: &str = "meta.json";
const GROK_SUBAGENT_META_MAX_BYTES: u64 = 256 * 1024;
const GROK_SUBAGENT_ENTRY_LIMIT: usize = 128;

/// Child agents write `subagents/<id>/meta.json` with `status: "running"`
/// while they are still in flight. The parent `updates.jsonl` tail is only
/// 256 KiB, so a spawn line can age out before `turn_completed`.
pub fn grok_has_running_subagents(transcript: &Path) -> bool {
    if transcript.file_name().and_then(|name| name.to_str()) != Some("updates.jsonl") {
        return false;
    }
    let Some(dir) = transcript.parent() else {
        return false;
    };
    let root = dir.join(GROK_SUBAGENTS_DIR);
    match std::fs::symlink_metadata(&root) {
        Ok(meta) if meta.file_type().is_dir() => {}
        _ => return false,
    }
    let Ok(entries) = std::fs::read_dir(&root) else {
        return false;
    };
    for (index, entry) in entries.enumerate() {
        if index >= GROK_SUBAGENT_ENTRY_LIMIT {
            break;
        }
        let Ok(entry) = entry else {
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        if grok_subagent_meta_is_running(&entry.path().join(GROK_SUBAGENT_META)) {
            return true;
        }
    }
    false
}

fn grok_subagent_meta_is_running(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(meta)
            if meta.file_type().is_file()
                && meta.len() > 0
                && meta.len() <= GROK_SUBAGENT_META_MAX_BYTES => {}
        _ => return false,
    }
    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return false;
    };
    value
        .get("status")
        .and_then(|status| status.as_str())
        .is_some_and(|status| status.eq_ignore_ascii_case("running"))
}

fn grok_live_background_task_count(transcript: &Path) -> usize {
    if transcript.file_name().and_then(|name| name.to_str()) != Some("updates.jsonl") {
        return 0;
    }
    let Some(dir) = transcript.parent() else {
        return 0;
    };
    let path = dir.join(GROK_BACKGROUND_TASKS_MANIFEST);
    match std::fs::symlink_metadata(&path) {
        Ok(meta)
            if meta.file_type().is_file()
                && meta.len() > 0
                && meta.len() <= GROK_BACKGROUND_TASKS_MANIFEST_MAX_BYTES => {}
        _ => return 0,
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return 0;
    };
    grok_background_task_count_from_json(&bytes)
}

fn grok_background_task_count_from_json(bytes: &[u8]) -> usize {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return 0;
    };
    let tasks = value
        .as_array()
        .or_else(|| value.get("tasks").and_then(|value| value.as_array()))
        .or_else(|| {
            value
                .get("background_tasks")
                .and_then(|value| value.as_array())
        })
        .or_else(|| {
            value
                .get("backgroundTasks")
                .and_then(|value| value.as_array())
        });
    tasks
        .map(|tasks| {
            tasks
                .iter()
                .filter(|task| line::grok_background_task_resumes_agent(task))
                .count()
        })
        .unwrap_or(0)
}

#[cfg(test)]
mod grok_background_task_tests {
    use super::*;

    #[test]
    fn counts_array_and_wrapped_manifest_shapes() {
        assert_eq!(
            grok_background_task_count_from_json(br#"[{"task_id":"a","kind":"monitor"}]"#),
            1
        );
        assert_eq!(
            grok_background_task_count_from_json(
                br#"{"tasks":[{"task_id":"a","kind":"monitor"},{"task_id":"b","kind":"monitor"}]}"#
            ),
            2
        );
        assert_eq!(
            grok_background_task_count_from_json(br#"[{"task_id":"a","kind":"bash"}]"#),
            0
        );
        assert_eq!(
            grok_background_task_count_from_json(
                br#"[{"task_id":"a","monitor_description":"Watch PR 699"}]"#
            ),
            1
        );
        assert_eq!(grok_background_task_count_from_json(br#"[]"#), 0);
        assert_eq!(grok_background_task_count_from_json(br#"{}"#), 0);
    }

    #[test]
    fn transcript_monitor_without_manifest_is_still_live() {
        let (transcript, _log) = write_grok_transcript_monitor(false);

        assert!(grok_has_live_background_tasks(&transcript));
        assert!(grok_transcript_has_pending_monitors(&transcript));
    }

    #[test]
    fn stale_transcript_monitor_log_is_not_live() {
        let (transcript, _log) = write_grok_transcript_monitor(true);

        assert!(!grok_has_live_background_tasks(&transcript));
        assert!(!grok_transcript_has_pending_monitors(&transcript));
    }

    #[test]
    fn completed_transcript_monitor_is_not_live() {
        let dir = std::env::temp_dir().join(format!(
            "acorn-grok-bg-done-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create grok session dir");
        let transcript = dir.join("updates.jsonl");
        std::fs::write(
            &transcript,
            concat!(
                r#"{"method":"session/update","params":{"update":{"sessionUpdate":"task_backgrounded","task_id":"task-1","kind":"monitor"}}}"#,
                "\n",
                r#"{"method":"session/update","params":{"update":{"sessionUpdate":"task_completed","task_snapshot":{"task_id":"task-1"}}}}"#,
                "\n",
                r#"{"method":"session/update","params":{"update":{"sessionUpdate":"turn_completed","prompt_id":"prompt-7"}}}"#,
                "\n",
            ),
        )
        .expect("write transcript");

        assert!(!grok_has_live_background_tasks(&transcript));
        assert!(!grok_transcript_has_pending_monitors(&transcript));
    }

    #[test]
    fn live_manifest_is_read_from_the_session_directory() {
        let dir =
            std::env::temp_dir().join(format!("acorn-grok-bg-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).expect("create grok session dir");
        let transcript = dir.join("updates.jsonl");
        std::fs::write(&transcript, "{}\n").expect("write transcript");
        std::fs::write(
            dir.join(GROK_BACKGROUND_TASKS_MANIFEST),
            r#"[{"task_id":"task-1","kind":"monitor"}]"#,
        )
        .expect("write manifest");

        assert!(grok_has_live_background_tasks(&transcript));
        assert!(!grok_has_live_background_tasks(
            &std::env::temp_dir().join("acorn-status-test.jsonl")
        ));
    }

    #[test]
    fn running_subagent_meta_is_detected_next_to_the_transcript() {
        let dir =
            std::env::temp_dir().join(format!("acorn-grok-sa-{}", uuid::Uuid::new_v4().simple()));
        let child = dir.join(GROK_SUBAGENTS_DIR).join("child-1");
        std::fs::create_dir_all(&child).expect("create subagent dir");
        let transcript = dir.join("updates.jsonl");
        std::fs::write(&transcript, "{}\n").expect("write transcript");
        std::fs::write(child.join(GROK_SUBAGENT_META), r#"{"status":"running"}"#)
            .expect("write running meta");

        assert!(grok_has_running_subagents(&transcript));

        std::fs::write(
            child.join(GROK_SUBAGENT_META),
            r#"{"status":"completed","completed_at":"t"}"#,
        )
        .expect("write completed meta");
        assert!(!grok_has_running_subagents(&transcript));
    }

    fn write_grok_transcript_monitor(stale: bool) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "acorn-grok-bg-transcript-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(dir.join("terminal")).expect("create grok session dir");
        let log = dir.join("terminal").join("monitor-call-task-1.log");
        std::fs::write(&log, "event\n").expect("write grok monitor log");
        if stale {
            let old = std::time::SystemTime::now()
                - std::time::Duration::from_secs(RECENCY_WINDOW_SECS + 3600);
            let file = std::fs::File::options()
                .write(true)
                .open(&log)
                .expect("open grok monitor log");
            file.set_times(std::fs::FileTimes::new().set_modified(old))
                .expect("stale grok monitor mtime");
        }
        let log_json = serde_json::to_string(&log.to_string_lossy().as_ref()).expect("json path");
        let transcript = dir.join("updates.jsonl");
        let backgrounded = format!(
            r#"{{"method":"session/update","params":{{"update":{{"sessionUpdate":"task_backgrounded","task_id":"task-1","monitor_description":"Watch PR 699","output_file":{log_json}}}}}}}"#
        );
        std::fs::write(
            &transcript,
            format!(
                "{backgrounded}\n{}\n",
                r#"{"method":"session/update","params":{"update":{"sessionUpdate":"turn_completed","prompt_id":"prompt-7"}}}"#
            ),
        )
        .expect("write transcript");
        (transcript, log)
    }
}

/// Checked form of [`read_grok_session_summary`].
pub fn read_grok_session_summary_checked(
    transcript: &Path,
) -> ProviderScanResult<Option<GrokSessionSummary>> {
    if transcript.file_name().and_then(|name| name.to_str()) != Some("updates.jsonl")
        || safe_regular_file_metadata(transcript)?.is_none()
    {
        return Ok(None);
    }
    let Some(session_dir) = transcript.parent() else {
        return Ok(None);
    };
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    read_grok_session_summary_budgeted(session_dir, &mut budget)
}

fn locate_grok_transcript_in_budgeted(
    sessions_root: &Path,
    uuid: &str,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<PathBuf>> {
    if !is_uuid_v4_shape(uuid) {
        return Ok(None);
    }
    let Some(cwd_buckets) = safe_read_dir(sessions_root)? else {
        return Ok(None);
    };
    for raw_bucket in cwd_buckets {
        budget.charge_directory_entry()?;
        let bucket = complete_io(sessions_root, raw_bucket)?;
        let Some(bucket_dir) = safe_directory_entry_path(&bucket)? else {
            continue;
        };
        let session_dir = bucket_dir.join(uuid);
        if !safe_is_directory(&session_dir)? {
            continue;
        }
        let updates = session_dir.join("updates.jsonl");
        budget.charge_candidate()?;
        if safe_regular_file_metadata(&updates)?.is_none() {
            continue;
        }
        if let Some(path) =
            grok_visible_transcript(&session_dir, uuid, None, true, updates, budget)?
        {
            return Ok(Some(path));
        }
    }
    Ok(None)
}

fn find_grok_jsonl_for_uuid_budgeted(
    sessions_root: Option<&Path>,
    uuid: &str,
    cwd: Option<&Path>,
    assigned: &HashSet<PathBuf>,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    let Some(root) = sessions_root else {
        return Ok(None);
    };
    let Some(path) = locate_grok_transcript_for_pairing(root, uuid, cwd, budget)? else {
        return Ok(None);
    };
    if assigned.contains(&path) {
        return Ok(None);
    }
    Ok(Some((path, uuid.to_string())))
}

fn locate_grok_transcript_for_pairing(
    root: &Path,
    uuid: &str,
    cwd: Option<&Path>,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<PathBuf>> {
    let Some(cwd) = cwd else {
        return locate_grok_transcript_in_budgeted(root, uuid, budget);
    };
    if !is_uuid_v4_shape(uuid) {
        return Ok(None);
    }
    let bucket_dir = root.join(grok_cwd_bucket(cwd));
    if let Some(path) = grok_uuid_in_bucket(&bucket_dir, uuid, cwd, true, budget)? {
        return Ok(Some(path));
    }
    locate_grok_transcript_matching_cwd(root, uuid, cwd, budget)
}

fn grok_uuid_in_bucket(
    bucket_dir: &Path,
    uuid: &str,
    cwd: &Path,
    allow_unreadable_summary: bool,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<PathBuf>> {
    let session_dir = bucket_dir.join(uuid);
    if !safe_is_directory(&session_dir)? {
        return Ok(None);
    }
    let updates = session_dir.join("updates.jsonl");
    budget.charge_candidate()?;
    if safe_regular_file_metadata(&updates)?.is_none() {
        return Ok(None);
    }
    grok_visible_transcript(
        &session_dir,
        uuid,
        Some(cwd),
        allow_unreadable_summary,
        updates,
        budget,
    )
}

fn grok_visible_transcript(
    session_dir: &Path,
    uuid: &str,
    cwd: Option<&Path>,
    allow_unreadable_summary: bool,
    updates: PathBuf,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<PathBuf>> {
    match read_grok_session_summary_budgeted(session_dir, budget)? {
        Some(summary) => {
            let cwd_ok = cwd.map_or(true, |process_cwd| {
                explicit_resume_cwd_matches(process_cwd, &summary.cwd)
            });
            if summary.id == uuid && cwd_ok && !summary.hidden && !summary.is_subagent {
                Ok(Some(updates))
            } else {
                Ok(None)
            }
        }
        // The preferred cwd bucket already encodes this process cwd, so a
        // mid-write summary is not proof the UUID is hidden. Other buckets
        // still need a readable summary so --resume cannot claim a sibling
        // whose cwd was never parsed.
        None if allow_unreadable_summary => Ok(Some(updates)),
        None => Ok(None),
    }
}

fn locate_grok_transcript_matching_cwd(
    sessions_root: &Path,
    uuid: &str,
    cwd: &Path,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<PathBuf>> {
    let Some(cwd_buckets) = safe_read_dir(sessions_root)? else {
        return Ok(None);
    };
    let preferred = grok_cwd_bucket(cwd);
    for raw_bucket in cwd_buckets {
        budget.charge_directory_entry()?;
        let bucket = complete_io(sessions_root, raw_bucket)?;
        let Some(bucket_dir) = safe_directory_entry_path(&bucket)? else {
            continue;
        };
        if bucket_dir.file_name().and_then(|name| name.to_str()) == Some(preferred.as_str()) {
            continue;
        }
        if let Some(path) = grok_uuid_in_bucket(&bucket_dir, uuid, cwd, false, budget)? {
            return Ok(Some(path));
        }
    }
    Ok(None)
}

/// Pair a live grok process to its transcript.
///
/// An explicit `--resume` / `--session-id` UUID wins for this process cwd,
/// and for a linked worktree of the same repository. Recency stays inside
/// one cwd and is only safe when that cwd has a single grok.
#[allow(clippy::too_many_arguments)]
fn pair_live_grok_transcript(
    cwd: &Path,
    sessions_root: Option<&Path>,
    explicit_id: Option<&str>,
    sole_grok_in_cwd: bool,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
    reserved: &HashSet<PathBuf>,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    if let Some(id) = explicit_id {
        if let Some(candidate) =
            find_grok_jsonl_for_uuid_budgeted(sessions_root, id, Some(cwd), assigned, budget)?
        {
            return Ok(Some(candidate));
        }
    }
    if !sole_grok_in_cwd {
        return Ok(None);
    }
    find_recent_grok_jsonl_budgeted(
        cwd,
        sessions_root,
        recency_cutoff,
        process_start,
        now,
        allow_rotation,
        reserved,
        budget,
    )
}

#[allow(clippy::too_many_arguments)]
fn find_recent_grok_jsonl_budgeted(
    cwd: &Path,
    sessions_root: Option<&Path>,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    let Some(root) = sessions_root else {
        return Ok(None);
    };
    let bucket_dir = root.join(grok_cwd_bucket(cwd));
    let mut candidates = collect_grok_transcript_candidates_in_bucket(
        cwd,
        &bucket_dir,
        recency_cutoff,
        process_start,
        assigned,
        budget,
    )?;
    if candidates.is_empty() {
        candidates = collect_grok_transcript_candidates_by_cwd(
            cwd,
            root,
            recency_cutoff,
            process_start,
            assigned,
            budget,
        )?;
    }
    Ok(pick_anchor_or_rotate(
        candidates,
        process_start,
        now,
        allow_rotation,
    ))
}

fn collect_grok_transcript_candidates_by_cwd(
    cwd: &Path,
    sessions_root: &Path,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    assigned: &HashSet<PathBuf>,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Vec<TranscriptCandidate>> {
    let mut candidates = Vec::new();
    let Some(cwd_buckets) = safe_read_dir(sessions_root)? else {
        return Ok(candidates);
    };
    let preferred = grok_cwd_bucket(cwd);
    for raw_bucket in cwd_buckets {
        budget.charge_directory_entry()?;
        let bucket = complete_io(sessions_root, raw_bucket)?;
        let Some(bucket_dir) = safe_directory_entry_path(&bucket)? else {
            continue;
        };
        if bucket_dir.file_name().and_then(|name| name.to_str()) == Some(preferred.as_str()) {
            continue;
        }
        let mut found = collect_grok_transcript_candidates_in_bucket(
            cwd,
            &bucket_dir,
            recency_cutoff,
            process_start,
            assigned,
            budget,
        )?;
        candidates.append(&mut found);
    }
    Ok(candidates)
}

fn collect_grok_transcript_candidates_in_bucket(
    cwd: &Path,
    bucket_dir: &Path,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    assigned: &HashSet<PathBuf>,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Vec<TranscriptCandidate>> {
    let mut candidates = Vec::new();
    let Some(session_entries) = safe_read_dir(bucket_dir)? else {
        return Ok(candidates);
    };
    for raw_session in session_entries {
        budget.charge_directory_entry()?;
        let session = complete_io(bucket_dir, raw_session)?;
        let Some(session_dir) = safe_directory_entry_path(&session)? else {
            continue;
        };
        let updates = session_dir.join("updates.jsonl");
        if assigned.contains(&updates) {
            continue;
        }
        budget.charge_candidate()?;
        let Some(meta) = safe_regular_file_metadata(&updates)? else {
            continue;
        };
        let mtime = complete_io(&updates, meta.modified())?;
        if mtime < recency_cutoff || mtime < process_start {
            continue;
        }
        let Some(summary) = read_grok_session_summary_budgeted(&session_dir, budget)? else {
            continue;
        };
        if summary.cwd != cwd || summary.hidden || summary.is_subagent {
            continue;
        }
        candidates.push(TranscriptCandidate {
            path: updates,
            birth: meta.created().unwrap_or(mtime),
            mtime,
            uuid: summary.id,
        });
    }
    Ok(candidates)
}

fn read_grok_session_summary_budgeted(
    session_dir: &Path,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<GrokSessionSummary>> {
    if !safe_is_directory(session_dir)? {
        return Ok(None);
    }
    let summary_path = session_dir.join("summary.json");
    let Some(value) = read_bounded_json_value(&summary_path, budget)? else {
        return Ok(None);
    };
    let Some(id) = value
        .pointer("/info/id")
        .or_else(|| value.get("id"))
        .and_then(|id| id.as_str())
        .filter(|id| is_uuid_v4_shape(id))
    else {
        return Ok(None);
    };
    if session_dir.file_name().and_then(|name| name.to_str()) != Some(id) {
        return Ok(None);
    }
    let Some(cwd) = value
        .pointer("/info/cwd")
        .or_else(|| value.get("cwd"))
        .and_then(|cwd| cwd.as_str())
        .filter(|cwd| !cwd.trim().is_empty())
    else {
        return Ok(None);
    };
    let session_kind = value
        .get("session_kind")
        .or_else(|| value.get("sessionKind"));
    let session_kind_name = session_kind
        .and_then(|kind| {
            kind.as_str()
                .or_else(|| kind.get("kind").and_then(|v| v.as_str()))
        })
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_subagent = session_kind_name.contains("subagent")
        || session_kind_name.contains("sub_agent")
        || session_kind_name.contains("sub-agent");

    Ok(Some(GrokSessionSummary {
        id: id.to_string(),
        cwd: PathBuf::from(cwd),
        generated_title: value
            .get("generated_title")
            .or_else(|| value.get("generatedTitle"))
            .and_then(|title| title.as_str())
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .map(str::to_string),
        session_summary: value
            .get("session_summary")
            .or_else(|| value.get("sessionSummary"))
            .and_then(|summary| summary.as_str())
            .map(str::trim)
            .filter(|summary| !summary.is_empty())
            .map(str::to_string),
        hidden: value.get("hidden").and_then(|hidden| hidden.as_bool()) == Some(true),
        is_subagent,
    }))
}

fn read_bounded_json_value(
    path: &Path,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<serde_json::Value>> {
    const ATTEMPTS: usize = 4;
    for attempt in 0..ATTEMPTS {
        match read_bounded_json_value_attempt(path, budget)? {
            BoundedJsonRead::Missing => return Ok(None),
            BoundedJsonRead::Value(value) => return Ok(Some(value)),
            BoundedJsonRead::Unstable => {
                if attempt + 1 < ATTEMPTS {
                    std::thread::sleep(Duration::from_millis(1));
                    continue;
                }
                return Ok(None);
            }
        }
    }
    Ok(None)
}

enum BoundedJsonRead {
    Missing,
    Unstable,
    Value(serde_json::Value),
}

fn read_bounded_json_value_attempt(
    path: &Path,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<BoundedJsonRead> {
    use std::io::Read;

    let Some(meta) = safe_regular_file_metadata(path)? else {
        return Ok(BoundedJsonRead::Missing);
    };
    let max_bytes = budget.limits.head_bytes;
    if max_bytes == 0 || meta.len() > max_bytes as u64 {
        return Err(ProviderScanError::LimitExceeded);
    }
    budget.charge_head_open()?;
    let file = complete_io(path, std::fs::File::open(path))?;
    let opened = complete_io(path, file.metadata())?;
    if !opened.file_type().is_file() || opened.len() > max_bytes as u64 {
        return Err(ProviderScanError::LimitExceeded);
    }
    if !same_file_metadata(&meta, &opened) {
        return Ok(BoundedJsonRead::Unstable);
    }
    let mut bytes = Vec::with_capacity(opened.len() as usize);
    complete_io(
        path,
        file.take(max_bytes as u64 + 1).read_to_end(&mut bytes),
    )?;
    if bytes.len() > max_bytes {
        return Err(ProviderScanError::LimitExceeded);
    }
    match serde_json::from_slice(&bytes) {
        Ok(value) => Ok(BoundedJsonRead::Value(value)),
        Err(_) => Ok(BoundedJsonRead::Unstable),
    }
}

fn safe_antigravity_transcript_path(
    session_dir: &Path,
    transcript: &Path,
) -> ProviderScanResult<bool> {
    let generated = session_dir.join(".system_generated");
    let logs = generated.join("logs");
    Ok(safe_is_directory(session_dir)?
        && safe_is_directory(&generated)?
        && safe_is_directory(&logs)?
        && safe_regular_file_metadata(transcript)?.is_some())
}

/// Read codex rollout's first non-empty JSONL line and pull `payload.cwd`.
/// The first event is a `SessionMeta` with cwd nested under `payload`.
struct CodexRolloutHead {
    cwd: PathBuf,
    originator: Option<String>,
    is_subagent: bool,
}

/// Rollout writers that share `~/.codex/sessions` with the terminal CLI but
/// can never belong to an Acorn PTY session. Codex Desktop records every GUI
/// conversation here; pairing one with a terminal process steals the marker
/// from the real tui rollout (or trips the unique-candidate policy). Missing
/// or unknown originators stay eligible — rollouts from older CLIs
/// (`codex_cli_rs`) and `codex exec` one-shots are legitimate matches.
const CODEX_GUI_HOST_ORIGINATORS: &[&str] = &["Codex Desktop"];

impl CodexRolloutHead {
    fn is_terminal_writer(&self) -> bool {
        self.originator
            .as_deref()
            .is_none_or(|originator| !CODEX_GUI_HOST_ORIGINATORS.contains(&originator))
    }

    fn is_session_owner_writer(&self) -> bool {
        self.is_terminal_writer() && !self.is_subagent
    }

    fn is_writer_for_scope(&self, scope: CodexRolloutScope) -> bool {
        match scope {
            CodexRolloutScope::SessionOwner => self.is_session_owner_writer(),
            CodexRolloutScope::AnyTerminal | CodexRolloutScope::ResumedOwner => {
                self.is_terminal_writer()
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CodexRolloutLineage {
    Root,
    Subagent { parent_thread_id: Option<String> },
}

/// Classify a Codex rollout from its leading session metadata.
pub fn codex_rollout_lineage(path: &Path) -> Option<CodexRolloutLineage> {
    codex_rollout_lineage_checked(path).ok().flatten()
}

/// Checked form of [`codex_rollout_lineage`].
pub fn codex_rollout_lineage_checked(
    path: &Path,
) -> ProviderScanResult<Option<CodexRolloutLineage>> {
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    codex_rollout_lineage_budgeted(path, &mut budget)
}

fn codex_rollout_lineage_budgeted(
    path: &Path,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<CodexRolloutLineage>> {
    read_bounded_head(path, budget, |line| {
        let value = serde_json::from_slice::<serde_json::Value>(line).ok()?;
        let mut is_session_metadata =
            value.get("type").and_then(|kind| kind.as_str()) == Some("session_meta");
        for scope in [Some(&value), value.get("payload")] {
            let Some(scope) = scope else {
                continue;
            };
            let (is_subagent, parent_thread_id) = codex_subagent_metadata(scope);
            if is_subagent {
                return Some(CodexRolloutLineage::Subagent { parent_thread_id });
            }
            is_session_metadata |= scope.get("source").is_some()
                && (scope.get("id").is_some() || scope.get("cwd").is_some());
        }
        is_session_metadata.then_some(CodexRolloutLineage::Root)
    })
}

/// Return the owner declared by a Codex sub-agent rollout. Marker repair uses
/// this relationship narrowly; arbitrary backwards transcript moves still
/// pass the normal dormant-echo guard.
pub fn codex_rollout_parent_thread_id(path: &Path) -> Option<String> {
    codex_rollout_parent_thread_id_checked(path).ok().flatten()
}

/// Checked form of [`codex_rollout_parent_thread_id`].
pub fn codex_rollout_parent_thread_id_checked(path: &Path) -> ProviderScanResult<Option<String>> {
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    codex_rollout_parent_thread_id_budgeted(path, &mut budget)
}

fn codex_rollout_parent_thread_id_budgeted(
    path: &Path,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<String>> {
    Ok(match codex_rollout_lineage_budgeted(path, budget)? {
        Some(CodexRolloutLineage::Subagent { parent_thread_id }) => parent_thread_id,
        Some(CodexRolloutLineage::Root) | None => None,
    })
}

/// A deliberately resumed sub-agent rollout becomes the root conversation for
/// this terminal run, but it keeps its original source.subagent metadata.
/// Historical ancestors remain candidates so normal birth anchoring selects
/// the youngest pre-existing rollout. Only descendants born by this process
/// are removed. Process start times are second-granularity on supported hosts;
/// treating same-second descendants as new fails closed in the rare ambiguous
/// boundary instead of allowing a child to take over the live owner marker.
fn retain_resumed_codex_roots(
    candidates: &mut Vec<TranscriptCandidate>,
    sessions_root: &Path,
    process_start: SystemTime,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<()> {
    let candidate_ids = candidates
        .iter()
        .map(|candidate| candidate.uuid.clone())
        .collect::<HashSet<_>>();
    let mut keep = Vec::with_capacity(candidates.len());
    for candidate in candidates.iter() {
        let born_this_run = candidate.birth.duration_since(process_start).is_ok();
        let has_candidate_ancestor = if born_this_run {
            codex_rollout_has_candidate_ancestor_budgeted(
                &candidate.path,
                &candidate_ids,
                sessions_root,
                budget,
            )?
        } else {
            false
        };
        keep.push(!born_this_run || !has_candidate_ancestor);
    }
    let mut keep = keep.into_iter();
    candidates.retain(|_| keep.next().unwrap_or(false));
    Ok(())
}

fn codex_rollout_has_candidate_ancestor_budgeted(
    rollout: &Path,
    candidate_ids: &HashSet<String>,
    sessions_root: &Path,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<bool> {
    const MAX_ANCESTOR_DEPTH: usize = 16;

    let mut current = rollout.to_path_buf();
    let mut seen = HashSet::new();
    for _ in 0..MAX_ANCESTOR_DEPTH {
        let Some(parent_uuid) = codex_rollout_parent_thread_id_budgeted(&current, budget)? else {
            return Ok(false);
        };
        if !seen.insert(parent_uuid.clone()) {
            return Ok(true);
        }
        if candidate_ids.contains(&parent_uuid) {
            return Ok(true);
        }
        let Some((parent_path, _)) = find_codex_jsonl_for_uuid_budgeted(
            Some(sessions_root),
            &parent_uuid,
            &HashSet::new(),
            budget,
        )?
        else {
            return Ok(false);
        };
        current = parent_path;
    }
    Ok(true)
}

/// Read owner metadata from a Codex rollout's leading session_meta line.
/// Fields live at the top level in old formats and under payload in current
/// ones. Current sub-agent sources encode their parent beneath
/// source.subagent; the payload-level parent id is retained as a fallback
/// for compatible writers.
fn read_codex_rollout_head_budgeted(
    path: &Path,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<CodexRolloutHead>> {
    read_bounded_head(path, budget, |line| {
        let value = serde_json::from_slice::<serde_json::Value>(line).ok()?;
        for scope in [Some(&value), value.get("payload")] {
            let Some(scope) = scope else {
                continue;
            };
            if let Some(cwd) = scope.get("cwd").and_then(|cwd| cwd.as_str()) {
                let (is_subagent, _) = codex_subagent_metadata(scope);
                return Some(CodexRolloutHead {
                    cwd: PathBuf::from(cwd),
                    originator: scope
                        .get("originator")
                        .and_then(|originator| originator.as_str())
                        .map(str::to_string),
                    is_subagent,
                });
            }
        }
        None
    })
}

fn codex_subagent_metadata(scope: &serde_json::Value) -> (bool, Option<String>) {
    let source = scope.get("source");
    let subagent_source = source.and_then(|source| source.get("subagent"));
    let is_subagent =
        subagent_source.is_some() || source.and_then(|source| source.as_str()) == Some("subagent");
    let parent_thread_id = subagent_source
        .and_then(find_parent_thread_id)
        .or_else(|| {
            is_subagent
                .then(|| scope.get("parent_thread_id").and_then(|id| id.as_str()))
                .flatten()
        })
        .map(str::to_string);
    (is_subagent, parent_thread_id)
}

fn find_parent_thread_id(value: &serde_json::Value) -> Option<&str> {
    match value {
        serde_json::Value::Object(fields) => fields
            .get("parent_thread_id")
            .and_then(|value| value.as_str())
            .or_else(|| fields.values().find_map(find_parent_thread_id)),
        serde_json::Value::Array(values) => values.iter().find_map(find_parent_thread_id),
        _ => None,
    }
}

fn read_agent_transcript_cwd_budgeted(
    path: &Path,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<PathBuf>> {
    read_bounded_head(path, budget, |line| {
        let value = serde_json::from_slice::<serde_json::Value>(line).ok()?;
        for key in ["cwd", "project"] {
            if let Some(path) = value.get(key).and_then(|cwd| cwd.as_str()) {
                return Some(PathBuf::from(path));
            }
            if let Some(path) = value
                .get("payload")
                .and_then(|payload| payload.get(key))
                .and_then(|cwd| cwd.as_str())
            {
                return Some(PathBuf::from(path));
            }
        }
        None
    })
}

fn read_bounded_head<T>(
    path: &Path,
    budget: &mut ProviderScanBudget,
    mut parse_line: impl FnMut(&[u8]) -> Option<T>,
) -> ProviderScanResult<Option<T>> {
    use std::io::Read;

    if safe_regular_file_metadata(path)?.is_none() {
        return Ok(None);
    }
    budget.charge_head_open()?;
    let mut file = complete_io(path, std::fs::File::open(path))?;
    let mut buffer = [0_u8; 8 * 1024];
    let mut line = Vec::new();
    let mut bytes_read = 0;
    let mut lines_read = 0;

    if budget.limits.head_bytes == 0 || budget.limits.head_lines == 0 {
        return probe_head_boundary(path, &mut file);
    }

    while bytes_read < budget.limits.head_bytes {
        let remaining = budget.limits.head_bytes - bytes_read;
        let read_len = remaining.min(buffer.len());
        let read = complete_io(path, file.read(&mut buffer[..read_len]))?;
        if read == 0 {
            if !line.is_empty() {
                if let Some(value) = parse_line(&line) {
                    return Ok(Some(value));
                }
            }
            return Ok(None);
        }
        bytes_read += read;

        for (index, byte) in buffer[..read].iter().enumerate() {
            if *byte == b'\n' {
                lines_read += 1;
                if let Some(value) = parse_line(&line) {
                    return Ok(Some(value));
                }
                line.clear();
                if lines_read >= budget.limits.head_lines {
                    if index + 1 < read {
                        return Err(ProviderScanError::LimitExceeded);
                    }
                    return probe_head_boundary(path, &mut file);
                }
                continue;
            }
            if line.len() >= budget.limits.line_bytes {
                return Err(ProviderScanError::LimitExceeded);
            }
            line.push(*byte);
        }
    }

    if let Some(value) = parse_line(&line) {
        return Ok(Some(value));
    }
    probe_head_boundary(path, &mut file)
}

fn probe_head_boundary<T>(path: &Path, file: &mut std::fs::File) -> ProviderScanResult<Option<T>> {
    use std::io::Read;

    let mut probe = [0_u8; 1];
    match complete_io(path, file.read(&mut probe))? {
        0 => Ok(None),
        _ => Err(ProviderScanError::LimitExceeded),
    }
}

/// Pick the lexicographically greatest subdirectory of `dir`. Codex
/// date dirs are `<root>/<YYYY>/<MM>/<DD>/`, so lexicographic ordering
/// is equivalent to chronological ordering AND survives parent-dir
/// mtime drift (some filesystems do not bump a directory's mtime when
/// a child gains a new grandchild, which would mislead a mtime-based
/// pick).
#[cfg(test)]
fn newest_subdir(dir: &Path) -> Option<PathBuf> {
    let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
    newest_subdir_budgeted(dir, &mut budget).ok().flatten()
}

fn newest_subdir_budgeted(
    dir: &Path,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<PathBuf>> {
    let mut best: Option<PathBuf> = None;
    let Some(entries) = safe_read_dir(dir)? else {
        return Ok(None);
    };
    for raw_entry in entries {
        budget.charge_directory_entry()?;
        let entry = complete_io(dir, raw_entry)?;
        let Some(path) = safe_directory_entry_path(&entry)? else {
            continue;
        };
        match &best {
            None => best = Some(path),
            Some(current) if path.file_name() > current.file_name() => {
                best = Some(path);
            }
            _ => {}
        }
    }
    Ok(best)
}

fn iter_subdirs_desc_budgeted(
    dir: &Path,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<Vec<PathBuf>>> {
    let Some(raw_entries) = safe_read_dir(dir)? else {
        return Ok(None);
    };
    let mut entries = Vec::new();
    for raw_entry in raw_entries {
        budget.charge_directory_entry()?;
        let entry = complete_io(dir, raw_entry)?;
        let Some(path) = safe_directory_entry_path(&entry)? else {
            continue;
        };
        budget.charge_candidate()?;
        entries.push(path);
    }
    entries.sort_by(|a, b| b.file_name().cmp(&a.file_name()));
    Ok(Some(entries))
}

#[cfg(test)]
fn pick_newest_unassigned_jsonl(
    dir: &Path,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
) -> Option<(PathBuf, String)> {
    pick_newest_unassigned_jsonl_with_limits(
        dir,
        recency_cutoff,
        process_start,
        now,
        allow_rotation,
        assigned,
        PROVIDER_SCAN_LIMITS,
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn pick_newest_unassigned_jsonl_with_limits(
    dir: &Path,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
    limits: ProviderScanLimits,
) -> Option<(PathBuf, String)> {
    let mut budget = ProviderScanBudget::new(limits);
    pick_newest_unassigned_jsonl_budgeted(
        dir,
        recency_cutoff,
        process_start,
        now,
        allow_rotation,
        assigned,
        &mut budget,
    )
    .ok()
    .flatten()
}

#[allow(clippy::too_many_arguments)]
fn pick_newest_unassigned_jsonl_budgeted(
    dir: &Path,
    recency_cutoff: SystemTime,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    assigned: &HashSet<PathBuf>,
    budget: &mut ProviderScanBudget,
) -> ProviderScanResult<Option<(PathBuf, String)>> {
    // We track two timestamps per candidate. `created` (file birth
    // time, falling back to mtime when btime is unavailable) is what
    // we rank by: when two `claude` processes run concurrently in the
    // same cwd, the one whose JSONL was *born* closest to the
    // process's own start time is its transcript. `mtime` is still
    // used as a recency filter so stale years-old files don't surface.
    let mut candidates: Vec<(PathBuf, SystemTime, SystemTime)> = Vec::new();
    let Some(entries) = safe_read_dir(dir)? else {
        return Ok(None);
    };
    for raw_entry in entries {
        budget.charge_directory_entry()?;
        let entry = complete_io(dir, raw_entry)?;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        if assigned.contains(&path) {
            continue;
        }
        budget.charge_candidate()?;
        let Some(meta) = safe_regular_file_entry_metadata(&entry)? else {
            continue;
        };
        let mtime = complete_io(&path, meta.modified())?;
        if mtime < recency_cutoff {
            continue;
        }
        // Transcript must have been written at or after this agent
        // process started so we never pair a process with a transcript
        // its predecessor created.
        if mtime < process_start {
            continue;
        }
        let created = meta.created().unwrap_or(mtime);
        candidates.push((path, created, mtime));
    }
    let candidates = candidates
        .into_iter()
        .filter_map(|(path, birth, mtime)| {
            let uuid = extract_uuid_from_path(&path)?;
            Some(TranscriptCandidate {
                path,
                birth,
                mtime,
                uuid,
            })
        })
        .collect();
    Ok(pick_anchor_or_rotate(
        candidates,
        process_start,
        now,
        allow_rotation,
    ))
}

/// A transcript file eligible for pairing with a live agent process.
struct TranscriptCandidate {
    path: PathBuf,
    birth: SystemTime,
    mtime: SystemTime,
    uuid: String,
}

/// Shared tail of every `find_recent_*` matcher.
///
/// The candidate born closest to `process_start` is the anchor —
/// mtime-DESC order would hand the actively-written transcript (mtime
/// keeps advancing) to a younger sibling agent in the same cwd,
/// cross-contaminating their session-id capture. Ranking by proximity
/// of birth to `process_start` keeps each process paired with the file
/// it actually opened.
///
/// In-session `/new` continuity: the birth anchor stays correct for the
/// whole life of one conversation, but `/new` keeps the *same* process
/// alive while it stops writing the old transcript and opens a fresh
/// one born much later than the process start. Birth-proximity would
/// pin forever to that first transcript, so a stale tab title / resume
/// cursor never advances. Roll forward to the later-born file, gated
/// three ways so a neighbour's conversation is never adopted by
/// mistake:
///   1. the anchor must be dormant (its writer stopped appending) — a
///      sibling agent still writing the anchor keeps it hot, so a live
///      file is never stolen mid-write;
///   2. the successor must still be hot — files left behind by an
///      exited sibling tab or a one-shot run go dormant within seconds
///      of their writer dying, while our own post-/new transcript is
///      the one being appended right now;
///   3. the caller must vouch via `allow_rotation` that this process is
///      the only matching agent in its cwd — with a second live agent
///      around, the hot later-born file may be theirs, so ambiguity falls
///      back to the anchor.
///   4. providers with ownerless transcript metadata may further constrain
///      the successor id. Antigravity uses its cwd-keyed CLI continuation
///      cursor so a hot built-in subagent brain cannot impersonate `/new`.
///
/// Tracked siblings are also excluded via `assigned` upstream.
fn pick_anchor_or_rotate(
    candidates: Vec<TranscriptCandidate>,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
) -> Option<(PathBuf, String)> {
    pick_anchor_or_rotate_with_target(candidates, process_start, now, allow_rotation, None)
}

fn pick_anchor_or_rotate_with_target(
    mut candidates: Vec<TranscriptCandidate>,
    process_start: SystemTime,
    now: SystemTime,
    allow_rotation: bool,
    successor_id: Option<&str>,
) -> Option<(PathBuf, String)> {
    candidates.sort_by_key(|c| time_distance(c.birth, process_start));
    let anchor = candidates.first()?;

    let dormant_before = now
        .checked_sub(Duration::from_secs(DORMANT_TRANSCRIPT_SECS))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    if allow_rotation && anchor.mtime < dormant_before {
        let successor = candidates
            .iter()
            .filter(|c| c.birth > anchor.birth && c.mtime > anchor.mtime)
            .filter(|c| c.mtime >= dormant_before)
            .filter(|c| successor_id.map_or(true, |id| c.uuid == id))
            .max_by_key(|c| c.birth);
        if let Some(c) = successor {
            return Some((c.path.clone(), c.uuid.clone()));
        }
    }

    Some((anchor.path.clone(), anchor.uuid.clone()))
}

/// Absolute difference between two `SystemTime`s as seconds. Saturates
/// to `u64::MAX` if the duration is unrepresentable.
fn time_distance(a: SystemTime, b: SystemTime) -> u64 {
    a.duration_since(b)
        .or_else(|_| b.duration_since(a))
        .map(|d| d.as_secs())
        .unwrap_or(u64::MAX)
}

/// Both claude `<uuid>.jsonl` and codex `rollout-<ts>-<uuid>.jsonl` end
/// in a 36-char UUID. Take the trailing 36 chars of the file stem.
fn extract_uuid_from_path(path: &Path) -> Option<String> {
    let filename = path.file_name()?.to_str()?;
    let stem = filename.strip_suffix(".jsonl")?;
    let candidate = stem.get(stem.len().checked_sub(36)?..)?;
    is_uuid_v4_shape(candidate).then(|| candidate.to_string())
}

fn antigravity_uuid_from_transcript_path(path: &Path) -> Option<String> {
    let filename = path.file_name()?.to_str()?;
    if filename != "transcript.jsonl" {
        return None;
    }
    let logs = path.parent()?.file_name()?.to_str()?;
    let generated = path.parent()?.parent()?.file_name()?.to_str()?;
    if logs != "logs" || generated != ".system_generated" {
        return None;
    }
    let uuid = path.parent()?.parent()?.parent()?.file_name()?.to_str()?;
    is_uuid_v4_shape(uuid).then(|| uuid.to_string())
}

fn is_uuid_v4_shape(s: &str) -> bool {
    if s.len() != 36 {
        return false;
    }
    for (i, b) in s.bytes().enumerate() {
        let is_sep = matches!(i, 8 | 13 | 18 | 23);
        if is_sep {
            if b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn codex_sessions_root_preserves_non_utf8_codex_home() {
        use std::os::unix::ffi::OsStringExt;

        let codex_home = OsString::from_vec(b"/tmp/codex-\xff-home".to_vec());

        assert_eq!(
            codex_sessions_root_from(Some(codex_home.clone()), Some(PathBuf::from("/fallback"))),
            Some(PathBuf::from(codex_home).join("sessions"))
        );
    }

    #[test]
    fn codex_sessions_root_falls_back_to_user_home() {
        assert_eq!(
            codex_sessions_root_from(None, Some(PathBuf::from("/home/user"))),
            Some(PathBuf::from("/home/user/.codex/sessions"))
        );
    }

    fn agent_node(kind: AgentKind, shape: AgentProcessShape) -> AgentProcessNode {
        AgentProcessNode {
            identity: AgentProcessIdentity { kind, shape },
            cwd: Some(PathBuf::from("/repo")),
        }
    }

    fn runtime(kind: AgentKind) -> AgentProcessNode {
        agent_node(kind, AgentProcessShape::Runtime)
    }

    fn launcher(kind: AgentKind) -> AgentProcessNode {
        agent_node(kind, AgentProcessShape::Launcher)
    }

    fn process_node(exe: &str, name: &str, args: &[&str], process_cwd: &str) -> AgentProcessNode {
        let args = args
            .iter()
            .map(|arg| (*arg).to_string())
            .collect::<Vec<_>>();
        agent_process_node_from_parts(
            Some(Path::new(exe)),
            Some(name),
            &args,
            Some(Path::new(process_cwd)),
        )
        .expect("test process should be recognised as an agent")
    }

    fn observation(
        pid: u32,
        parent: Option<u32>,
        node: AgentProcessNode,
    ) -> AgentProcessObservation {
        AgentProcessObservation {
            pid: Pid::from_u32(pid),
            parent: parent.map(Pid::from_u32),
            node,
        }
    }

    fn scan_limits_with_entries(directory_entries: usize) -> ProviderScanLimits {
        ProviderScanLimits {
            directory_entries,
            ..PROVIDER_SCAN_LIMITS
        }
    }

    fn process_roles(matches: Vec<AgentProcessMatch>) -> Vec<(u32, AgentKind, AgentProcessRole)> {
        matches
            .into_iter()
            .map(|m| (m.pid.as_u32(), m.kind, m.role))
            .collect()
    }

    fn emitted_processes(matches: Vec<AgentProcessMatch>) -> Vec<(u32, AgentKind)> {
        matches
            .into_iter()
            .filter(|m| m.role == AgentProcessRole::Emit)
            .map(|m| (m.pid.as_u32(), m.kind))
            .collect()
    }

    #[test]
    fn slug_for_simple_cwd() {
        assert_eq!(slug_for_cwd(Path::new("/Users/me/proj")), "-Users-me-proj");
    }

    #[test]
    fn slug_for_windows_drive_cwd_is_one_legal_component() {
        for cwd in [
            r"W:\winCudeProject\cras_backend",
            r"\\?\W:\winCudeProject\cras_backend",
        ] {
            let slug = slug_for_cwd(Path::new(cwd));
            assert!(
                !slug.contains(':') && !slug.contains('\\') && !slug.contains('/'),
                "slug for {cwd} must be a single path component, got {slug}"
            );
            assert!(
                is_safe_claude_project_slug(&slug),
                "slug for {cwd} must be a joinable project directory name, got {slug}"
            );
            assert_eq!(slug, "W--winCudeProject-cras-backend");
        }
        assert_eq!(slug_for_cwd(Path::new(r"X:\foo\bar_baz")), "X--foo-bar-baz");
    }

    #[test]
    fn missing_or_illegal_path_treats_windows_invalid_name_as_a_miss() {
        assert!(is_missing_or_illegal_path(&io::Error::from_raw_os_error(
            123
        )));
        assert!(is_missing_or_illegal_path(&io::Error::new(
            io::ErrorKind::NotFound,
            "gone"
        )));
        assert!(is_missing_or_illegal_path(&io::Error::new(
            io::ErrorKind::InvalidFilename,
            "bad name"
        )));
        assert!(!is_missing_or_illegal_path(&io::Error::new(
            io::ErrorKind::PermissionDenied,
            "nope"
        )));
    }

    #[test]
    fn grok_cwd_bucket_percent_encodes_separators_and_keeps_unreserved() {
        assert_eq!(
            grok_cwd_bucket(Path::new("/Users/jthefloor")),
            "%2FUsers%2Fjthefloor"
        );
        assert_eq!(
            grok_cwd_bucket(Path::new("/Users/me/proj/.acorn/worktrees/foo-bar")),
            "%2FUsers%2Fme%2Fproj%2F.acorn%2Fworktrees%2Ffoo-bar"
        );
        assert_eq!(
            grok_cwd_bucket(Path::new("/Users/me/My Project")),
            "%2FUsers%2Fme%2FMy%20Project"
        );
        assert_eq!(
            grok_cwd_bucket(Path::new(r"\\?\W:\winCudeProject")),
            grok_cwd_bucket(Path::new(r"W:\winCudeProject"))
        );
    }

    #[test]
    fn agent_process_cwd_strips_windows_verbatim_prefix_for_every_provider() {
        for (exe, name) in [
            ("/usr/bin/claude", "claude"),
            ("/usr/bin/codex", "codex"),
            ("/usr/bin/grok", "grok"),
            ("/usr/bin/agy", "agy"),
        ] {
            let node = process_node(exe, name, &[name], r"\\?\W:\winCudeProject");
            assert_eq!(
                node.cwd.as_deref(),
                Some(Path::new(r"W:\winCudeProject")),
                "{name} cwd should drop the verbatim prefix"
            );
        }
    }

    #[test]
    fn find_recent_codex_jsonl_pairs_verbatim_process_cwd_with_legacy_payload() {
        use std::fs::{self, File};
        use std::io::Write;

        let root =
            std::env::temp_dir().join(format!("acorn-cxcwd-{}", uuid::Uuid::new_v4().simple()));
        let day = root.join("sessions").join("2026").join("06").join("10");
        fs::create_dir_all(&day).unwrap();
        let path =
            day.join("rollout-2026-06-10T10-00-00-019e2001-3250-76b0-8410-2e073b38a2c1.jsonl");
        let mut file = File::create(&path).unwrap();
        writeln!(file, r#"{{"payload":{{"cwd":"W:\\winCudeProject"}}}}"#).unwrap();
        let now = fs::metadata(&path).unwrap().modified().unwrap();
        let found = find_recent_codex_jsonl(
            Path::new(r"\\?\W:\winCudeProject"),
            Some(&root.join("sessions")),
            now - Duration::from_secs(60),
            now - Duration::from_secs(60),
            now,
            false,
            &HashSet::new(),
        );
        assert_eq!(found.map(|(p, _)| p), Some(path));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn antigravity_owner_cursor_matches_verbatim_windows_cwd() {
        let id = "28a49f9d-4b8f-419c-9d8a-bf0854310e03";
        let cursors =
            std::collections::HashMap::from([(r"W:\winCudeProject".to_string(), id.to_string())]);
        assert_eq!(
            antigravity_owner_cursor_id(&cursors, Path::new(r"\\?\W:\winCudeProject")).as_deref(),
            Some(id)
        );
    }

    #[test]
    fn slug_for_cwd_with_dot_dirs() {
        // Claude doubles the leading dash before any `.` segment.
        assert_eq!(
            slug_for_cwd(Path::new("/Users/me/proj/.claude/worktrees/foo")),
            "-Users-me-proj--claude-worktrees-foo"
        );
    }

    #[test]
    fn extracts_uuid_from_claude_path() {
        let path = Path::new(
            "/Users/me/.claude/projects/-slug/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl",
        );
        assert_eq!(
            extract_uuid_from_path(path).as_deref(),
            Some("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
        );
    }

    #[test]
    fn extracts_uuid_from_codex_rollout_path() {
        let path = Path::new(
            "/Users/me/.codex/sessions/2026/05/13/rollout-2026-05-13T15-23-29-019e2001-3250-76b0-8410-2e073b38a2c1.jsonl",
        );
        assert_eq!(
            extract_uuid_from_path(path).as_deref(),
            Some("019e2001-3250-76b0-8410-2e073b38a2c1")
        );
    }

    #[test]
    fn rejects_uuid_suffix_at_non_ascii_boundary_without_panicking() {
        let path = Path::new("가aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee.jsonl");

        assert_eq!(extract_uuid_from_path(path), None);
    }

    #[test]
    fn provider_entry_budget_accepts_exact_limit_and_rejects_partial_candidate() {
        use std::fs::{self, File};

        let dir = std::env::temp_dir().join(format!(
            "acorn-provider-budget-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let transcript = dir.join("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
        File::create(&transcript).unwrap();
        File::create(dir.join("decoy.txt")).unwrap();
        let now = fs::metadata(&transcript).unwrap().modified().unwrap();

        let exact = pick_newest_unassigned_jsonl_with_limits(
            &dir,
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            now,
            false,
            &HashSet::new(),
            scan_limits_with_entries(2),
        );
        assert_eq!(exact.map(|(_, id)| id).as_deref(), Some(A_UUID));

        let over = pick_newest_unassigned_jsonl_with_limits(
            &dir,
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            now,
            false,
            &HashSet::new(),
            scan_limits_with_entries(1),
        );
        assert!(
            over.is_none(),
            "an over-budget traversal must discard an already collected candidate"
        );

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn provider_entry_budget_is_shared_across_matcher_lookups() {
        use std::fs::{self, File};

        let root = std::env::temp_dir().join(format!(
            "acorn-provider-shared-budget-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let first_dir = root.join("first");
        let second_dir = root.join("second");
        fs::create_dir_all(&first_dir).unwrap();
        fs::create_dir_all(&second_dir).unwrap();
        let first = first_dir.join(format!("{A_UUID}.jsonl"));
        let second = second_dir.join(format!("{B_UUID}.jsonl"));
        File::create(&first).unwrap();
        File::create(&second).unwrap();
        let now = fs::metadata(&second).unwrap().modified().unwrap();
        let mut budget = ProviderScanBudget::new(scan_limits_with_entries(1));

        let first_result = pick_newest_unassigned_jsonl_budgeted(
            &first_dir,
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            now,
            false,
            &HashSet::new(),
            &mut budget,
        );
        assert!(matches!(first_result, Ok(Some(_))));

        let second_result = pick_newest_unassigned_jsonl_budgeted(
            &second_dir,
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            now,
            false,
            &HashSet::new(),
            &mut budget,
        );
        assert!(second_result.is_err());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn transcript_head_rejects_oversized_line_and_snapshot() {
        use std::fs::{self, File};
        use std::io::Write;

        let dir = std::env::temp_dir().join(format!(
            "acorn-provider-head-budget-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let transcript = dir.join(format!("{A_UUID}.jsonl"));

        let mut file = File::create(&transcript).unwrap();
        writeln!(file, "123456789").unwrap();
        writeln!(file, "{{\"cwd\":\"/repo\"}}").unwrap();
        let line_limits = ProviderScanLimits {
            line_bytes: 8,
            ..PROVIDER_SCAN_LIMITS
        };
        let mut line_budget = ProviderScanBudget::new(line_limits);
        assert!(read_agent_transcript_cwd_budgeted(&transcript, &mut line_budget).is_err());

        let mut file = File::create(&transcript).unwrap();
        write!(file, "         {{\"cwd\":\"/repo\"}}\n").unwrap();
        let snapshot_limits = ProviderScanLimits {
            head_bytes: 8,
            line_bytes: 64,
            ..PROVIDER_SCAN_LIMITS
        };
        let mut snapshot_budget = ProviderScanBudget::new(snapshot_limits);
        assert!(read_agent_transcript_cwd_budgeted(&transcript, &mut snapshot_budget).is_err());

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn transcript_head_accepts_exact_byte_and_line_boundaries() {
        use std::fs::{self, File};
        use std::io::Write;

        let dir = std::env::temp_dir().join(format!(
            "acorn-provider-head-exact-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let transcript = dir.join(format!("{A_UUID}.jsonl"));

        let mut file = File::create(&transcript).unwrap();
        write!(file, "12345678").unwrap();
        drop(file);
        let exact_byte_limits = ProviderScanLimits {
            head_bytes: 8,
            line_bytes: 8,
            ..PROVIDER_SCAN_LIMITS
        };
        let mut exact_byte_budget = ProviderScanBudget::new(exact_byte_limits);
        assert_eq!(
            read_agent_transcript_cwd_budgeted(&transcript, &mut exact_byte_budget),
            Ok(None)
        );

        let mut file = File::create(&transcript).unwrap();
        write!(file, "{{}}\n{{}}\n").unwrap();
        drop(file);
        let exact_line_limits = ProviderScanLimits {
            head_lines: 2,
            ..PROVIDER_SCAN_LIMITS
        };
        let mut exact_line_budget = ProviderScanBudget::new(exact_line_limits);
        assert_eq!(
            read_agent_transcript_cwd_budgeted(&transcript, &mut exact_line_budget),
            Ok(None)
        );

        let mut file = File::create(&transcript).unwrap();
        write!(file, "{{}}\n{{}}\n{{}}\n").unwrap();
        drop(file);
        let mut over_line_budget = ProviderScanBudget::new(exact_line_limits);
        assert_eq!(
            read_agent_transcript_cwd_budgeted(&transcript, &mut over_line_budget),
            Err(ProviderScanError::LimitExceeded)
        );

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn io_errors_preserve_provider_path_and_kind() {
        let path = Path::new("/provider/transcripts");
        let error = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "unreadable");
        let expected = ProviderScanError::Access {
            path: path.to_path_buf(),
            kind: std::io::ErrorKind::PermissionDenied,
            message: "unreadable".to_string(),
        };

        assert_eq!(complete_io::<()>(path, Err(error)), Err(expected.clone()));
        let io_error = std::io::Error::from(expected);
        assert_eq!(io_error.kind(), std::io::ErrorKind::PermissionDenied);
        assert!(io_error.to_string().contains("/provider/transcripts"));
    }

    #[cfg(unix)]
    #[test]
    fn checked_codex_lineage_reports_unreadable_transcript() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "acorn-codex-lineage-permission-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let transcript = dir.join(format!("rollout-{A_UUID}.jsonl"));
        fs::write(&transcript, "{}\n").unwrap();
        fs::set_permissions(&transcript, fs::Permissions::from_mode(0o000)).unwrap();

        let permission_bits_enforced = fs::File::open(&transcript).is_err();
        let checked = codex_rollout_lineage_checked(&transcript);
        let legacy = codex_rollout_lineage(&transcript);

        fs::set_permissions(&transcript, fs::Permissions::from_mode(0o600)).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        if !permission_bits_enforced {
            return;
        }

        assert!(matches!(
            checked,
            Err(ProviderScanError::Access {
                path,
                kind: std::io::ErrorKind::PermissionDenied,
                ..
            }) if path == transcript
        ));
        assert_eq!(legacy, None);
    }

    #[test]
    fn over_limit_sessions_cannot_receive_cached_mappings() {
        let cached_session = uuid::Uuid::new_v4();
        let cache = Box::leak(Box::new(Mutex::new(Some(ScanCache {
            captured_at: Instant::now(),
            session_key: Vec::new(),
            outcome: Ok(vec![(
                cached_session,
                AgentKind::Codex,
                "cached".to_string(),
            )]),
        }))));
        let sessions = (0..=LIVE_SCAN_SESSION_LIMIT)
            .map(|_| SessionPid {
                session_id: uuid::Uuid::new_v4(),
                root_pid: None,
            })
            .collect::<Vec<_>>();

        assert_eq!(
            collect_mappings_cached(cache, &sessions, MappingScope::SessionOwners),
            Err(ProviderScanError::LimitExceeded),
        );
    }

    #[test]
    fn changed_under_limit_sessions_cannot_receive_cached_mappings() {
        let stale_session = SessionPid {
            session_id: uuid::Uuid::new_v4(),
            root_pid: Some(41),
        };
        let cached_mapping = (
            stale_session.session_id,
            AgentKind::Codex,
            "cached".to_string(),
        );
        let cache = Box::leak(Box::new(Mutex::new(Some(ScanCache {
            captured_at: Instant::now(),
            session_key: scan_cache_session_key(std::slice::from_ref(&stale_session)),
            outcome: Ok(vec![cached_mapping]),
        }))));
        let replacement = SessionPid {
            session_id: stale_session.session_id,
            root_pid: None,
        };

        assert_eq!(
            collect_mappings_cached(cache, &[replacement], MappingScope::SessionOwners),
            Ok(Vec::new()),
        );
    }

    #[test]
    fn scan_cache_session_key_is_order_independent() {
        let first = SessionPid {
            session_id: uuid::Uuid::new_v4(),
            root_pid: Some(11),
        };
        let second = SessionPid {
            session_id: uuid::Uuid::new_v4(),
            root_pid: Some(22),
        };

        assert_eq!(
            scan_cache_session_key(&[first.clone(), second.clone()]),
            scan_cache_session_key(&[second, first]),
        );
    }

    #[cfg(unix)]
    #[test]
    fn transcript_picker_rejects_symlinked_file() {
        use std::fs::{self, File};
        use std::os::unix::fs::symlink;

        let root = std::env::temp_dir().join(format!(
            "acorn-provider-symlink-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let scan_dir = root.join("scan");
        fs::create_dir_all(&scan_dir).unwrap();
        let target = root.join("target.jsonl");
        File::create(&target).unwrap();
        let link = scan_dir.join(format!("{A_UUID}.jsonl"));
        symlink(&target, &link).unwrap();

        let picked = pick_newest_unassigned_jsonl(
            &scan_dir,
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            SystemTime::now(),
            false,
            &HashSet::new(),
        );
        assert!(picked.is_none());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn codex_resume_id_from_args_reads_resume_subcommand() {
        let id = "019e2001-3250-76b0-8410-2e073b38a2c1";
        for args in [
            vec!["codex", "resume", id],
            vec!["codex", "resume", "--all", id],
            vec!["codex", "resume", "--yolo", id],
            vec!["codex", "resume", "-c", "model=o3", id],
            vec!["codex", "exec", "resume", id],
            vec!["codex", "e", "--json", "resume", "--all", id],
            vec![
                "node",
                "/opt/codex.js",
                "-C",
                "/repo",
                "exec",
                "--json",
                "resume",
                "-c",
                "model=o3",
                id,
            ],
        ] {
            let args = args.into_iter().map(str::to_string).collect::<Vec<_>>();
            assert_eq!(
                codex_resume_id_from_args(&args).as_deref(),
                Some(id),
                "{args:?}"
            );
        }
    }

    #[test]
    fn codex_resume_mode_allows_explicitly_resumed_subagent_owner() {
        for args in [
            vec!["codex".into(), "resume".into()],
            vec!["codex".into(), "resume".into(), "--last".into()],
            vec!["codex".into(), "resume".into(), "named-session".into()],
            vec!["codex".into(), "exec".into(), "resume".into()],
            vec![
                "codex".into(),
                "exec".into(),
                "--json".into(),
                "resume".into(),
                "--last".into(),
            ],
            vec!["codex".into(), "e".into(), "resume".into(), "--last".into()],
        ] {
            assert!(codex_resume_requested_from_args(&args));
        }
        assert!(!codex_resume_requested_from_args(&["codex".into()]));

        assert_eq!(
            codex_rollout_scope_for_mapping(
                MappingScope::SessionOwners,
                AgentProcessRole::Emit,
                false,
            ),
            CodexRolloutScope::SessionOwner,
        );
        assert_eq!(
            codex_rollout_scope_for_mapping(
                MappingScope::SessionOwners,
                AgentProcessRole::Emit,
                true,
            ),
            CodexRolloutScope::ResumedOwner,
        );
        assert_eq!(
            codex_rollout_scope_for_mapping(
                MappingScope::SessionOwners,
                AgentProcessRole::Quarantine,
                false,
            ),
            CodexRolloutScope::AnyTerminal,
        );
    }

    #[test]
    fn codex_resume_mode_only_accepts_the_resume_subcommand() {
        let id = "019e2001-3250-76b0-8410-2e073b38a2c1";
        for args in [
            vec!["codex", "--enable", "hooks", "-c", "notify=[]", "resume"],
            vec!["node", "/opt/codex.js", "resume", "--last"],
            vec![
                "node",
                "/opt/codex.js",
                "--enable",
                "hooks",
                "-c",
                "notify=[]",
                "--yolo",
                "resume",
                id,
            ],
            vec!["codex", "resume", "named-session"],
        ] {
            let args = args.into_iter().map(str::to_string).collect::<Vec<_>>();
            assert!(codex_resume_requested_from_args(&args), "{args:?}");
        }

        for args in [
            vec!["codex", "exec", "explain resume state"],
            vec!["codex", "exec", "explain", "resume"],
            vec!["codex", "e", "--json", "explain", "resume"],
            vec!["codex", "exec", "--", "resume"],
            vec!["codex", "-C", "resume"],
            vec!["codex", "--", "resume"],
            vec!["codex", "review", "resume", id],
        ] {
            let args = args.into_iter().map(str::to_string).collect::<Vec<_>>();
            assert!(!codex_resume_requested_from_args(&args), "{args:?}");
            assert_eq!(codex_resume_id_from_args(&args), None, "{args:?}");
        }
    }

    #[test]
    fn claude_resume_id_from_args_reads_resume_flag() {
        let id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        for args in [vec!["claude", "--resume", id], vec!["claude", "-r", id]] {
            let args = args.into_iter().map(str::to_string).collect::<Vec<_>>();
            assert_eq!(
                claude_resume_id_from_args(&args).as_deref(),
                Some(id),
                "{args:?}"
            );
        }
    }

    #[test]
    fn claude_resume_id_from_args_reads_attached_resume_values() {
        let id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        for resume_arg in [format!("--resume={id}"), format!("-r{id}")] {
            let args = vec!["claude".to_string(), resume_arg];
            assert_eq!(
                claude_resume_id_from_args(&args).as_deref(),
                Some(id),
                "{args:?}"
            );
        }

        for args in [
            vec![
                "claude".to_string(),
                format!("--resume={id}"),
                "--fork-session".to_string(),
            ],
            vec![
                "claude".to_string(),
                "--".to_string(),
                format!("--resume={id}"),
            ],
        ] {
            assert_eq!(
                claude_resume_id_from_args(&args),
                None,
                "forked sessions and prompt text must not pin the source owner: {args:?}"
            );
        }
    }

    #[test]
    fn claude_fork_session_does_not_pin_the_resumed_id() {
        let id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        for args in [
            vec!["claude", "--resume", id, "--fork-session"],
            vec!["claude", "-r", id, "--fork-session"],
            vec!["claude", "--fork-session", "--resume", id],
        ] {
            let args = args.into_iter().map(str::to_string).collect::<Vec<_>>();
            assert_eq!(
                claude_resume_id_from_args(&args),
                None,
                "a fork creates a new owner instead of reusing {id}: {args:?}"
            );
        }
    }

    #[test]
    fn grok_transcript_id_from_args_handles_new_resume_and_fork_modes() {
        let id = "0198c151-f3ee-7991-9768-741923bb6b50";
        for args in [
            vec!["grok".to_string(), "--resume".to_string(), id.to_string()],
            vec!["grok".to_string(), "-r".to_string(), id.to_string()],
            vec!["grok".to_string(), format!("--resume={id}")],
            vec!["grok".to_string(), format!("-r{id}")],
            vec![
                "grok".to_string(),
                "--session-id".to_string(),
                id.to_string(),
            ],
            vec!["grok".to_string(), "-s".to_string(), id.to_string()],
            vec!["grok".to_string(), format!("--session-id={id}")],
        ] {
            assert_eq!(grok_transcript_id_from_args(&args).as_deref(), Some(id));
        }

        let fork = ["grok", "--resume", id, "--fork-session"]
            .into_iter()
            .map(str::to_string)
            .collect::<Vec<_>>();
        assert_eq!(grok_transcript_id_from_args(&fork), None);

        let prompt = ["grok", "-p", "explain --resume", id]
            .into_iter()
            .map(str::to_string)
            .collect::<Vec<_>>();
        assert_eq!(grok_transcript_id_from_args(&prompt), None);

        for args in [
            vec!["grok".to_string(), "--continue".to_string()],
            vec!["grok".to_string(), "-c".to_string()],
            vec![
                "grok".to_string(),
                "--resume".to_string(),
                "ship grok support".to_string(),
            ],
        ] {
            assert_eq!(grok_transcript_id_from_args(&args), None, "{args:?}");
        }
    }

    #[test]
    fn session_owner_scope_stops_at_first_agent_boundary() {
        let root = Pid::from_u32(1);
        let wrapper = Pid::from_u32(2);
        let codex = Pid::from_u32(3);
        let tool_shell = Pid::from_u32(4);
        let nested_codex = Pid::from_u32(5);
        let mut children = std::collections::HashMap::new();
        children.insert(root, vec![wrapper]);
        children.insert(wrapper, vec![codex]);
        children.insert(codex, vec![tool_shell]);
        children.insert(tool_shell, vec![nested_codex]);

        let node_for_pid = |pid: Pid| match pid.as_u32() {
            3 | 5 => Some(runtime(AgentKind::Codex)),
            _ => None,
        };

        let all = collect_agent_processes_in_tree(
            &children,
            root,
            MappingScope::AllDescendants,
            node_for_pid,
        );
        assert_eq!(
            all.into_iter().map(|m| m.pid.as_u32()).collect::<Vec<_>>(),
            vec![3, 5],
        );

        let owners = collect_agent_processes_in_tree(
            &children,
            root,
            MappingScope::SessionOwners,
            node_for_pid,
        );
        assert_eq!(
            process_roles(owners),
            vec![
                (3, AgentKind::Codex, AgentProcessRole::Emit),
                (5, AgentKind::Codex, AgentProcessRole::Quarantine),
            ],
        );
    }

    #[test]
    fn session_owner_scope_collapses_contiguous_provider_launcher_chains() {
        let root = Pid::from_u32(1);
        let codex_wrapper = Pid::from_u32(10);
        let codex_watcher = Pid::from_u32(11);
        let codex_node = Pid::from_u32(12);
        let codex_native = Pid::from_u32(13);
        let claude_wrapper = Pid::from_u32(20);
        let claude_native = Pid::from_u32(21);
        let agy_wrapper = Pid::from_u32(30);
        let agy_watcher = Pid::from_u32(31);
        let agy_native = Pid::from_u32(32);
        let mut children = std::collections::HashMap::new();
        children.insert(root, vec![codex_wrapper, claude_wrapper, agy_wrapper]);
        children.insert(codex_wrapper, vec![codex_watcher, codex_node]);
        children.insert(codex_node, vec![codex_native]);
        children.insert(claude_wrapper, vec![claude_native]);
        children.insert(agy_wrapper, vec![agy_watcher, agy_native]);

        let node_for_pid = |pid: Pid| match pid.as_u32() {
            10..=12 => Some(launcher(AgentKind::Codex)),
            13 => Some(runtime(AgentKind::Codex)),
            20 => Some(launcher(AgentKind::Claude)),
            21 => Some(runtime(AgentKind::Claude)),
            30..=31 => Some(launcher(AgentKind::Antigravity)),
            32 => Some(runtime(AgentKind::Antigravity)),
            _ => None,
        };
        let mut owners = collect_agent_processes_in_tree(
            &children,
            root,
            MappingScope::SessionOwners,
            node_for_pid,
        );
        owners.sort_by_key(|process| process.pid.as_u32());

        assert_eq!(
            process_roles(owners),
            vec![
                (10, AgentKind::Codex, AgentProcessRole::Emit),
                (20, AgentKind::Claude, AgentProcessRole::Emit),
                (30, AgentKind::Antigravity, AgentProcessRole::Emit),
            ]
        );

        let mut all = collect_agent_processes_in_tree(
            &children,
            root,
            MappingScope::AllDescendants,
            node_for_pid,
        );
        all.sort_by_key(|process| process.pid.as_u32());
        assert_eq!(
            process_roles(all),
            vec![
                (10, AgentKind::Codex, AgentProcessRole::Emit),
                (20, AgentKind::Claude, AgentProcessRole::Emit),
                (30, AgentKind::Antigravity, AgentProcessRole::Emit),
            ]
        );
    }

    #[test]
    fn codex_cd_collapses_wrapper_launcher_chain_across_process_cwds() {
        let root = Pid::from_u32(1);
        let wrapper = Pid::from_u32(10);
        let watcher = Pid::from_u32(11);
        let node_launcher = Pid::from_u32(12);
        let native_runtime = Pid::from_u32(13);
        let mut children = std::collections::HashMap::new();
        children.insert(root, vec![wrapper]);
        children.insert(wrapper, vec![watcher, node_launcher]);
        children.insert(node_launcher, vec![native_runtime]);

        let wrapper_node = process_node(
            "/bin/sh",
            "sh",
            &["sh", "/acorn/agent-wrappers/codex", "-C", "/other"],
            "/repo",
        );
        let watcher_node = wrapper_node.clone();
        let node_node = process_node(
            "/usr/local/bin/node",
            "node",
            &[
                "node",
                "/opt/codex.js",
                "--enable",
                "hooks",
                "-c",
                "notify=[]",
                "--cd=/other",
            ],
            "/repo",
        );
        let runtime_node =
            process_node("/opt/codex", "codex", &["codex", "-C", "/other"], "/other");

        assert_eq!(wrapper_node.cwd.as_deref(), Some(Path::new("/other")));
        assert_eq!(node_node.cwd.as_deref(), Some(Path::new("/other")));

        let node_for_pid = |pid: Pid| match pid.as_u32() {
            10 => Some(wrapper_node.clone()),
            11 => Some(watcher_node.clone()),
            12 => Some(node_node.clone()),
            13 => Some(runtime_node.clone()),
            _ => None,
        };
        let owners = collect_agent_processes_in_tree(
            &children,
            root,
            MappingScope::SessionOwners,
            node_for_pid,
        );
        assert_eq!(
            process_roles(owners),
            vec![(10, AgentKind::Codex, AgentProcessRole::Emit)]
        );

        let observations = vec![
            observation(10, None, wrapper_node),
            observation(11, Some(10), watcher_node),
            observation(12, Some(10), node_node),
            observation(13, Some(12), runtime_node),
        ];
        let (_, codex, _, _) = logical_agent_process_counts(&observations);
        assert_eq!(codex.get(Path::new("/other")), Some(&1));
        assert_eq!(codex.get(Path::new("/repo")), None);
    }

    #[test]
    fn codex_runtime_spawning_cd_launcher_remains_an_independent_invocation() {
        let root = Pid::from_u32(1);
        let owner_runtime = Pid::from_u32(20);
        let nested_launcher = Pid::from_u32(21);
        let nested_runtime = Pid::from_u32(22);
        let mut children = std::collections::HashMap::new();
        children.insert(root, vec![owner_runtime]);
        children.insert(owner_runtime, vec![nested_launcher]);
        children.insert(nested_launcher, vec![nested_runtime]);

        let owner_node = process_node("/opt/codex", "codex", &["codex"], "/repo");
        let launcher_node = process_node(
            "/bin/sh",
            "sh",
            &["sh", "/acorn/agent-wrappers/codex", "--cd", "/other"],
            "/repo",
        );
        let nested_node = process_node("/opt/codex", "codex", &["codex", "--cd=/other"], "/other");

        let node_for_pid = |pid: Pid| match pid.as_u32() {
            20 => Some(owner_node.clone()),
            21 => Some(launcher_node.clone()),
            22 => Some(nested_node.clone()),
            _ => None,
        };
        let owners = collect_agent_processes_in_tree(
            &children,
            root,
            MappingScope::SessionOwners,
            node_for_pid,
        );
        assert_eq!(
            process_roles(owners),
            vec![
                (20, AgentKind::Codex, AgentProcessRole::Emit),
                (21, AgentKind::Codex, AgentProcessRole::Quarantine),
            ]
        );

        let observations = vec![
            observation(20, None, owner_node),
            observation(21, Some(20), launcher_node),
            observation(22, Some(21), nested_node),
        ];
        let (_, codex, _, _) = logical_agent_process_counts(&observations);
        assert_eq!(codex.get(Path::new("/repo")), Some(&1));
        assert_eq!(codex.get(Path::new("/other")), Some(&1));
    }

    #[test]
    fn codex_cd_parses_supported_subcommand_option_prefixes_only() {
        let id = "019e2001-3250-76b0-8410-2e073b38a2c1";
        for args in [
            vec!["codex", "resume", "--last", "--cd=/other"],
            vec!["codex", "fork", "--all", "-C", "/other"],
            vec!["codex", "exec", "--json", "-C", "/other"],
            vec!["codex", "-C/other", "exec", "resume", "--last"],
            vec!["codex", "exec", "--json", "-C/other", "resume", id],
            vec!["codex", "e", "--cd=/other", "resume", "--last"],
        ] {
            let node = process_node("/opt/codex", "codex", &args, "/repo");
            assert_eq!(node.cwd.as_deref(), Some(Path::new("/other")), "{args:?}");
        }

        let prompt = process_node(
            "/opt/codex",
            "codex",
            &["codex", "exec", "explain this", "-C", "/other"],
            "/repo",
        );
        assert_eq!(prompt.cwd.as_deref(), Some(Path::new("/repo")));

        let resumed_prompt = process_node(
            "/opt/codex",
            "codex",
            &[
                "codex",
                "exec",
                "-C/other",
                "resume",
                id,
                "explain -C /not-the-cwd",
            ],
            "/repo",
        );
        assert_eq!(resumed_prompt.cwd.as_deref(), Some(Path::new("/other")));
    }

    #[test]
    fn grok_cwd_override_is_used_without_parsing_prompt_text() {
        let node = process_node(
            "/opt/grok",
            "grok",
            &["grok", "--cwd", "/other", "--model", "grok-code-fast-1"],
            "/repo",
        );
        assert_eq!(node.cwd.as_deref(), Some(Path::new("/other")));

        let prompt = process_node(
            "/opt/grok",
            "grok",
            &["grok", "-p", "explain --cwd /not-the-cwd"],
            "/repo",
        );
        assert_eq!(prompt.cwd.as_deref(), Some(Path::new("/repo")));
    }

    #[test]
    fn provider_process_identity_distinguishes_launchers_from_runtimes() {
        let cases = [
            (
                "/bin/sh",
                "sh",
                vec!["sh", "/acorn/agent-wrappers/codex"],
                AgentProcessIdentity {
                    kind: AgentKind::Codex,
                    shape: AgentProcessShape::Launcher,
                },
            ),
            (
                "/usr/local/bin/node",
                "node",
                vec!["node", "/opt/codex.js"],
                AgentProcessIdentity {
                    kind: AgentKind::Codex,
                    shape: AgentProcessShape::Launcher,
                },
            ),
            (
                "/bin/sh",
                "sh",
                vec!["sh", "/acorn/agent-wrappers/claude"],
                AgentProcessIdentity {
                    kind: AgentKind::Claude,
                    shape: AgentProcessShape::Launcher,
                },
            ),
            (
                "/bin/sh",
                "sh",
                vec!["sh", "/acorn/agent-wrappers/agy"],
                AgentProcessIdentity {
                    kind: AgentKind::Antigravity,
                    shape: AgentProcessShape::Launcher,
                },
            ),
            (
                "/opt/codex",
                "codex",
                vec!["codex"],
                AgentProcessIdentity {
                    kind: AgentKind::Codex,
                    shape: AgentProcessShape::Runtime,
                },
            ),
            (
                "/opt/claude",
                "claude",
                vec!["claude"],
                AgentProcessIdentity {
                    kind: AgentKind::Claude,
                    shape: AgentProcessShape::Runtime,
                },
            ),
            (
                r"C:\Program Files\nodejs\node.exe",
                "node.exe",
                vec![
                    r"C:\Program Files\nodejs\node.exe",
                    r"C:\Users\me\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\cli.js",
                ],
                AgentProcessIdentity {
                    kind: AgentKind::Claude,
                    shape: AgentProcessShape::Launcher,
                },
            ),
            (
                "/opt/agy",
                "agy",
                vec!["agy"],
                AgentProcessIdentity {
                    kind: AgentKind::Antigravity,
                    shape: AgentProcessShape::Runtime,
                },
            ),
            (
                "/opt/grok",
                "grok",
                vec!["grok"],
                AgentProcessIdentity {
                    kind: AgentKind::Grok,
                    shape: AgentProcessShape::Runtime,
                },
            ),
        ];

        for (exe, name, args, expected) in cases {
            let args = args.into_iter().map(str::to_string).collect::<Vec<_>>();
            assert_eq!(
                agent_process_identity_from_parts(Some(Path::new(exe)), Some(name), &args),
                Some(expected),
                "{args:?}",
            );
        }
    }

    #[test]
    fn provider_runtime_children_remain_independent_invocations() {
        let root = Pid::from_u32(1);
        let owner_runtime = Pid::from_u32(2);
        let nested_runtime = Pid::from_u32(3);
        let nested_launcher = Pid::from_u32(4);
        let nested_native = Pid::from_u32(5);
        let mut children = std::collections::HashMap::new();
        children.insert(root, vec![owner_runtime]);
        children.insert(owner_runtime, vec![nested_runtime, nested_launcher]);
        children.insert(nested_launcher, vec![nested_native]);

        let node_for_pid = |pid: Pid| match pid.as_u32() {
            2 | 3 | 5 => Some(runtime(AgentKind::Codex)),
            4 => Some(launcher(AgentKind::Codex)),
            _ => None,
        };
        let owners = collect_agent_processes_in_tree(
            &children,
            root,
            MappingScope::SessionOwners,
            node_for_pid,
        );
        assert_eq!(
            process_roles(owners),
            vec![
                (2, AgentKind::Codex, AgentProcessRole::Emit),
                (4, AgentKind::Codex, AgentProcessRole::Quarantine),
                (3, AgentKind::Codex, AgentProcessRole::Quarantine),
            ]
        );

        let all = collect_agent_processes_in_tree(
            &children,
            root,
            MappingScope::AllDescendants,
            node_for_pid,
        );
        assert_eq!(
            process_roles(all),
            vec![
                (2, AgentKind::Codex, AgentProcessRole::Emit),
                (4, AgentKind::Codex, AgentProcessRole::Emit),
                (3, AgentKind::Codex, AgentProcessRole::Emit),
            ]
        );
    }

    #[test]
    fn logical_agent_counts_collapse_launchers_but_keep_nested_invocations() {
        let cwd = PathBuf::from("/repo");
        let other_cwd = PathBuf::from("/other");
        let in_cwd = |kind, shape| AgentProcessNode {
            identity: AgentProcessIdentity { kind, shape },
            cwd: Some(cwd.clone()),
        };
        let processes = vec![
            // One wrapped Codex invocation: wrapper -> watcher and
            // wrapper -> Node launcher -> native runtime.
            observation(
                10,
                None,
                in_cwd(AgentKind::Codex, AgentProcessShape::Launcher),
            ),
            observation(
                11,
                Some(10),
                in_cwd(AgentKind::Codex, AgentProcessShape::Launcher),
            ),
            observation(
                12,
                Some(10),
                in_cwd(AgentKind::Codex, AgentProcessShape::Launcher),
            ),
            observation(
                13,
                Some(12),
                in_cwd(AgentKind::Codex, AgentProcessShape::Runtime),
            ),
            // An independent nested invocation behind an unrecognised tool
            // shell is a second logical Codex process.
            observation(
                15,
                Some(14),
                in_cwd(AgentKind::Codex, AgentProcessShape::Launcher),
            ),
            // A runtime spawning another launcher is also independent. The
            // native child belongs to that second launcher, not to pid 13.
            observation(
                16,
                Some(13),
                in_cwd(AgentKind::Codex, AgentProcessShape::Launcher),
            ),
            observation(
                17,
                Some(16),
                in_cwd(AgentKind::Codex, AgentProcessShape::Runtime),
            ),
            observation(
                20,
                None,
                in_cwd(AgentKind::Claude, AgentProcessShape::Launcher),
            ),
            observation(
                21,
                Some(20),
                in_cwd(AgentKind::Claude, AgentProcessShape::Runtime),
            ),
            observation(
                22,
                None,
                AgentProcessNode {
                    identity: AgentProcessIdentity {
                        kind: AgentKind::Claude,
                        shape: AgentProcessShape::Runtime,
                    },
                    cwd: Some(other_cwd.clone()),
                },
            ),
            observation(30, None, launcher(AgentKind::Antigravity)),
            observation(31, Some(30), launcher(AgentKind::Antigravity)),
            observation(32, Some(30), runtime(AgentKind::Antigravity)),
        ];

        let (claude, codex, antigravity, _) = logical_agent_process_counts(&processes);

        assert_eq!(codex.get(&cwd), Some(&3));
        assert_eq!(claude.get(&cwd), Some(&1));
        assert_eq!(claude.get(&other_cwd), Some(&1));
        assert_eq!(antigravity.get(&cwd), Some(&1));
    }

    #[test]
    fn logical_antigravity_counts_are_scoped_by_exact_cwd() {
        let cwd = PathBuf::from("/repo");
        let other_cwd = PathBuf::from("/other");
        let agy_in = |cwd: &Path| AgentProcessNode {
            identity: AgentProcessIdentity {
                kind: AgentKind::Antigravity,
                shape: AgentProcessShape::Runtime,
            },
            cwd: Some(cwd.to_path_buf()),
        };
        let processes = vec![
            observation(30, None, agy_in(&cwd)),
            observation(31, None, agy_in(&other_cwd)),
            observation(32, None, agy_in(&cwd)),
        ];

        let (_, _, antigravity, _) = logical_agent_process_counts(&processes);

        assert_eq!(antigravity.get(&cwd), Some(&2));
        assert_eq!(antigravity.get(&other_cwd), Some(&1));
    }

    #[test]
    fn logical_grok_counts_two_runtimes_and_collapses_a_wrapper() {
        let cwd = PathBuf::from("/repo");
        let grok_runtime = process_node("/opt/grok", "grok", &["grok"], "/repo");
        let grok_wrapper = process_node(
            "/bin/sh",
            "sh",
            &["sh", "/acorn/agent-wrappers/grok"],
            "/repo",
        );

        let two_tabs = vec![
            observation(1, None, grok_runtime.clone()),
            observation(2, None, grok_runtime.clone()),
        ];
        let (_, _, _, grok) = logical_agent_process_counts(&two_tabs);
        assert_eq!(grok.get(&cwd), Some(&2));

        let wrapped = vec![
            observation(10, None, grok_wrapper),
            observation(11, Some(10), grok_runtime),
        ];
        let (_, _, _, grok) = logical_agent_process_counts(&wrapped);
        assert_eq!(grok.get(&cwd), Some(&1));
    }

    #[test]
    fn process_tree_match_limit_fails_before_collecting_partial_results() {
        let root = Pid::from_u32(1);
        let first = Pid::from_u32(2);
        let second = Pid::from_u32(3);
        let mut children = std::collections::HashMap::new();
        children.insert(root, vec![first, second]);

        let exact = collect_agent_processes_in_tree_bounded(
            &children,
            root,
            MappingScope::AllDescendants,
            2,
            |pid| (pid != root).then(|| runtime(AgentKind::Codex)),
        );
        assert_eq!(exact.unwrap().len(), 2);

        let over = collect_agent_processes_in_tree_bounded(
            &children,
            root,
            MappingScope::AllDescendants,
            1,
            |pid| (pid != root).then(|| runtime(AgentKind::Codex)),
        );
        assert_eq!(over, Err(LiveAgentProcessLimitExceeded));
    }

    #[test]
    fn session_owner_scope_preserves_sibling_top_level_agents() {
        let root = Pid::from_u32(1);
        let codex = Pid::from_u32(2);
        let wrapper = Pid::from_u32(3);
        let claude = Pid::from_u32(4);
        let nested_codex = Pid::from_u32(5);
        let mut children = std::collections::HashMap::new();
        children.insert(root, vec![codex, wrapper]);
        children.insert(wrapper, vec![claude]);
        children.insert(codex, vec![nested_codex]);

        let mut owners =
            collect_agent_processes_in_tree(&children, root, MappingScope::SessionOwners, |pid| {
                match pid.as_u32() {
                    2 | 5 => Some(runtime(AgentKind::Codex)),
                    4 => Some(runtime(AgentKind::Claude)),
                    _ => None,
                }
            })
            .into_iter()
            .filter(|m| m.role == AgentProcessRole::Emit)
            .map(|m| (m.pid.as_u32(), m.kind))
            .collect::<Vec<_>>();
        owners.sort_by_key(|(pid, _)| *pid);

        assert_eq!(owners, vec![(2, AgentKind::Codex), (4, AgentKind::Claude)]);
    }

    #[test]
    fn session_owner_scope_handles_exec_replaced_shell_root() {
        let root_codex = Pid::from_u32(1);
        let tool_shell = Pid::from_u32(2);
        let nested_codex = Pid::from_u32(3);
        let mut children = std::collections::HashMap::new();
        children.insert(root_codex, vec![tool_shell]);
        children.insert(tool_shell, vec![nested_codex]);

        let owners = collect_agent_processes_in_tree(
            &children,
            root_codex,
            MappingScope::SessionOwners,
            |pid| match pid.as_u32() {
                1 | 3 => Some(runtime(AgentKind::Codex)),
                _ => None,
            },
        );

        assert_eq!(
            process_roles(owners),
            vec![
                (1, AgentKind::Codex, AgentProcessRole::Emit),
                (3, AgentKind::Codex, AgentProcessRole::Quarantine),
            ],
        );
    }

    #[test]
    fn session_owner_scope_excludes_nested_peer_provider() {
        let root = Pid::from_u32(1);
        let claude = Pid::from_u32(2);
        let tool_shell = Pid::from_u32(3);
        let nested_codex = Pid::from_u32(4);
        let mut children = std::collections::HashMap::new();
        children.insert(root, vec![claude]);
        children.insert(claude, vec![tool_shell]);
        children.insert(tool_shell, vec![nested_codex]);

        let owners =
            collect_agent_processes_in_tree(&children, root, MappingScope::SessionOwners, |pid| {
                match pid.as_u32() {
                    2 => Some(runtime(AgentKind::Claude)),
                    4 => Some(runtime(AgentKind::Codex)),
                    _ => None,
                }
            });

        assert_eq!(
            emitted_processes(owners.clone()),
            vec![(2, AgentKind::Claude)],
        );
        assert_eq!(
            process_roles(owners),
            vec![
                (2, AgentKind::Claude, AgentProcessRole::Emit),
                (4, AgentKind::Codex, AgentProcessRole::Quarantine),
            ],
        );
    }

    #[test]
    fn all_descendant_scope_keeps_nested_peer_provider_for_fork() {
        let root = Pid::from_u32(1);
        let claude = Pid::from_u32(2);
        let tool_shell = Pid::from_u32(3);
        let nested_codex = Pid::from_u32(4);
        let mut children = std::collections::HashMap::new();
        children.insert(root, vec![claude]);
        children.insert(claude, vec![tool_shell]);
        children.insert(tool_shell, vec![nested_codex]);

        let node_for_pid = |pid: Pid| match pid.as_u32() {
            2 => Some(runtime(AgentKind::Claude)),
            4 => Some(runtime(AgentKind::Codex)),
            _ => None,
        };

        let all = collect_agent_processes_in_tree(
            &children,
            root,
            MappingScope::AllDescendants,
            node_for_pid,
        );
        assert_eq!(
            process_roles(all),
            vec![
                (2, AgentKind::Claude, AgentProcessRole::Emit),
                (4, AgentKind::Codex, AgentProcessRole::Emit),
            ],
        );

        let owners = collect_agent_processes_in_tree(
            &children,
            root,
            MappingScope::SessionOwners,
            node_for_pid,
        );
        assert_eq!(
            emitted_processes(owners.clone()),
            vec![(2, AgentKind::Claude)],
        );
        assert_eq!(
            process_roles(owners),
            vec![
                (2, AgentKind::Claude, AgentProcessRole::Emit),
                (4, AgentKind::Codex, AgentProcessRole::Quarantine),
            ],
        );
    }

    #[test]
    fn uuid_v7_unix_millis_reads_codex_rollout_timestamp() {
        assert_eq!(
            uuid_v7_unix_millis("019e2001-3250-76b0-8410-2e073b38a2c1"),
            Some(1_778_653_409_872)
        );
        assert_eq!(
            uuid_v7_unix_millis("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"),
            None
        );
    }

    #[test]
    fn locate_codex_transcript_uses_uuid_date_dir() {
        use std::fs::{self, File};

        let root =
            std::env::temp_dir().join(format!("acorn-cxloc-{}", uuid::Uuid::new_v4().simple()));
        let sessions = root.join("sessions");
        let id = "019e2001-3250-76b0-8410-2e073b38a2c1";
        let day = codex_day_dirs_for_uuid(&sessions, id)
            .into_iter()
            .next()
            .unwrap();
        fs::create_dir_all(&day).unwrap();
        let expected = day.join(format!("rollout-2026-05-13T15-23-29-{id}.jsonl"));
        File::create(&expected).unwrap();

        let newer_day = sessions.join("2099").join("12").join("31");
        fs::create_dir_all(&newer_day).unwrap();
        File::create(
            newer_day
                .join("rollout-2099-12-31T00-00-00-11111111-2222-7333-8444-555555555555.jsonl"),
        )
        .unwrap();

        assert_eq!(
            locate_codex_transcript_in(&sessions, id).as_deref(),
            Some(expected.as_path())
        );

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn checked_provider_locators_treat_missing_roots_as_absence() {
        let root = std::env::temp_dir().join(format!(
            "acorn-provider-missing-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let codex_id = "019e2001-3250-76b0-8410-2e073b38a2c1";
        let antigravity_id = "17f38e8c-3a7e-408b-8c79-aef7432c0fd2";
        let grok_id = "0198c151-f3ee-7991-9768-741923bb6b50";

        assert_eq!(
            locate_codex_transcript_in_checked(&root, codex_id),
            Ok(None)
        );
        assert_eq!(
            locate_antigravity_transcript_in_checked(std::slice::from_ref(&root), antigravity_id,),
            Ok(None)
        );
        assert_eq!(locate_grok_transcript_in_checked(&root, grok_id), Ok(None));
    }

    #[cfg(unix)]
    #[test]
    fn checked_provider_locators_report_inaccessible_roots() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!(
            "acorn-provider-permission-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o000)).unwrap();

        // Privileged test runners can bypass mode bits. The direct error
        // contract is covered separately, so skip this filesystem proof there.
        let permission_bits_enforced = fs::read_dir(&root).is_err();
        let codex_id = "019e2001-3250-76b0-8410-2e073b38a2c1";
        let antigravity_id = "17f38e8c-3a7e-408b-8c79-aef7432c0fd2";
        let grok_id = "0198c151-f3ee-7991-9768-741923bb6b50";
        let codex = locate_codex_transcript_in_checked(&root, codex_id);
        let antigravity =
            locate_antigravity_transcript_in_checked(std::slice::from_ref(&root), antigravity_id);
        let grok = locate_grok_transcript_in_checked(&root, grok_id);
        let legacy_codex = locate_codex_transcript_in(&root, codex_id);
        let legacy_antigravity =
            locate_antigravity_transcript_in(std::slice::from_ref(&root), antigravity_id);
        let legacy_grok = locate_grok_transcript_in(&root, grok_id);

        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        fs::remove_dir_all(&root).unwrap();
        if !permission_bits_enforced {
            return;
        }

        for result in [codex, antigravity, grok] {
            assert!(matches!(
                result,
                Err(ProviderScanError::Access {
                    kind: std::io::ErrorKind::PermissionDenied,
                    ..
                })
            ));
        }
        assert_eq!(legacy_codex, None);
        assert_eq!(legacy_antigravity, None);
        assert_eq!(legacy_grok, None);
    }

    #[test]
    fn explicit_codex_resume_finds_transcript_before_first_append() {
        use std::fs::{self, File};
        use std::io::Write;

        let root =
            std::env::temp_dir().join(format!("acorn-cxresume-{}", uuid::Uuid::new_v4().simple()));
        let sessions = root.join("sessions");
        let cwd = root.join("repo");
        let id = "019e2001-3250-76b0-8410-2e073b38a2c1";
        let day = codex_day_dirs_for_uuid(&sessions, id)
            .into_iter()
            .next()
            .unwrap();
        fs::create_dir_all(&day).unwrap();
        fs::create_dir_all(&cwd).unwrap();

        let transcript = day.join(format!("rollout-2026-05-13T15-23-29-{id}.jsonl"));
        let mut file = File::create(&transcript).unwrap();
        writeln!(file, "{{\"payload\":{{\"cwd\":\"{}\"}}}}", cwd.display()).unwrap();

        let old_mtime = SystemTime::now() - Duration::from_secs(60);
        set_mtime(&transcript, old_mtime);
        let process_start = old_mtime + Duration::from_secs(30);

        let recent = find_recent_codex_jsonl(
            &cwd,
            Some(&sessions),
            SystemTime::UNIX_EPOCH,
            process_start,
            process_start,
            true,
            &HashSet::new(),
        );
        assert!(
            recent.is_none(),
            "mtime-based live matching rejects a resume before Codex appends"
        );

        let explicit = find_codex_jsonl_for_uuid(Some(&sessions), id, &HashSet::new());
        assert_eq!(explicit.map(|(_, found_id)| found_id).as_deref(), Some(id));

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn explicit_codex_resume_pairs_when_rollout_cwd_differs() {
        use std::fs::{self, File};
        use std::io::Write;

        let root =
            std::env::temp_dir().join(format!("acorn-cx-cwd-{}", uuid::Uuid::new_v4().simple()));
        let sessions = root.join("sessions");
        let process_cwd = root.join("main");
        let recorded_cwd = root.join("worktree");
        let id = "019e2001-3250-76b0-8410-2e073b38a2c1";
        let day = codex_day_dirs_for_uuid(&sessions, id)
            .into_iter()
            .next()
            .unwrap();
        fs::create_dir_all(&day).unwrap();
        fs::create_dir_all(&process_cwd).unwrap();

        let transcript = day.join(format!("rollout-2026-05-13T15-23-29-{id}.jsonl"));
        let mut file = File::create(&transcript).unwrap();
        writeln!(
            file,
            "{{\"payload\":{{\"cwd\":\"{}\"}}}}",
            recorded_cwd.display()
        )
        .unwrap();

        let explicit = find_codex_jsonl_for_uuid(Some(&sessions), id, &HashSet::new());
        assert_eq!(explicit.map(|(_, found_id)| found_id).as_deref(), Some(id));

        let recent = find_recent_codex_jsonl(
            &process_cwd,
            Some(&sessions),
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            SystemTime::now(),
            true,
            &HashSet::new(),
        );
        assert_eq!(
            recent, None,
            "recency pairing keeps a rollout whose cwd is another checkout"
        );

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn extracts_uuid_from_antigravity_transcript_path() {
        let path = Path::new(
            "/Users/me/.gemini/antigravity/brain/17f38e8c-3a7e-408b-8c79-aef7432c0fd2/.system_generated/logs/transcript.jsonl",
        );
        assert_eq!(
            antigravity_uuid_from_transcript_path(path).as_deref(),
            Some("17f38e8c-3a7e-408b-8c79-aef7432c0fd2")
        );
    }

    #[test]
    fn locates_antigravity_transcript_by_brain_id() {
        use std::fs::{self, File};

        let root = std::env::temp_dir().join(format!(
            "acorn-antigravity-locate-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let brain_root = root.join("brain");
        let id = "17f38e8c-3a7e-408b-8c79-aef7432c0fd2";
        let logs = brain_root.join(id).join(".system_generated").join("logs");
        fs::create_dir_all(&logs).unwrap();
        let transcript = logs.join("transcript.jsonl");
        File::create(&transcript).unwrap();

        assert_eq!(
            locate_antigravity_transcript_in(&[brain_root], id),
            Some(transcript)
        );
        assert!(locate_antigravity_transcript_in(&[], "not-a-uuid").is_none());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn locates_grok_transcript_and_rejects_hidden_or_mismatched_summaries() {
        use std::fs::{self, File};

        let root = std::env::temp_dir().join(format!(
            "acorn-grok-locate-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let sessions = root.join("sessions");
        let id = "0198c151-f3ee-7991-9768-741923bb6b50";
        let session_dir = sessions.join("encoded-cwd").join(id);
        fs::create_dir_all(&session_dir).unwrap();
        let transcript = session_dir.join("updates.jsonl");
        File::create(&transcript).unwrap();
        fs::write(
            session_dir.join("summary.json"),
            serde_json::to_vec(&serde_json::json!({
                "info": { "id": id, "cwd": "/repo" },
                "generated_title": "Grok support",
                "hidden": false,
                "session_kind": "main"
            }))
            .unwrap(),
        )
        .unwrap();

        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        assert_eq!(
            locate_grok_transcript_in_budgeted(&sessions, id, &mut budget)
                .unwrap()
                .as_deref(),
            Some(transcript.as_path())
        );

        fs::write(
            session_dir.join("summary.json"),
            serde_json::to_vec(&serde_json::json!({
                "info": { "id": id, "cwd": "/repo" },
                "hidden": true,
                "session_kind": "main"
            }))
            .unwrap(),
        )
        .unwrap();
        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        assert_eq!(
            locate_grok_transcript_in_budgeted(&sessions, id, &mut budget).unwrap(),
            None
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn locates_grok_transcript_when_summary_json_is_unreadable() {
        use std::fs::{self, File};

        let root = std::env::temp_dir().join(format!(
            "acorn-grok-summary-race-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let sessions = root.join("sessions");
        let id = "0198c151-f3ee-7991-9768-741923bb6b50";
        let session_dir = sessions.join("encoded-cwd").join(id);
        fs::create_dir_all(&session_dir).unwrap();
        let transcript = session_dir.join("updates.jsonl");
        File::create(&transcript).unwrap();
        fs::write(session_dir.join("summary.json"), b"{").unwrap();

        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        assert_eq!(
            locate_grok_transcript_in_budgeted(&sessions, id, &mut budget)
                .unwrap()
                .as_deref(),
            Some(transcript.as_path()),
            "a mid-write summary must not hide a UUID-named grok transcript"
        );

        fs::remove_dir_all(root).unwrap();
    }

    fn write_grok_session(
        sessions_root: &Path,
        cwd: &Path,
        id: &str,
        hidden: bool,
        is_subagent: bool,
    ) -> PathBuf {
        use std::fs::{self, File};

        let session_dir = sessions_root.join(grok_cwd_bucket(cwd)).join(id);
        fs::create_dir_all(&session_dir).unwrap();
        let updates = session_dir.join("updates.jsonl");
        File::create(&updates).unwrap();
        fs::write(
            session_dir.join("summary.json"),
            serde_json::to_vec(&serde_json::json!({
                "info": { "id": id, "cwd": cwd.display().to_string() },
                "hidden": hidden,
                "session_kind": if is_subagent { "subagent" } else { "main" },
            }))
            .unwrap(),
        )
        .unwrap();
        updates
    }

    #[test]
    fn grok_recency_pairing_stays_inside_the_cwd_bucket() {
        let root = std::env::temp_dir().join(format!(
            "acorn-grok-bucket-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let sessions = root.join("sessions");
        let cwd = Path::new("/repo/a");
        let other = Path::new("/repo/b");
        let ours = "0198c151-f3ee-7991-9768-741923bb6b50";
        let theirs = "0198c151-f3ee-7991-9768-741923bb6b51";
        let ours_path = write_grok_session(&sessions, cwd, ours, false, false);
        write_grok_session(&sessions, other, theirs, false, false);

        let now = SystemTime::now();
        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        let found = find_recent_grok_jsonl_budgeted(
            cwd,
            Some(&sessions),
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            now,
            false,
            &HashSet::new(),
            &mut budget,
        )
        .unwrap();
        assert_eq!(
            found
                .as_ref()
                .map(|(path, id)| (path.as_path(), id.as_str())),
            Some((ours_path.as_path(), ours))
        );

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn grok_recency_falls_back_when_the_encoded_bucket_is_missing() {
        use std::fs::{self, File};

        let root = std::env::temp_dir().join(format!(
            "acorn-grok-fallback-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let sessions = root.join("sessions");
        let cwd = Path::new("/repo/a");
        let id = "0198c151-f3ee-7991-9768-741923bb6b50";
        let session_dir = sessions.join("not-the-encoded-bucket").join(id);
        fs::create_dir_all(&session_dir).unwrap();
        let updates = session_dir.join("updates.jsonl");
        File::create(&updates).unwrap();
        fs::write(
            session_dir.join("summary.json"),
            serde_json::to_vec(&serde_json::json!({
                "info": { "id": id, "cwd": cwd.display().to_string() },
                "hidden": false,
                "session_kind": "main",
            }))
            .unwrap(),
        )
        .unwrap();

        let now = SystemTime::now();
        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        let found = find_recent_grok_jsonl_budgeted(
            cwd,
            Some(&sessions),
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            now,
            false,
            &HashSet::new(),
            &mut budget,
        )
        .unwrap();
        assert_eq!(
            found
                .as_ref()
                .map(|(path, found_id)| (path.as_path(), found_id.as_str())),
            Some((updates.as_path(), id))
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn grok_explicit_uuid_pairing_stays_in_the_process_cwd() {
        let root = std::env::temp_dir().join(format!(
            "acorn-grok-uuid-cwd-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let sessions = root.join("sessions");
        let cwd_a = Path::new("/repo/a");
        let cwd_b = Path::new("/repo/b");
        let id = "0198c151-f3ee-7991-9768-741923bb6b50";
        let path_a = write_grok_session(&sessions, cwd_a, id, false, false);

        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        let from_a = find_grok_jsonl_for_uuid_budgeted(
            Some(&sessions),
            id,
            Some(cwd_a),
            &HashSet::new(),
            &mut budget,
        )
        .unwrap();
        assert_eq!(
            from_a
                .as_ref()
                .map(|(path, found_id)| (path.as_path(), found_id.as_str())),
            Some((path_a.as_path(), id))
        );

        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        let from_b = find_grok_jsonl_for_uuid_budgeted(
            Some(&sessions),
            id,
            Some(cwd_b),
            &HashSet::new(),
            &mut budget,
        )
        .unwrap();
        assert_eq!(
            from_b, None,
            "uuid in another cwd must not pin this process"
        );

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn explicit_resume_accepts_a_registered_worktree_cwd() {
        let (_guard, root) = canonical_temp("resume-worktree");
        let (main, worktree) = repo_with_linked_worktree(&root);
        let id = "0198c151-f3ee-7991-9768-741923bb6b50";
        let sessions = root.join("sessions");
        let grok_path = write_grok_session(&sessions, &worktree, id, false, false);

        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        let paired = find_grok_jsonl_for_uuid_budgeted(
            Some(&sessions),
            id,
            Some(&main),
            &HashSet::new(),
            &mut budget,
        )
        .unwrap();
        assert_eq!(
            paired
                .as_ref()
                .map(|(path, found_id)| (path.as_path(), found_id.as_str())),
            Some((grok_path.as_path(), id))
        );

        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        let recent = find_recent_grok_jsonl_budgeted(
            &main,
            Some(&sessions),
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            SystemTime::now(),
            true,
            &HashSet::new(),
            &mut budget,
        )
        .unwrap();
        assert_eq!(recent, None, "recency pairing stays inside the process cwd");

        let projects = root.join("projects");
        let claude_dir = projects.join("worktree-slug");
        std::fs::create_dir_all(&claude_dir).unwrap();
        let claude_path = claude_dir.join(format!("{id}.jsonl"));
        std::fs::write(
            &claude_path,
            format!("{{\"cwd\":\"{}\"}}\n", worktree.display()),
        )
        .unwrap();
        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        let claude = find_claude_jsonl_for_uuid_budgeted(
            &main,
            Some(&projects),
            id,
            &HashSet::new(),
            &mut budget,
        )
        .unwrap();
        assert_eq!(
            claude
                .as_ref()
                .map(|(path, found_id)| (path.as_path(), found_id.as_str())),
            Some((claude_path.as_path(), id))
        );
        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        let claude_recent = find_recent_claude_jsonl_budgeted(
            &main,
            Some(&projects),
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            SystemTime::now(),
            true,
            &HashSet::new(),
            &mut budget,
        )
        .unwrap();
        assert_eq!(claude_recent, None);
        assert!(same_repository_linked_worktree(&worktree, &worktree));
        assert!(!same_repository_linked_worktree(&worktree, &main));

        std::fs::remove_dir_all(&worktree).unwrap();
        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        assert!(
            find_grok_jsonl_for_uuid_budgeted(
                Some(&sessions),
                id,
                Some(&main),
                &HashSet::new(),
                &mut budget,
            )
            .unwrap()
            .is_some(),
            "a deleted worktree checkout still pairs while git lists it"
        );

        write_grok_session(&sessions, &worktree, id, true, false);
        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        assert_eq!(
            find_grok_jsonl_for_uuid_budgeted(
                Some(&sessions),
                id,
                Some(&main),
                &HashSet::new(),
                &mut budget,
            )
            .unwrap(),
            None,
            "a hidden grok session stays unpaired"
        );
    }

    #[test]
    fn explicit_resume_rejects_a_worktree_from_another_repository() {
        let (_guard, root) = canonical_temp("resume-other-repo");
        let (main, _) = repo_with_linked_worktree(&root.join("ours"));
        let (_, foreign) = repo_with_linked_worktree(&root.join("theirs"));
        let sessions = root.join("sessions");
        let id = "0198c151-f3ee-7991-9768-741923bb6b50";
        write_grok_session(&sessions, &foreign, id, false, false);

        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        assert_eq!(
            find_grok_jsonl_for_uuid_budgeted(
                Some(&sessions),
                id,
                Some(&main),
                &HashSet::new(),
                &mut budget,
            )
            .unwrap(),
            None
        );

        let projects = root.join("projects");
        let dir = projects.join("foreign");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(format!("{id}.jsonl")),
            format!("{{\"cwd\":\"{}\"}}\n", foreign.display()),
        )
        .unwrap();
        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        assert_eq!(
            find_claude_jsonl_for_uuid_budgeted(
                &main,
                Some(&projects),
                id,
                &HashSet::new(),
                &mut budget,
            )
            .unwrap(),
            None
        );
    }

    struct RemoveOnDrop(PathBuf);

    impl Drop for RemoveOnDrop {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn canonical_temp(label: &str) -> (RemoveOnDrop, PathBuf) {
        let root =
            std::env::temp_dir().join(format!("acorn-{label}-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root).unwrap();
        let canonical = root.canonicalize().expect("canonicalize temp dir");
        (RemoveOnDrop(canonical.clone()), canonical)
    }

    fn repo_with_linked_worktree(root: &Path) -> (PathBuf, PathBuf) {
        let main = root.join("repo");
        let worktree = main.join(".acorn").join("worktrees").join("feature");
        std::fs::create_dir_all(&main).unwrap();
        git_command(&main, &["init"]);
        std::fs::write(main.join("README"), "hi").unwrap();
        git_command(&main, &["add", "README"]);
        git_command(&main, &["commit", "-m", "init"]);
        git_command(
            &main,
            &[
                "worktree",
                "add",
                "-b",
                "feature",
                worktree.to_str().expect("utf-8 worktree path"),
            ],
        );
        (main, worktree)
    }

    fn git_command(cwd: &Path, args: &[&str]) {
        let empty_config = cwd.join(".empty-gitconfig");
        if !empty_config.exists() {
            std::fs::write(&empty_config, "").unwrap();
        }
        let status = std::process::Command::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", &empty_config)
            .env("GIT_CONFIG_SYSTEM", &empty_config)
            .env("GIT_AUTHOR_NAME", "acorn")
            .env("GIT_AUTHOR_EMAIL", "acorn@example.com")
            .env("GIT_COMMITTER_NAME", "acorn")
            .env("GIT_COMMITTER_EMAIL", "acorn@example.com")
            .status()
            .unwrap_or_else(|error| panic!("spawn git {args:?}: {error}"));
        assert!(status.success(), "git {args:?} failed in {}", cwd.display());
    }

    #[test]
    fn grok_unreadable_summary_is_not_claimed_from_another_cwd() {
        use std::fs;

        let root = std::env::temp_dir().join(format!(
            "acorn-grok-unread-cwd-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let sessions = root.join("sessions");
        let cwd_a = Path::new("/repo/a");
        let cwd_b = Path::new("/repo/b");
        let id = "0198c151-f3ee-7991-9768-741923bb6b50";
        let path_a = write_grok_session(&sessions, cwd_a, id, false, false);
        fs::write(path_a.parent().unwrap().join("summary.json"), b"{").unwrap();

        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        let from_a = find_grok_jsonl_for_uuid_budgeted(
            Some(&sessions),
            id,
            Some(cwd_a),
            &HashSet::new(),
            &mut budget,
        )
        .unwrap();
        assert_eq!(
            from_a
                .as_ref()
                .map(|(path, found_id)| (path.as_path(), found_id.as_str())),
            Some((path_a.as_path(), id)),
            "the preferred cwd bucket may keep a UUID whose summary is mid-write"
        );

        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        let from_b = find_grok_jsonl_for_uuid_budgeted(
            Some(&sessions),
            id,
            Some(cwd_b),
            &HashSet::new(),
            &mut budget,
        )
        .unwrap();
        assert_eq!(
            from_b, None,
            "an unreadable summary in another cwd must not pin this process"
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn grok_live_pairing_requires_resume_uuid_when_cwd_has_two_groks() {
        let root =
            std::env::temp_dir().join(format!("acorn-grok-sole-{}", uuid::Uuid::new_v4().simple()));
        let sessions = root.join("sessions");
        let cwd = Path::new("/repo");
        let ours = "0198c151-f3ee-7991-9768-741923bb6b50";
        let sibling = "0198c151-f3ee-7991-9768-741923bb6b51";
        let ours_path = write_grok_session(&sessions, cwd, ours, false, false);
        write_grok_session(&sessions, cwd, sibling, false, false);

        let now = SystemTime::now();
        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        let guessed = pair_live_grok_transcript(
            cwd,
            Some(&sessions),
            None,
            false,
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            now,
            false,
            &HashSet::new(),
            &HashSet::new(),
            &mut budget,
        )
        .unwrap();
        assert_eq!(guessed, None, "two groks in one cwd must not recency-pair");

        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        let pinned = pair_live_grok_transcript(
            cwd,
            Some(&sessions),
            Some(ours),
            false,
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            now,
            false,
            &HashSet::new(),
            &HashSet::new(),
            &mut budget,
        )
        .unwrap();
        assert_eq!(
            pinned
                .as_ref()
                .map(|(path, id)| (path.as_path(), id.as_str())),
            Some((ours_path.as_path(), ours))
        );

        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        let sole = pair_live_grok_transcript(
            cwd,
            Some(&sessions),
            None,
            true,
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            now,
            false,
            &HashSet::new(),
            &HashSet::new(),
            &mut budget,
        )
        .unwrap();
        assert!(sole.is_some(), "a sole grok may still pair by recency");

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn grok_manifest_pins_transcript_id_by_pid_and_cwd() {
        let root = std::env::temp_dir().join(format!(
            "acorn-grok-manifest-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let sessions = root.join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        let cwd = Path::new("/repo");
        let ours = "0198c151-f3ee-7991-9768-741923bb6b50";
        let started = SystemTime::UNIX_EPOCH + Duration::from_secs(1_760_000_000);
        let opened = "2025-10-09T08:53:20Z"; // the same second the process started
        std::fs::write(
            root.join(GROK_ACTIVE_SESSIONS_FILE),
            serde_json::to_vec(&serde_json::json!([
                {"session_id": "0198c151-f3ee-7991-9768-741923bb6b51", "pid": 41,
                 "cwd": "/repo", "opened_at": opened},
                {"session_id": ours, "pid": 42, "cwd": "/repo", "opened_at": opened},
                {"session_id": "../../escape", "pid": 43, "cwd": "/repo", "opened_at": opened},
                {"session_id": "0198c151-f3ee-7991-9768-741923bb6b52", "pid": 44,
                 "cwd": "/repo", "opened_at": "2020-01-01T00:00:00Z"},
                {"session_id": "0198c151-f3ee-7991-9768-741923bb6b53", "pid": 45, "cwd": "/repo"},
            ]))
            .unwrap(),
        )
        .unwrap();

        assert_eq!(
            grok_manifest_transcript_id(Some(&sessions), 42, cwd, started).as_deref(),
            Some(ours)
        );
        assert_eq!(
            grok_manifest_transcript_id(Some(&sessions), 42, Path::new("/elsewhere"), started),
            None,
            "a reused pid running in another cwd must not steal the pin"
        );
        assert_eq!(
            grok_manifest_transcript_id(Some(&sessions), 43, cwd, started),
            None,
            "a non-uuid session id must not become a path component"
        );
        // Grok leaves rows behind for processes that have exited, so a pid the
        // OS recycled must not inherit the dead session's conversation.
        assert_eq!(
            grok_manifest_transcript_id(Some(&sessions), 44, cwd, started),
            None,
            "a row opened before this process started belongs to a dead grok"
        );
        assert_eq!(
            grok_manifest_transcript_id(Some(&sessions), 45, cwd, started),
            None,
            "a row with no opened_at cannot be proven to be ours"
        );
        assert_eq!(
            grok_manifest_transcript_id(Some(&sessions), 99, cwd, started),
            None
        );
        assert_eq!(grok_manifest_transcript_id(None, 42, cwd, started), None);

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn grok_manifest_lists_same_process_sessions_newest_first() {
        let root = std::env::temp_dir().join(format!(
            "acorn-grok-manifest-rows-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let sessions = root.join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        let cwd = Path::new("/repo");
        let started = SystemTime::UNIX_EPOCH + Duration::from_secs(1_760_000_000);
        let older = "0198c151-f3ee-7991-9768-741923bb6b51";
        let newer = "0198c151-f3ee-7991-9768-741923bb6b52";
        std::fs::write(
            root.join(GROK_ACTIVE_SESSIONS_FILE),
            serde_json::to_vec(&serde_json::json!([
                {"session_id": older, "pid": 42, "cwd": "/repo", "opened_at": "2025-10-09T08:53:20Z"},
                {"session_id": "0198c151-f3ee-7991-9768-741923bb6b53", "pid": 99,
                 "cwd": "/repo", "opened_at": "2025-10-09T08:53:21Z"},
                {"session_id": newer, "pid": 42, "cwd": "/repo", "opened_at": "2025-10-09T08:53:30Z"},
                {"session_id": newer, "pid": 42, "cwd": "/repo", "opened_at": "2025-10-09T08:53:30Z"},
                {"session_id": "not-a-uuid", "pid": 42, "cwd": "/repo", "opened_at": "2025-10-09T08:53:31Z"},
            ]))
            .unwrap(),
        )
        .unwrap();

        assert_eq!(
            grok_manifest_session_ids(Some(&sessions), 42, cwd, started),
            vec![newer.to_string(), older.to_string()]
        );
        assert_eq!(
            grok_manifest_transcript_id(Some(&sessions), 42, cwd, started).as_deref(),
            Some(newer)
        );

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn parse_claude_roster_workers_skips_rows_that_cannot_be_classified() {
        let bytes = serde_json::to_vec(&serde_json::json!({
            "proto": 1,
            "workers": {
                "c9258f49": {
                    "sessionId": "c9258f49-835e-4db5-b7ef-800199ad469a",
                    "pid": 13196,
                    "cwd": "/repo/acorn"
                },
                "badid": {
                    "sessionId": "not-a-uuid",
                    "pid": 1,
                    "cwd": "/repo"
                },
                "nopid": {
                    "sessionId": "1d25b655-c80d-4d20-93b0-cea2ed0bbe6c",
                    "cwd": "/repo"
                },
                "emptycwd": {
                    "sessionId": "66442718-0ceb-4318-8e05-3eabff29bec5",
                    "pid": 4,
                    "cwd": ""
                }
            }
        }))
        .unwrap();

        assert_eq!(
            parse_claude_roster_workers(&bytes),
            vec![ClaudeRosterWorker {
                session_id: "c9258f49-835e-4db5-b7ef-800199ad469a".to_string(),
                pid: 13196,
                cwd: PathBuf::from("/repo/acorn"),
            }]
        );
        assert!(parse_claude_roster_workers(b"not-json").is_empty());
        assert!(parse_claude_roster_workers(b"{}").is_empty());
    }

    #[test]
    fn shares_git_common_dir_matches_a_linked_worktree() {
        let root = std::env::temp_dir().join(format!(
            "acorn-git-common-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let repo = root.join("repo");
        let git = repo.join(".git");
        let gitdir = git.join("worktrees").join("feature");
        let worktree = root.join("worktree");
        std::fs::create_dir_all(&gitdir).unwrap();
        std::fs::create_dir_all(&worktree).unwrap();
        std::fs::write(
            worktree.join(".git"),
            "gitdir: ../repo/.git/worktrees/feature\n",
        )
        .unwrap();
        std::fs::write(gitdir.join("commondir"), "../..\n").unwrap();
        let other = root.join("other");
        std::fs::create_dir_all(other.join(".git")).unwrap();
        let plain = root.join("plain");
        std::fs::create_dir_all(&plain).unwrap();

        assert!(shares_git_common_dir(&repo, &worktree));
        assert!(shares_git_common_dir(&repo.join("src"), &worktree));
        assert!(!shares_git_common_dir(&repo, &other));
        assert!(shares_git_common_dir(&plain, &plain));
        assert!(!shares_git_common_dir(&plain, &repo));
        assert!(!shares_git_common_dir(Path::new(""), &repo));

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn codex_open_child_thread_ids_returns_open_edges_for_the_parent() {
        let root = std::env::temp_dir().join(format!(
            "acorn-codex-edges-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("state_5.sqlite");
        let parent = "11111111-1111-4111-8111-111111111111";
        let open_child = "22222222-2222-4222-8222-222222222222";
        let closed_child = "33333333-3333-4333-8333-333333333333";
        let other_child = "44444444-4444-4444-8444-444444444444";
        let conn = rusqlite::Connection::open(&database).unwrap();
        conn.execute_batch(&format!(
            "CREATE TABLE thread_spawn_edges (
                parent_thread_id TEXT NOT NULL,
                child_thread_id TEXT NOT NULL PRIMARY KEY,
                status TEXT NOT NULL
            );
            INSERT INTO thread_spawn_edges VALUES
                ('{parent}', '{open_child}', 'open'),
                ('{parent}', '{closed_child}', 'closed'),
                ('{parent}', 'not-a-uuid', 'open'),
                ('99999999-9999-4999-8999-999999999999', '{other_child}', 'open');"
        ))
        .unwrap();
        drop(conn);

        assert_eq!(
            codex_open_child_thread_ids(&database, parent),
            vec![open_child.to_string()]
        );
        assert!(codex_open_child_thread_ids(&database, "not-a-uuid").is_empty());
        assert!(codex_open_child_thread_ids(&root.join("missing.sqlite"), parent).is_empty());

        let capped = root.join("capped.sqlite");
        let conn = rusqlite::Connection::open(&capped).unwrap();
        conn.execute_batch(
            "CREATE TABLE thread_spawn_edges (
                parent_thread_id TEXT NOT NULL,
                child_thread_id TEXT NOT NULL PRIMARY KEY,
                status TEXT NOT NULL
            );",
        )
        .unwrap();
        for index in 0..40 {
            let child = format!("00000000-0000-4000-8000-{index:012}");
            conn.execute(
                "INSERT INTO thread_spawn_edges VALUES (?1, ?2, 'open')",
                rusqlite::params![parent, child],
            )
            .unwrap();
        }
        drop(conn);
        assert_eq!(codex_open_child_thread_ids(&capped, parent).len(), 32);

        let empty = root.join("empty.sqlite");
        rusqlite::Connection::open(&empty).unwrap();
        assert!(codex_open_child_thread_ids(&empty, parent).is_empty());

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn claude_lookup_falls_back_to_cwd_metadata_when_slug_dir_differs() {
        use std::fs::{self, File};
        use std::io::Write;

        let root = std::env::temp_dir().join(format!(
            "acorn-claude-cwd-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let projects = root.join("projects");
        let unexpected_slug = projects.join("-Users-me-project-with-alt-encoding");
        let cwd = root.join("repo");
        fs::create_dir_all(&unexpected_slug).unwrap();
        fs::create_dir_all(&cwd).unwrap();

        let id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let transcript = unexpected_slug.join(format!("{id}.jsonl"));
        let mut file = File::create(&transcript).unwrap();
        writeln!(
            file,
            "{}",
            serde_json::json!({
                "sessionId": id,
                "cwd": cwd.display().to_string(),
            })
        )
        .unwrap();

        let found = find_recent_claude_jsonl(
            &cwd,
            Some(&projects),
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
            true,
            &HashSet::new(),
        );

        assert_eq!(found.map(|(_, found_id)| found_id).as_deref(), Some(id));
        fs::remove_dir_all(&root).unwrap();
    }

    /// `newest_subdir` must pick the chronologically latest date dir
    /// regardless of filesystem mtime quirks. Lexicographic ordering on
    /// the date components (YYYY → MM → DD) is what makes that work.
    #[test]
    fn newest_subdir_picks_lexicographically_greatest() {
        use std::fs;
        let base = std::env::temp_dir().join(format!(
            "acorn-newest-subdir-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&base).unwrap();
        for name in &["2025", "2026", "2024"] {
            fs::create_dir(base.join(name)).unwrap();
        }
        let picked = newest_subdir(&base).unwrap();
        assert_eq!(picked.file_name().unwrap(), "2026");
        fs::remove_dir_all(&base).unwrap();
    }

    /// Process start-time and transcript mtime both round to seconds on
    /// macOS sysinfo. Same-second values must still match: a process
    /// that started in the same second as its transcript was created
    /// should pair with that transcript, not skip it.
    #[test]
    fn pick_newest_unassigned_jsonl_includes_same_second_mtime() {
        use std::fs::{self, File};
        let dir =
            std::env::temp_dir().join(format!("acorn-mtime-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        let jsonl = dir.join("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
        File::create(&jsonl).unwrap();
        let mtime = fs::metadata(&jsonl).unwrap().modified().unwrap();
        // Process start equals transcript mtime → must include (>=).
        let result = pick_newest_unassigned_jsonl(
            &dir,
            SystemTime::UNIX_EPOCH,
            mtime,
            mtime,
            true,
            &HashSet::new(),
        );
        assert!(
            result.is_some(),
            "transcript with mtime == process_start must be a valid pair"
        );
        // Process started one second after the transcript → exclude.
        let later = mtime + Duration::from_secs(1);
        let result_later = pick_newest_unassigned_jsonl(
            &dir,
            SystemTime::UNIX_EPOCH,
            later,
            later,
            true,
            &HashSet::new(),
        );
        assert!(
            result_later.is_none(),
            "transcript predating the process must be excluded"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Backdate a file's mtime so dormancy scenarios don't need real
    /// sleeps. Birth time (btime) cannot be set after the fact, so tests
    /// still create files in real birth order (with a >1s gap — both
    /// btime and sysinfo start times round to seconds on macOS).
    fn set_mtime(path: &Path, t: SystemTime) {
        let f = std::fs::File::options().write(true).open(path).unwrap();
        f.set_times(std::fs::FileTimes::new().set_modified(t))
            .unwrap();
    }

    const A_UUID: &str = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const B_UUID: &str = "11111111-2222-3333-4444-555555555555";
    const C_UUID: &str = "66666666-7777-8888-9999-aaaaaaaaaaaa";

    /// Create transcripts A then B (distinct birth seconds) and return
    /// (dir, a_path, b_path, b_mtime).
    fn two_transcripts(tag: &str) -> (PathBuf, PathBuf, PathBuf, SystemTime) {
        use std::fs::{self, File};
        let dir =
            std::env::temp_dir().join(format!("acorn-{tag}-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        let a = dir.join(format!("{A_UUID}.jsonl"));
        File::create(&a).unwrap();
        std::thread::sleep(Duration::from_millis(1100));
        let b = dir.join(format!("{B_UUID}.jsonl"));
        File::create(&b).unwrap();
        let b_mtime = fs::metadata(&b).unwrap().modified().unwrap();
        (dir, a, b, b_mtime)
    }

    fn three_transcripts(tag: &str) -> (PathBuf, PathBuf, PathBuf, PathBuf, SystemTime) {
        use std::fs::{self, File};
        let dir =
            std::env::temp_dir().join(format!("acorn-{tag}-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        let a = dir.join(format!("{A_UUID}.jsonl"));
        File::create(&a).unwrap();
        std::thread::sleep(Duration::from_millis(1100));
        let b = dir.join(format!("{B_UUID}.jsonl"));
        File::create(&b).unwrap();
        std::thread::sleep(Duration::from_millis(1100));
        let c = dir.join(format!("{C_UUID}.jsonl"));
        File::create(&c).unwrap();
        let c_mtime = fs::metadata(&c).unwrap().modified().unwrap();
        (dir, a, b, c, c_mtime)
    }

    /// `claude /new` keeps the same process alive but opens a fresh
    /// transcript born long after the process started. Birth-proximity
    /// alone would pin forever to the first JSONL; once the anchor has
    /// gone dormant and the successor is the file being written right
    /// now, the pairing must roll forward so a tab title / resume cursor
    /// tracks the live conversation.
    #[test]
    fn pick_newest_unassigned_jsonl_follows_dormant_new_rotation() {
        let (dir, a, _b, b_mtime) = two_transcripts("newrot");
        // A stopped being written a minute ago; B was written just now.
        let a_mtime = b_mtime - Duration::from_secs(60);
        set_mtime(&a, a_mtime);
        let process_start = a_mtime;
        let now = b_mtime;
        let picked = pick_newest_unassigned_jsonl(
            &dir,
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            true,
            &HashSet::new(),
        );
        assert_eq!(
            picked.map(|(_, id)| id).as_deref(),
            Some(B_UUID),
            "dormant anchor must roll forward to the hot post-/new transcript"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The dormancy gate must not steal a still-hot sibling transcript:
    /// when the birth-anchored pick is still being written (a concurrent
    /// claude in the same cwd), a newer-born file is left alone even
    /// though it exists. Only a dormant anchor rolls forward.
    #[test]
    fn pick_newest_unassigned_jsonl_keeps_hot_anchor_over_newer_sibling() {
        use std::fs;
        let (dir, a, _b, b_mtime) = two_transcripts("hotanchor");
        let a_mtime = fs::metadata(&a).unwrap().modified().unwrap();
        let process_start = a_mtime;
        // `now` is right at the sibling's write → the anchor is still
        // within the dormancy window, so it stays paired.
        let now = b_mtime;
        let picked = pick_newest_unassigned_jsonl(
            &dir,
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            true,
            &HashSet::new(),
        );
        assert_eq!(
            picked.map(|(_, id)| id).as_deref(),
            Some(A_UUID),
            "a hot anchor must not roll forward to a newer-born sibling file"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A transcript left behind by an exited sibling tab (or a one-shot
    /// `claude -p` run) is later-born but cold. A dormant anchor must NOT
    /// adopt it — only a successor that is actively being written (hot)
    /// can be our own post-/new file.
    #[test]
    fn pick_newest_unassigned_jsonl_ignores_cold_leftover_sibling_file() {
        let (dir, a, b, b_mtime_real) = two_transcripts("coldsib");
        // Anchor went quiet 60s ago; the leftover stopped 30s ago. Both
        // cold relative to `now`.
        let a_mtime = b_mtime_real - Duration::from_secs(60);
        let b_mtime = b_mtime_real - Duration::from_secs(30);
        set_mtime(&a, a_mtime);
        set_mtime(&b, b_mtime);
        let process_start = a_mtime;
        let now = b_mtime_real;
        let picked = pick_newest_unassigned_jsonl(
            &dir,
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            true,
            &HashSet::new(),
        );
        assert_eq!(
            picked.map(|(_, id)| id).as_deref(),
            Some(A_UUID),
            "a cold leftover file must never be adopted by a dormant anchor"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// With `allow_rotation: false` (a second live claude shares the cwd,
    /// or the completed-run path) the rotation must not fire even when
    /// the anchor is dormant and a hot successor exists — the hot file
    /// may belong to the other process.
    #[test]
    fn pick_newest_unassigned_jsonl_skips_rotation_when_not_sole_agent() {
        let (dir, a, _b, b_mtime) = two_transcripts("norot");
        let a_mtime = b_mtime - Duration::from_secs(60);
        set_mtime(&a, a_mtime);
        let process_start = a_mtime;
        let now = b_mtime;
        let picked = pick_newest_unassigned_jsonl(
            &dir,
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            false,
            &HashSet::new(),
        );
        assert_eq!(
            picked.map(|(_, id)| id).as_deref(),
            Some(A_UUID),
            "rotation must stay off when the process is not the sole claude in cwd"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Owner-scoped resume markers must not advance to a nested
    /// same-provider transcript that is still hot after the nested process
    /// exits. The quarantine is represented as an assigned/reserved path for
    /// the owner matcher, so the dormant parent anchor stays selected instead
    /// of rotating forward to the nested successor.
    #[test]
    fn owner_quarantine_blocks_hot_nested_successor_after_exit() {
        let (dir, a, b, b_mtime) = two_transcripts("owner-quarantine-hot");
        let a_mtime = b_mtime - Duration::from_secs(60);
        set_mtime(&a, a_mtime);
        let mut reserved = HashSet::new();
        reserved.insert(b);

        let picked = pick_newest_unassigned_jsonl(
            &dir,
            SystemTime::UNIX_EPOCH,
            a_mtime,
            b_mtime,
            true,
            &reserved,
        );
        assert_eq!(
            picked.map(|(_, id)| id).as_deref(),
            Some(A_UUID),
            "owner marker must not rotate to a quarantined hot nested transcript"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A resumed parent transcript can have an old birth time but a fresh
    /// mtime. A nested transcript born closer to the parent process start must
    /// not win the birth-proximity anchor when it is quarantined.
    #[test]
    fn owner_quarantine_blocks_nested_anchor_for_resumed_parent() {
        let (dir, a, b, b_mtime) = two_transcripts("owner-quarantine-anchor");
        set_mtime(&a, b_mtime);
        let mut reserved = HashSet::new();
        reserved.insert(b);

        let picked = pick_newest_unassigned_jsonl(
            &dir,
            SystemTime::UNIX_EPOCH,
            b_mtime,
            b_mtime,
            true,
            &reserved,
        );
        assert_eq!(
            picked.map(|(_, id)| id).as_deref(),
            Some(A_UUID),
            "owner marker must keep the resumed parent transcript when the nested anchor is reserved"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Reserving a nested transcript must not disable a clearly separate
    /// top-level `/new` successor. The reserved nested file is skipped, and
    /// normal owner rotation can still advance from the dormant parent anchor
    /// to the unreserved hot successor.
    #[test]
    fn owner_quarantine_preserves_unreserved_top_level_new_rotation() {
        let (dir, a, b, _c, c_mtime) = three_transcripts("owner-quarantine-new");
        let a_mtime = c_mtime - Duration::from_secs(60);
        set_mtime(&a, a_mtime);
        let mut reserved = HashSet::new();
        reserved.insert(b);

        let picked = pick_newest_unassigned_jsonl(
            &dir,
            SystemTime::UNIX_EPOCH,
            a_mtime,
            c_mtime,
            true,
            &reserved,
        );
        assert_eq!(
            picked.map(|(_, id)| id).as_deref(),
            Some(C_UUID),
            "owner /new should still advance to an unreserved hot successor"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// When a nested same-provider agent was just observed, owner rotation is
    /// blocked briefly for that session/provider/cwd scope. That closes the
    /// two-scan hole where a nested agent performs `/new`, exits, and leaves an
    /// unreserved hot successor behind.
    #[test]
    fn owner_rotation_block_prevents_unreserved_nested_successor() {
        let (dir, a, b, _c, c_mtime) = three_transcripts("owner-rotation-block");
        let a_mtime = c_mtime - Duration::from_secs(60);
        set_mtime(&a, a_mtime);
        let mut reserved = HashSet::new();
        reserved.insert(b);

        let picked = pick_newest_unassigned_jsonl(
            &dir,
            SystemTime::UNIX_EPOCH,
            a_mtime,
            c_mtime,
            false,
            &reserved,
        );
        assert_eq!(
            picked.map(|(_, id)| id).as_deref(),
            Some(A_UUID),
            "rotation block must keep the parent anchor while a nested /new successor is ambiguous"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn owner_quarantine_is_scoped_to_observing_session() {
        use std::fs::{self, File};
        let dir = std::env::temp_dir().join(format!(
            "acorn-quarantine-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{A_UUID}.jsonl"));
        File::create(&path).unwrap();
        let session_a = uuid::Uuid::new_v4();
        let session_b = uuid::Uuid::new_v4();

        remember_owner_quarantined_path(session_a, &path);
        let active = active_owner_quarantined_paths(SystemTime::now());
        assert!(active
            .get(&session_a)
            .is_some_and(|paths| paths.contains(&path)));
        assert!(!active
            .get(&session_b)
            .is_some_and(|paths| paths.contains(&path)));

        release_owner_quarantined_path(session_a, &path);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Quarantined paths must not outlive their usefulness: every
    /// mtime-based picker rejects transcripts older than
    /// `RECENCY_WINDOW_SECS`, so once a quarantined file ages out of that
    /// window its entry is evicted from the global map instead of
    /// lingering for the life of the process (session ids are ephemeral
    /// and never reused, so nothing else would ever clear it).
    #[test]
    fn owner_quarantine_evicts_entries_aged_out_of_recency_window() {
        use std::fs::{self, File};
        let dir = std::env::temp_dir().join(format!(
            "acorn-quarantine-evict-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let stale = dir.join(format!("{A_UUID}.jsonl"));
        let hot = dir.join(format!("{B_UUID}.jsonl"));
        File::create(&stale).unwrap();
        File::create(&hot).unwrap();
        let stale_session = uuid::Uuid::new_v4();
        let hot_session = uuid::Uuid::new_v4();

        remember_owner_quarantined_path(stale_session, &stale);
        remember_owner_quarantined_path(hot_session, &hot);
        let now = SystemTime::now();
        set_mtime(&stale, now - Duration::from_secs(RECENCY_WINDOW_SECS + 60));

        let active = active_owner_quarantined_paths(now);
        assert!(
            !active.contains_key(&stale_session),
            "an aged-out quarantined path must not appear in the active view"
        );
        assert!(
            active
                .get(&hot_session)
                .is_some_and(|paths| paths.contains(&hot)),
            "a still-recent quarantined path must survive the prune"
        );
        assert!(
            !owner_transcript_quarantine()
                .lock()
                .contains_key(&stale_session),
            "the stale session entry must be evicted from the global map"
        );

        release_owner_quarantined_path(hot_session, &hot);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn owner_rotation_quarantine_is_scoped_by_session_provider_and_cwd() {
        let session_a = uuid::Uuid::new_v4();
        let session_b = uuid::Uuid::new_v4();
        let cwd_a = Path::new("/tmp/acorn-a");
        let cwd_b = Path::new("/tmp/acorn-b");
        let scope_a = owner_rotation_scope(session_a, AgentKind::Codex, cwd_a);
        let same_session_other_cwd = owner_rotation_scope(session_a, AgentKind::Codex, cwd_b);
        let other_session_same_cwd = owner_rotation_scope(session_b, AgentKind::Codex, cwd_a);

        remember_owner_rotation_quarantine(&scope_a, SystemTime::now());
        let active = active_owner_rotation_quarantines(SystemTime::now());
        assert!(active.contains(&scope_a));
        assert!(!active.contains(&same_session_other_cwd));
        assert!(!active.contains(&other_session_same_cwd));

        owner_rotation_quarantine().lock().remove(&scope_a);
    }

    /// Codex `/new` keeps the same process alive and opens a fresh
    /// rollout, exactly like claude — and the successor must match the
    /// process's cwd, so a hot later-born rollout from another directory
    /// is never adopted.
    #[test]
    fn find_recent_codex_jsonl_rotates_within_cwd_only() {
        use std::fs::{self, File};
        use std::io::Write;

        let root =
            std::env::temp_dir().join(format!("acorn-cxrot-{}", uuid::Uuid::new_v4().simple()));
        let day = root.join("sessions").join("2026").join("06").join("10");
        fs::create_dir_all(&day).unwrap();
        let cwd = root.join("repo");
        let other_cwd = root.join("elsewhere");

        let write_rollout = |name: &str, transcript_cwd: &Path| {
            let path = day.join(name);
            let mut f = File::create(&path).unwrap();
            writeln!(
                f,
                "{{\"payload\":{{\"cwd\":\"{}\"}}}}",
                transcript_cwd.display()
            )
            .unwrap();
            path
        };
        // Birth order: A, then B (ours, post-/new), then decoy C in a
        // different cwd born last — if the cwd filter broke, C would win
        // the successor pick.
        let a = write_rollout(
            "rollout-2026-06-10T10-00-00-019e2001-3250-76b0-8410-2e073b38a2c1.jsonl",
            &cwd,
        );
        std::thread::sleep(Duration::from_millis(1100));
        let b = write_rollout(
            "rollout-2026-06-10T10-00-01-019e2001-3250-76b0-8410-2e073b38a2c2.jsonl",
            &cwd,
        );
        std::thread::sleep(Duration::from_millis(1100));
        let decoy = write_rollout(
            "rollout-2026-06-10T10-00-02-019e2001-3250-76b0-8410-2e073b38a2c3.jsonl",
            &other_cwd,
        );
        let now = fs::metadata(&decoy).unwrap().modified().unwrap();
        // A dormant; B and the decoy hot.
        let a_mtime = now - Duration::from_secs(60);
        set_mtime(&a, a_mtime);
        set_mtime(&b, now);
        let process_start = a_mtime;

        let picked = find_recent_codex_jsonl(
            &cwd,
            Some(&root.join("sessions")),
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            true,
            &HashSet::new(),
        );
        assert_eq!(
            picked.map(|(_, id)| id).as_deref(),
            Some("019e2001-3250-76b0-8410-2e073b38a2c2"),
            "dormant codex anchor must roll forward to the hot same-cwd rollout"
        );

        let pinned = find_recent_codex_jsonl(
            &cwd,
            Some(&root.join("sessions")),
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            false,
            &HashSet::new(),
        );
        assert_eq!(
            pinned.map(|(_, id)| id).as_deref(),
            Some("019e2001-3250-76b0-8410-2e073b38a2c1"),
            "rotation must stay off when not the sole codex in cwd"
        );

        fs::remove_dir_all(&root).unwrap();
    }

    /// Codex Desktop shares `~/.codex/sessions` with the terminal CLI. Its
    /// rollouts carry `originator: "Codex Desktop"` and can never belong to
    /// an Acorn PTY session, so live pairing must skip them even when the
    /// cwd matches.
    #[test]
    fn find_recent_codex_jsonl_ignores_gui_host_rollouts() {
        use std::fs::{self, File};
        use std::io::Write;

        let root =
            std::env::temp_dir().join(format!("acorn-cxgui-{}", uuid::Uuid::new_v4().simple()));
        let day = root.join("sessions").join("2026").join("06").join("10");
        fs::create_dir_all(&day).unwrap();
        let cwd = root.join("repo");

        let write_rollout = |name: &str, originator: Option<&str>| {
            let path = day.join(name);
            let mut f = File::create(&path).unwrap();
            match originator {
                Some(originator) => writeln!(
                    f,
                    "{{\"payload\":{{\"cwd\":\"{}\",\"originator\":\"{originator}\"}}}}",
                    cwd.display()
                )
                .unwrap(),
                None => writeln!(f, "{{\"payload\":{{\"cwd\":\"{}\"}}}}", cwd.display()).unwrap(),
            }
            path
        };

        let desktop = write_rollout(
            "rollout-2026-06-10T10-00-00-019e2001-3250-76b0-8410-2e073b38a2d1.jsonl",
            Some("Codex Desktop"),
        );
        let now = fs::metadata(&desktop).unwrap().modified().unwrap();
        let process_start = now - Duration::from_secs(5);

        let picked = find_recent_codex_jsonl(
            &cwd,
            Some(&root.join("sessions")),
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            false,
            &HashSet::new(),
        );
        assert!(
            picked.is_none(),
            "a GUI-host rollout must never pair with a terminal codex process"
        );

        let tui = write_rollout(
            "rollout-2026-06-10T10-00-01-019e2001-3250-76b0-8410-2e073b38a2d2.jsonl",
            Some("codex-tui"),
        );
        set_mtime(&tui, now);
        let picked = find_recent_codex_jsonl(
            &cwd,
            Some(&root.join("sessions")),
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            false,
            &HashSet::new(),
        );
        assert_eq!(
            picked.map(|(_, id)| id).as_deref(),
            Some("019e2001-3250-76b0-8410-2e073b38a2d2"),
            "the tui rollout must win with the GUI-host sibling filtered out"
        );

        // Rollouts predating the originator field stay eligible.
        let legacy = write_rollout(
            "rollout-2026-06-10T10-00-02-019e2001-3250-76b0-8410-2e073b38a2d3.jsonl",
            None,
        );
        set_mtime(&legacy, now);
        let picked = find_recent_codex_jsonl(
            &cwd,
            Some(&root.join("sessions")),
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            false,
            &HashSet::new(),
        );
        assert!(
            picked.is_some(),
            "legacy rollouts without originator must remain eligible"
        );

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn codex_rollout_lineage_stops_after_root_session_metadata() {
        use std::fs::{self, File};
        use std::io::Write;

        let path = std::env::temp_dir().join(format!(
            "acorn-codex-lineage-{}.jsonl",
            uuid::Uuid::new_v4().simple()
        ));
        let mut file = File::create(&path).unwrap();
        writeln!(
            file,
            "{}",
            serde_json::json!({
                "type": "session_meta",
                "payload": {
                    "id": "019e2001-3250-76b0-8410-2e073b38a2e1",
                    "cwd": "/tmp/repo",
                    "source": "cli",
                }
            })
        )
        .unwrap();
        file.write_all(&vec![b'x'; PROVIDER_SCAN_LIMITS.line_bytes + 1])
            .unwrap();
        drop(file);

        assert_eq!(
            codex_rollout_lineage(&path),
            Some(CodexRolloutLineage::Root)
        );

        fs::remove_file(path).unwrap();
    }

    #[test]
    fn find_recent_codex_owner_jsonl_does_not_rotate_to_same_process_subagent() {
        use std::fs::{self, File};
        use std::io::Write;

        let root = std::env::temp_dir().join(format!(
            "acorn-cxsubagent-owner-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let day = root.join("sessions").join("2026").join("06").join("10");
        fs::create_dir_all(&day).unwrap();
        let cwd = root.join("repo");
        let parent_id = "019e2001-3250-76b0-8410-2e073b38a2e1";
        let child_id = "019e2001-3250-76b0-8410-2e073b38a2e2";

        let write_rollout = |id: &str, source: serde_json::Value, parent: Option<&str>| {
            let path = day.join(format!("rollout-2026-06-10T10-00-00-{id}.jsonl"));
            let mut file = File::create(&path).unwrap();
            writeln!(
                file,
                "{}",
                serde_json::json!({
                    "type": "session_meta",
                    "payload": {
                        "id": id,
                        "cwd": cwd,
                        "originator": "codex-tui",
                        "source": source,
                        "parent_thread_id": parent,
                    }
                })
            )
            .unwrap();
            path
        };

        let parent = write_rollout(parent_id, serde_json::json!("cli"), None);
        std::thread::sleep(Duration::from_millis(1100));
        let child = write_rollout(
            child_id,
            serde_json::json!({
                "subagent": {
                    "thread_spawn": {
                        "parent_thread_id": parent_id,
                        "depth": 1
                    }
                }
            }),
            Some(parent_id),
        );
        let now = fs::metadata(&child).unwrap().modified().unwrap();
        let process_start = now - Duration::from_secs(DORMANT_TRANSCRIPT_SECS + 120);
        set_mtime(&parent, process_start + Duration::from_secs(1));

        let picked = find_recent_codex_owner_jsonl(
            &cwd,
            Some(&root.join("sessions")),
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            true,
            &HashSet::new(),
        );
        assert_eq!(
            picked.map(|(_, id)| id).as_deref(),
            Some(parent_id),
            "a hot same-process subagent must not look like a /new owner rotation"
        );

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn completed_codex_owner_resolution_ignores_subagent_rollout() {
        use std::fs::{self, File};
        use std::io::Write;

        let root = std::env::temp_dir().join(format!(
            "acorn-cxsubagent-complete-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let day = root.join("sessions").join("2026").join("06").join("10");
        fs::create_dir_all(&day).unwrap();
        let cwd = root.join("repo");
        let parent_id = "019e2001-3250-76b0-8410-2e073b38a2f1";
        let child_id = "019e2001-3250-76b0-8410-2e073b38a2f2";

        for (id, source, parent) in [
            (parent_id, serde_json::json!("cli"), None),
            (
                child_id,
                serde_json::json!({
                    "subagent": {
                        "thread_spawn": {
                            "parent_thread_id": parent_id,
                            "depth": 1
                        }
                    }
                }),
                Some(parent_id),
            ),
        ] {
            let path = day.join(format!("rollout-2026-06-10T10-00-00-{id}.jsonl"));
            let mut file = File::create(path).unwrap();
            writeln!(
                file,
                "{}",
                serde_json::json!({
                    "type": "session_meta",
                    "payload": {
                        "id": id,
                        "cwd": cwd,
                        "originator": "codex-tui",
                        "source": source,
                        "parent_thread_id": parent,
                    }
                })
            )
            .unwrap();
        }
        let process_start = SystemTime::now() - Duration::from_secs(5);

        let resolved = find_completed_codex_jsonl(
            &cwd,
            Some(&root.join("sessions")),
            SystemTime::UNIX_EPOCH,
            process_start,
        );
        assert_eq!(
            resolved.map(|(_, id)| id).as_deref(),
            Some(parent_id),
            "a child rollout must not make the owner fallback ambiguous"
        );

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn completed_resumed_codex_resolution_accepts_subagent_rollout() {
        use std::fs::{self, File};
        use std::io::Write;

        let root = std::env::temp_dir().join(format!(
            "acorn-cxsubagent-resumed-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let day = root.join("sessions").join("2026").join("06").join("10");
        fs::create_dir_all(&day).unwrap();
        let cwd = root.join("repo");
        let parent_id = "019e2001-3250-76b0-8410-2e073b38a2f1";
        let parent = day.join(format!("rollout-2026-06-10T09-59-59-{parent_id}.jsonl"));
        let mut parent_file = File::create(&parent).unwrap();
        writeln!(
            parent_file,
            "{}",
            serde_json::json!({
                "type": "session_meta",
                "payload": {
                    "id": parent_id,
                    "cwd": cwd,
                    "originator": "codex-tui",
                    "source": "cli"
                }
            })
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(1100));
        let child_id = "019e2001-3250-76b0-8410-2e073b38a2f3";
        let child = day.join(format!("rollout-2026-06-10T10-00-00-{child_id}.jsonl"));
        let mut file = File::create(&child).unwrap();
        writeln!(
            file,
            "{}",
            serde_json::json!({
                "type": "session_meta",
                "payload": {
                    "id": child_id,
                    "cwd": cwd,
                    "originator": "codex-tui",
                    "source": {
                        "subagent": {
                            "thread_spawn": {
                                "parent_thread_id": parent_id,
                                "depth": 1
                            }
                        }
                    }
                }
            })
        )
        .unwrap();
        let process_start = SystemTime::now();
        std::thread::sleep(Duration::from_millis(1100));
        let nested_id = "019e2001-3250-76b0-8410-2e073b38a2f4";
        let nested = day.join(format!("rollout-2026-06-10T10-00-01-{nested_id}.jsonl"));
        let mut nested_file = File::create(&nested).unwrap();
        writeln!(
            nested_file,
            "{}",
            serde_json::json!({
                "type": "session_meta",
                "payload": {
                    "id": nested_id,
                    "cwd": cwd,
                    "originator": "codex-tui",
                    "source": {
                        "subagent": {
                            "thread_spawn": {
                                "parent_thread_id": child_id,
                                "depth": 2
                            }
                        }
                    }
                }
            })
        )
        .unwrap();
        let now = fs::metadata(&nested).unwrap().modified().unwrap();
        set_mtime(&child, now);
        set_mtime(&parent, process_start - Duration::from_secs(1));

        let resolved = find_completed_resumed_codex_jsonl(
            &cwd,
            Some(&root.join("sessions")),
            SystemTime::UNIX_EPOCH,
            process_start,
        );
        assert_eq!(
            resolved,
            Some((child.clone(), child_id.to_string())),
            "a newer child of the resumed rollout must not take over the owner marker"
        );

        set_mtime(&parent, now);
        let live = find_recent_resumed_codex_jsonl(
            &cwd,
            Some(&root.join("sessions")),
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            true,
            &HashSet::new(),
        );
        assert_eq!(
            live,
            Some((child, child_id.to_string())),
            "a hot historical parent and newer child must not displace the resumed boundary"
        );

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn resumed_codex_resolution_scans_older_date_directories() {
        use std::fs::{self, File};
        use std::io::Write;

        let root = std::env::temp_dir().join(format!(
            "acorn-cxresume-old-day-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let sessions = root.join("sessions");
        let old_day = sessions.join("2025").join("12").join("31");
        let new_day = sessions.join("2026").join("07").join("15");
        fs::create_dir_all(&old_day).unwrap();
        fs::create_dir_all(&new_day).unwrap();
        let cwd = root.join("repo");
        let owner_id = "019e2001-3250-76b0-8410-2e073b38a2f3";
        let owner = old_day.join(format!("rollout-2025-12-31T23-59-59-{owner_id}.jsonl"));
        let mut owner_file = File::create(&owner).unwrap();
        writeln!(
            owner_file,
            "{}",
            serde_json::json!({
                "type": "session_meta",
                "payload": {
                    "id": owner_id,
                    "cwd": cwd,
                    "originator": "codex-tui",
                    "source": {
                        "subagent": {
                            "thread_spawn": {
                                "parent_thread_id": "019e2001-3250-76b0-8410-2e073b38a2f1",
                                "depth": 1
                            }
                        }
                    }
                }
            })
        )
        .unwrap();

        let unrelated_id = "019e2001-3250-76b0-8410-2e073b38a2f9";
        let unrelated = new_day.join(format!("rollout-2026-07-15T10-00-00-{unrelated_id}.jsonl"));
        let mut unrelated_file = File::create(&unrelated).unwrap();
        writeln!(
            unrelated_file,
            "{}",
            serde_json::json!({
                "type": "session_meta",
                "payload": {
                    "id": unrelated_id,
                    "cwd": root.join("other-repo"),
                    "originator": "codex-tui",
                    "source": "cli"
                }
            })
        )
        .unwrap();

        let process_start = SystemTime::now() - Duration::from_secs(5);
        let now = SystemTime::now();
        set_mtime(&owner, now);
        set_mtime(&unrelated, now);

        let completed = find_completed_resumed_codex_jsonl(
            &cwd,
            Some(&sessions),
            SystemTime::UNIX_EPOCH,
            process_start,
        );
        assert_eq!(completed, Some((owner.clone(), owner_id.to_string())));

        let live = find_recent_resumed_codex_jsonl(
            &cwd,
            Some(&sessions),
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            true,
            &HashSet::new(),
        );
        assert_eq!(live, Some((owner, owner_id.to_string())));

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn resumed_codex_resolution_excludes_descendants_born_in_the_first_second() {
        use std::fs::{self, File};
        use std::io::Write;

        let root = std::env::temp_dir().join(format!(
            "acorn-cxresume-first-second-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let sessions = root.join("sessions");
        let day = sessions.join("2026").join("07").join("15");
        fs::create_dir_all(&day).unwrap();
        let owner_id = "019e2001-3250-76b0-8410-2e073b38a2f3";
        let owner = day.join(format!("rollout-owner-{owner_id}.jsonl"));
        File::create(&owner).unwrap();
        let child_id = "019e2001-3250-76b0-8410-2e073b38a2f4";
        let child = day.join(format!("rollout-child-{child_id}.jsonl"));
        let mut child_file = File::create(&child).unwrap();
        writeln!(
            child_file,
            "{}",
            serde_json::json!({
                "type": "session_meta",
                "payload": {
                    "id": child_id,
                    "source": {
                        "subagent": {
                            "thread_spawn": {
                                "parent_thread_id": owner_id,
                                "depth": 1
                            }
                        }
                    }
                }
            })
        )
        .unwrap();

        let process_start = SystemTime::UNIX_EPOCH + Duration::from_secs(10_000);
        let mut candidates = vec![
            TranscriptCandidate {
                path: owner,
                birth: process_start - Duration::from_secs(60),
                mtime: process_start + Duration::from_secs(1),
                uuid: owner_id.to_string(),
            },
            TranscriptCandidate {
                path: child,
                birth: process_start + Duration::from_millis(500),
                mtime: process_start + Duration::from_secs(1),
                uuid: child_id.to_string(),
            },
        ];

        let mut budget = ProviderScanBudget::new(PROVIDER_SCAN_LIMITS);
        retain_resumed_codex_roots(&mut candidates, &sessions, process_start, &mut budget).unwrap();

        assert_eq!(
            candidates
                .iter()
                .map(|candidate| candidate.uuid.as_str())
                .collect::<Vec<_>>(),
            vec![owner_id]
        );

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn explicit_codex_resume_can_select_subagent_rollout() {
        use std::fs::{self, File};
        use std::io::Write;

        let root = std::env::temp_dir().join(format!(
            "acorn-cxsubagent-explicit-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let sessions = root.join("sessions");
        let child_id = "019e2001-3250-76b0-8410-2e073b38a2f3";
        let day = codex_day_dirs_for_uuid(&sessions, child_id)
            .into_iter()
            .next()
            .unwrap();
        fs::create_dir_all(&day).unwrap();
        let child = day.join(format!("rollout-2026-06-10T10-00-00-{child_id}.jsonl"));
        let mut file = File::create(&child).unwrap();
        writeln!(
            file,
            "{}",
            serde_json::json!({
                "type": "session_meta",
                "payload": {
                    "id": child_id,
                    "cwd": "/tmp/repo",
                    "originator": "codex-tui",
                    "source": {
                        "subagent": {
                            "thread_spawn": {
                                "parent_thread_id": "019e2001-3250-76b0-8410-2e073b38a2f1",
                                "depth": 1
                            }
                        }
                    }
                }
            })
        )
        .unwrap();

        let resolved = find_codex_jsonl_for_uuid(Some(&sessions), child_id, &HashSet::new());
        assert_eq!(resolved, Some((child, child_id.to_string())));

        fs::remove_dir_all(&root).unwrap();
    }

    /// Backs `find_agent_run_transcript`, the path-returning form the
    /// status poll's codex marker fallback consumes: the resolver must
    /// hand back the rollout path alongside the id.
    #[test]
    fn find_completed_codex_jsonl_returns_path_and_id() {
        use std::fs::{self, File};
        use std::io::Write;

        let root =
            std::env::temp_dir().join(format!("acorn-cxlive-{}", uuid::Uuid::new_v4().simple()));
        let day = root.join("sessions").join("2026").join("06").join("10");
        fs::create_dir_all(&day).unwrap();
        let cwd = root.join("repo");

        let id = "019e2001-3250-76b0-8410-2e073b38a2f1";
        let rollout = day.join(format!("rollout-2026-06-10T10-00-00-{id}.jsonl"));
        let mut f = File::create(&rollout).unwrap();
        writeln!(
            f,
            "{{\"payload\":{{\"cwd\":\"{}\",\"originator\":\"codex-tui\"}}}}",
            cwd.display()
        )
        .unwrap();
        let now = fs::metadata(&rollout).unwrap().modified().unwrap();
        let process_start = now - Duration::from_secs(5);

        let resolved = find_completed_codex_jsonl(
            &cwd,
            Some(&root.join("sessions")),
            SystemTime::UNIX_EPOCH,
            process_start,
        );
        assert_eq!(
            resolved,
            Some((rollout.clone(), id.to_string())),
            "resolver must return both the rollout path and its id"
        );

        fs::remove_dir_all(&root).unwrap();
    }

    /// The completed-run resolver refuses ambiguous matches, so a GUI-host
    /// rollout in the same cwd would otherwise turn one legitimate
    /// candidate into two and resolve nothing.
    #[test]
    fn find_completed_codex_jsonl_ignores_gui_host_rollouts() {
        use std::fs::{self, File};
        use std::io::Write;

        let root =
            std::env::temp_dir().join(format!("acorn-cxguic-{}", uuid::Uuid::new_v4().simple()));
        let day = root.join("sessions").join("2026").join("06").join("10");
        fs::create_dir_all(&day).unwrap();
        let cwd = root.join("repo");

        let write_rollout = |name: &str, originator: &str| {
            let path = day.join(name);
            let mut f = File::create(&path).unwrap();
            writeln!(
                f,
                "{{\"payload\":{{\"cwd\":\"{}\",\"originator\":\"{originator}\"}}}}",
                cwd.display()
            )
            .unwrap();
            path
        };

        write_rollout(
            "rollout-2026-06-10T10-00-00-019e2001-3250-76b0-8410-2e073b38a2e1.jsonl",
            "Codex Desktop",
        );
        let exec = write_rollout(
            "rollout-2026-06-10T10-00-01-019e2001-3250-76b0-8410-2e073b38a2e2.jsonl",
            "codex_exec",
        );
        let now = fs::metadata(&exec).unwrap().modified().unwrap();
        let process_start = now - Duration::from_secs(5);

        let resolved = find_completed_codex_jsonl(
            &cwd,
            Some(&root.join("sessions")),
            SystemTime::UNIX_EPOCH,
            process_start,
        );
        assert_eq!(
            resolved.map(|(_, id)| id).as_deref(),
            Some("019e2001-3250-76b0-8410-2e073b38a2e2"),
            "GUI-host rollouts must not break the unique-candidate policy"
        );

        fs::remove_dir_all(&root).unwrap();
    }

    /// Antigravity `/new` keeps the same `agy` process alive and creates a
    /// fresh brain conversation. Built-in subagents also create hot brains,
    /// so only the CLI owner cursor may authorize a rotation successor.
    #[test]
    fn antigravity_rotation_selects_cached_owner_among_hot_brains() {
        use std::fs::{self, File};

        let root =
            std::env::temp_dir().join(format!("acorn-agrot-{}", uuid::Uuid::new_v4().simple()));
        let brain = root.join("brain");
        let make_brain = |uuid: &str| {
            let t = brain
                .join(uuid)
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            fs::create_dir_all(t.parent().unwrap()).unwrap();
            File::create(&t).unwrap();
            t
        };
        let a_id = "17f38e8c-3a7e-408b-8c79-aef7432c0fd2";
        let new_owner_id = "28a49f9d-4b8f-419c-9d8a-bf0854310e03";
        let subagent_id = "39b50aae-5c90-42ad-ae9b-c01965421f14";
        let a = make_brain(a_id);
        std::thread::sleep(Duration::from_millis(1100));
        let new_owner = make_brain(new_owner_id);
        std::thread::sleep(Duration::from_millis(1100));
        let subagent = make_brain(subagent_id);
        let now = fs::metadata(&subagent).unwrap().modified().unwrap();
        let a_mtime = now - Duration::from_secs(60);
        set_mtime(&a, a_mtime);
        let process_start = a_mtime;

        let picked = find_recent_antigravity_jsonl(
            &[brain.clone()],
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            true,
            Some(new_owner_id),
            &HashSet::new(),
        );
        assert_eq!(
            picked.map(|(_, id)| id).as_deref(),
            Some(new_owner_id),
            "the cached owner must win even when a newer subagent brain is hot"
        );

        for owner_cursor in [
            None,
            Some(a_id),
            Some("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"),
        ] {
            let pinned = find_recent_antigravity_jsonl(
                &[brain.clone()],
                SystemTime::UNIX_EPOCH,
                process_start,
                now,
                true,
                owner_cursor,
                &HashSet::new(),
            );
            assert_eq!(
                pinned.map(|(_, id)| id).as_deref(),
                Some(a_id),
                "missing, unchanged, or unknown owner cursor must pin the anchor"
            );
        }

        let multiple_agents = find_recent_antigravity_jsonl(
            &[brain],
            SystemTime::UNIX_EPOCH,
            process_start,
            now,
            false,
            Some(new_owner_id),
            &HashSet::new(),
        );
        assert_eq!(multiple_agents.map(|(_, id)| id).as_deref(), Some(a_id));

        assert!(new_owner.is_file());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn antigravity_owner_cursor_reads_exact_cwd_and_valid_uuid() {
        use std::fs;

        let root =
            std::env::temp_dir().join(format!("acorn-agcursor-{}", uuid::Uuid::new_v4().simple()));
        let cache = root.join("antigravity-cli").join("cache");
        fs::create_dir_all(&cache).unwrap();
        let cwd = root.join("repo");
        let other = root.join("repo-other");
        let id = "28a49f9d-4b8f-419c-9d8a-bf0854310e03";
        let other_id = "39b50aae-5c90-42ad-ae9b-c01965421f14";
        let cursors = std::collections::HashMap::from([
            (cwd.to_string_lossy().into_owned(), id.to_string()),
            (other.to_string_lossy().into_owned(), other_id.to_string()),
        ]);
        fs::write(
            cache.join("last_conversations.json"),
            serde_json::to_vec(&cursors).unwrap(),
        )
        .unwrap();

        let loaded = load_antigravity_owner_cursors(Some(&root));
        assert_eq!(
            antigravity_owner_cursor_id(&loaded, &cwd).as_deref(),
            Some(id)
        );
        assert_eq!(
            antigravity_owner_cursor_id(&loaded, &other).as_deref(),
            Some(other_id),
            "each top-level cwd must read only its own continuation cursor"
        );
        assert_eq!(
            antigravity_owner_cursor_id(&loaded, &root.join("missing")),
            None
        );
        fs::write(cache.join("last_conversations.json"), "not-json").unwrap();
        assert!(load_antigravity_owner_cursors(Some(&root)).is_empty());

        fs::OpenOptions::new()
            .write(true)
            .open(cache.join("last_conversations.json"))
            .unwrap()
            .set_len(PROVIDER_SCAN_LIMITS.head_bytes as u64 + 1)
            .unwrap();
        assert!(load_antigravity_owner_cursors(Some(&root)).is_empty());

        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn antigravity_owner_cursor_rejects_symlinked_cache() {
        use std::fs;
        use std::os::unix::fs::symlink;

        let root =
            std::env::temp_dir().join(format!("acorn-agcursor-{}", uuid::Uuid::new_v4().simple()));
        let cache = root.join("antigravity-cli").join("cache");
        fs::create_dir_all(&cache).unwrap();
        let outside = root.join("outside.json");
        fs::write(&outside, "{}").unwrap();
        symlink(&outside, cache.join("last_conversations.json")).unwrap();

        assert!(load_antigravity_owner_cursors(Some(&root)).is_empty());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn completed_codex_run_requires_one_matching_cwd() {
        use std::fs::{self, File};
        use std::io::Write;

        let root =
            std::env::temp_dir().join(format!("acorn-codex-{}", uuid::Uuid::new_v4().simple()));
        let day = root.join("sessions").join("2026").join("06").join("02");
        fs::create_dir_all(&day).unwrap();
        let cwd = root.join("repo");
        let matching_id = "019e2001-3250-76b0-8410-2e073b38a2c1";
        let matching = day.join(format!("rollout-2026-06-02T10-00-00-{matching_id}.jsonl"));
        let mut file = File::create(&matching).unwrap();
        writeln!(file, "{{\"payload\":{{\"cwd\":\"{}\"}}}}", cwd.display()).unwrap();

        let found = find_completed_codex_jsonl(
            &cwd,
            Some(&root.join("sessions")),
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
        );
        assert_eq!(found.map(|(_, id)| id).as_deref(), Some(matching_id));

        let other_id = "019e2001-3250-76b0-8410-2e073b38a2c2";
        let other = day.join(format!("rollout-2026-06-02T10-00-01-{other_id}.jsonl"));
        let mut file = File::create(&other).unwrap();
        writeln!(file, "{{\"payload\":{{\"cwd\":\"{}\"}}}}", cwd.display()).unwrap();
        let ambiguous = find_completed_codex_jsonl(
            &cwd,
            Some(&root.join("sessions")),
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
        );
        assert!(ambiguous.is_none());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn completed_antigravity_run_requires_matching_cwd() {
        use std::fs::{self, File};
        use std::io::Write;

        let root = std::env::temp_dir().join(format!(
            "acorn-antigravity-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let brain = root.join("brain");
        let cwd = root.join("repo");
        let id = "17f38e8c-3a7e-408b-8c79-aef7432c0fd2";
        let transcript = brain
            .join(id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        let mut file = File::create(&transcript).unwrap();
        writeln!(file, "{{\"cwd\":\"{}\"}}", cwd.display()).unwrap();

        let found = find_completed_antigravity_jsonl(
            &cwd,
            &[brain],
            SystemTime::UNIX_EPOCH,
            SystemTime::UNIX_EPOCH,
        );
        assert_eq!(found.map(|(_, id)| id).as_deref(), Some(id));

        fs::remove_dir_all(&root).unwrap();
    }
}

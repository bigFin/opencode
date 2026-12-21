//! Passive ACP display data lives outside the native message, tool and prompt stores.
//! `packages/protocol/src/groups/acp.ts`: only an explicit Sync or Fork may contact the harness.

use std::borrow::Cow;
use std::sync::{Arc, Weak};

use opencode_kit::client::Server;
use opencode_kit::client::acp::{AcpHistory, AcpHistoryEntry, AcpOpenResult, AcpSessionError, AcpToolStatus};
use opencode_kit::model::{SessionInfo, SharedStr};
use opencode_kit::servers::ServerKey;
use rune::machine::{Attempt, Effects, Seq};
use rune::{Tracked, Tx};

use crate::{App, Route, Source};

pub(crate) static EXTERNAL_HISTORY: opencode_kernel::Slot<ExternalHistory> = opencode_kernel::Slot::new();

const MAX_SESSIONS: usize = 8;
const MAX_ENTRIES: usize = 64;
const MAX_TEXT: usize = 32 * 1024;
const MAX_KEY: usize = 16 * 1024;

#[derive(PartialEq, Eq)]
struct Key {
    server: ServerKey,
    source: u64,
    directory: Box<str>,
    workspace: Option<Box<str>>,
    id: Box<str>,
}

impl Key {
    fn new(s: &App, session: &SessionInfo) -> Option<Self> {
        let server = crate::servers::runtime::active(s);
        let workspace = session.workspace_id();
        let bytes = server.as_str().len() + session.directory.len() + session.id.len() + workspace.map_or(0, str::len);
        (bytes <= MAX_KEY).then(|| Self {
            server: server.clone(),
            source: Tracked::id(&s.source),
            directory: session.directory.as_str().into(),
            workspace: workspace.map(Box::from),
            id: session.id.as_str().into(),
        })
    }

    fn matches(&self, server: &ServerKey, id: &str) -> bool {
        &self.server == server && self.id.as_ref() == id
    }
}

// A route generation also distinguishes A -> B -> A between two polls, even with
// identical server keys and identifiers. Temporary parked-server checkouts don't touch it.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Generation(u64, u64);

struct Selection<'a> {
    server: &'a ServerKey,
    source: u64,
    session: &'a SessionInfo,
    generation: Generation,
}

fn selection(s: &App) -> Option<Selection<'_>> {
    let Route::Session { id, server } = Tracked::untracked(&s.route) else { return None };
    if server != crate::servers::runtime::active(s) || !matches!(Tracked::untracked(&s.source), Source::Live { .. }) {
        return None;
    }
    Some(Selection {
        server,
        source: Tracked::id(&s.source),
        session: s.session_untracked(id)?,
        generation: Generation(Tracked::version(&s.route), s.checkout.version()),
    })
}

pub(crate) struct Identity {
    pub backend: Box<str>,
    pub external_id: Box<str>,
    account: Option<Box<str>>,
}

pub(crate) struct Entry {
    pub role: &'static str,
    pub text: Box<str>,
}

#[derive(Default)]
pub(crate) struct Preview {
    pub supported: Option<bool>,
    pub synced_at: Option<f64>,
    pub entries: Box<[Entry]>,
    pub clipped: bool,
}

impl From<AcpHistory> for Preview {
    fn from(history: AcpHistory) -> Self {
        // Bound the result on the worker, before queueing a UI reply. Keep the latest
        // entries in chronological order. Tool IDs are replay-local, not actionable.
        if history.supported == Some(false) && history.snapshot.is_none() {
            return Self { supported: Some(false), ..Self::default() };
        }
        let all = history.snapshot.map(|s| s.entries).unwrap_or_default();
        let mut clipped = all.len() > MAX_ENTRIES;
        let mut left = MAX_TEXT;
        let mut entries = Vec::with_capacity(all.len().min(MAX_ENTRIES));
        for entry in all.into_iter().rev().take(MAX_ENTRIES) {
            let (role, text) = match entry {
                AcpHistoryEntry::User { text } => ("User", text),
                AcpHistoryEntry::Assistant { text } => ("Assistant", text),
                AcpHistoryEntry::Thought { text } => ("Thought", text),
                AcpHistoryEntry::ToolCall { title, status, .. } => {
                    let role = match status {
                        None => "Tool call",
                        Some(AcpToolStatus::Pending) => "Tool call · pending",
                        Some(AcpToolStatus::InProgress) => "Tool call · in progress",
                        Some(AcpToolStatus::Completed) => "Tool call · completed",
                        Some(AcpToolStatus::Failed) => "Tool call · failed",
                    };
                    (role, title)
                }
            };
            let n = text.floor_char_boundary(4096);
            // Don't spend a handful of leftover bytes on a misleading fragment
            // of an older turn. The newest preview always fits.
            if n > left {
                clipped = true;
                break;
            }
            clipped |= n < text.len();
            entries.push(Entry { role, text: text[..n].into() });
            left -= n;
        }
        entries.reverse();
        Self { supported: history.supported, synced_at: history.synced_at, entries: entries.into_boxed_slice(), clipped }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Action {
    Toggle,
    Sync,
    Fork,
    Unbind,
}

pub(crate) enum Mode {
    Ready,
    Syncing(Arc<Attempt>),
    Forking(Arc<Attempt>),
    Unbinding(Arc<Attempt>),
    Failed(Cow<'static, str>),
}

impl Mode {
    pub(crate) fn busy(&self) -> bool {
        matches!(self, Self::Syncing(_) | Self::Forking(_) | Self::Unbinding(_))
    }
}

pub(crate) struct Bound {
    pub preview: Preview,
    pub mode: Mode,
    pub disclosure: Disclosure,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Disclosure {
    Collapsed,
    Expanded,
}

#[derive(Default)]
enum State {
    #[default]
    Unknown,
    Reading(Arc<Attempt>),
    Unavailable,
    Bound(Box<Bound>),
}

impl State {
    fn attempt(&self) -> Option<&Arc<Attempt>> {
        match self {
            Self::Reading(a) => Some(a),
            Self::Bound(bound) => match &bound.mode {
                Mode::Syncing(a) | Mode::Forking(a) | Mode::Unbinding(a) => Some(a),
                _ => None,
            },
            _ => None,
        }
    }
}

struct Record {
    key: Arc<Key>,
    identity: Option<Arc<Identity>>,
    state: State,
}

#[derive(Default)]
enum Active {
    #[default]
    Idle,
    Selected(Generation, Arc<Key>),
}

#[derive(Default)]
pub(crate) struct ExternalHistory {
    seq: Seq,
    active: Active,
    fork_reply: Option<(Attempt, Reply)>,
    // Least recently selected first; never cache a pending operation on departure.
    records: Vec<Record>,
}

enum Event<'a> {
    Select(Generation, Arc<Key>),
    Leave,
    Opened(Arc<Key>, Option<Arc<Identity>>),
    Invalidate(&'a ServerKey),
    Moved(&'a ServerKey, &'a str),
    Detached(&'a ServerKey, &'a str),
    Unbound(Arc<Key>),
    Sweep(&'a dyn Fn(&Record) -> bool),
    Press(Action),
    Resolved(Attempt, Reply),
}

enum Reply {
    History(Preview),
    Forked(AcpOpenResult),
    ForkFailed(Cow<'static, str>),
    Unavailable,
    Denied(Denial),
    Failed,
}

enum Denial {
    AccountMismatch,
    AccessLost,
}

enum Request {
    Read,
    Sync,
    Fork(Option<Arc<Identity>>),
    Unbind,
}

enum Completion {
    Selected(Reply),
    Unbound,
}

impl Request {
    async fn send(self, server: &Server, id: &str) -> Completion {
        let result = match self {
            Self::Read => server.get_acp_session_history(id).await,
            Self::Sync => server.sync_acp_session_history(id).await,
            Self::Fork(identity) => {
                let parent = identity.as_ref().map(|i| (i.backend.as_ref(), i.external_id.as_ref()));
                let account = identity.as_ref().and_then(|i| i.account.as_deref());
                return Completion::Selected(match server.fork_acp_session(id, parent, account).await {
                    Ok(child) => Reply::Forked(child),
                    Err(AcpSessionError::Detached) => Reply::Unavailable,
                    Err(AcpSessionError::AccountMismatch) => Reply::Denied(Denial::AccountMismatch),
                    Err(AcpSessionError::AccessLost) => Reply::Denied(Denial::AccessLost),
                    Err(AcpSessionError::Unsupported) => Reply::ForkFailed("Fork is unavailable on this server.".into()),
                    Err(AcpSessionError::Other(error)) => Reply::ForkFailed(fork_error(&error)),
                });
            }
            Self::Unbind => match server.unbind_acp_session(id).await {
                Ok(_) | Err(AcpSessionError::Detached) => return Completion::Unbound,
                Err(error) => Err(error),
            },
        };
        let reply = match result {
            Ok(history) => Reply::History(history.into()),
            Err(AcpSessionError::Detached | AcpSessionError::Unsupported) => Reply::Unavailable,
            Err(AcpSessionError::AccountMismatch) => Reply::Denied(Denial::AccountMismatch),
            Err(AcpSessionError::AccessLost) => Reply::Denied(Denial::AccessLost),
            Err(AcpSessionError::Other(_)) => Reply::Failed,
        };
        Completion::Selected(reply)
    }
}

fn fork_error(error: &opencode_kit::wire_error::WireError) -> Cow<'static, str> {
    if let Some(message) = error.message() {
        // Keep the complete, JSON-quoted recovery ID but omit the potentially long backend error.
        if let Some(rest) = message.strip_prefix("ACP harness created external session ") {
            let mut id = serde_json::Deserializer::from_str(rest).into_iter::<String>();
            if id.next().is_some_and(|v| v.is_ok()) {
                let child = &rest[..id.byte_offset()];
                return format!("The harness created {child}. Attach this external session by ID instead of forking again.").into();
            }
        }
        return message[..message.floor_char_boundary(512)].to_owned().into();
    }
    if error.failed_for_sure() {
        "Could not fork in the harness.".into()
    } else {
        "Fork outcome unknown. Check the harness before retrying.".into()
    }
}

enum Effect {
    Draw,
    Run(Request, Arc<Key>, Weak<Attempt>, Attempt),
    Refresh(Arc<Key>),
    OpenChild(AcpOpenResult, Option<Arc<Identity>>),
}

impl ExternalHistory {
    fn current(&self, selection: Option<&Selection<'_>>) -> bool {
        match (&self.active, selection) {
            (Active::Idle, None) => true,
            (Active::Selected(g, key), Some(s)) => {
                *g == s.generation
                    && key.source == s.source
                    && key.matches(s.server, &s.session.id)
                    && key.directory.as_ref() == s.session.directory.as_str()
                    && key.workspace.as_deref() == s.session.workspace_id()
            }
            _ => false,
        }
    }

    fn leave(&mut self) {
        self.fork_reply = None;
        if let Active::Selected(_, key) = std::mem::take(&mut self.active)
            && let Some(row) = self.records.iter_mut().find(|r| r.key == key)
            && row.state.attempt().is_some()
        {
            // A fork doesn't modify the parent preview. An Unbind may already have
            // reached the server, so re-read on return instead of reviving its preview.
            if let State::Bound(bound) = &mut row.state
                && matches!(bound.mode, Mode::Forking(_))
            {
                bound.mode = Mode::Ready;
            } else {
                row.state = State::Unknown;
            }
        }
    }

    fn insert(&mut self, row: Record) {
        // Never retain a previous location alongside the current one, even if a
        // session-info refresh observed a move before its stream event arrived.
        self.records.retain(|r| !r.key.matches(&row.key.server, &row.key.id));
        if self.records.len() == MAX_SESSIONS {
            let oldest =
                self.records.iter().position(|r| !matches!(&self.active, Active::Selected(_, k) if k == &r.key)).unwrap_or(0);
            self.records.remove(oldest);
        }
        self.records.push(row);
    }

    fn selected(&self) -> Option<&Record> {
        let Active::Selected(_, key) = &self.active else { return None };
        self.records.iter().rev().find(|r| r.key == *key)
    }

    fn detach(&mut self, server: &ServerKey, id: &str) {
        if matches!(&self.active, Active::Selected(_, key) if key.matches(server, id)) {
            self.fork_reply = None;
        }
        for row in self.records.iter_mut().filter(|r| r.key.matches(server, id)) {
            row.identity = None;
            row.state = State::Unavailable;
        }
    }

    fn purge(&mut self, server: &ServerKey, id: &str) {
        if matches!(&self.active, Active::Selected(_, k) if k.matches(server, id)) {
            self.leave();
        }
        self.records.retain(|r| !r.key.matches(server, id));
    }

    fn step(&mut self, event: Event<'_>) -> Effects<Effect> {
        match event {
            Event::Leave => self.leave(),
            Event::Sweep(keep) => {
                if self.selected().is_some_and(|r| !keep(r)) {
                    self.leave();
                }
                self.records.retain(keep);
                if self.records.is_empty() {
                    self.records.shrink_to_fit();
                }
            }
            Event::Invalidate(server) => {
                if matches!(&self.active, Active::Selected(_, k) if &k.server == server) {
                    self.leave();
                }
                self.records.retain(|r| &r.key.server != server);
            }
            Event::Moved(server, id) => self.purge(server, id),
            Event::Detached(server, id) => self.detach(server, id),
            Event::Unbound(key) => {
                self.detach(&key.server, &key.id);
                return Effects::one(Effect::Refresh(key));
            }
            Event::Opened(key, identity) => {
                self.purge(&key.server, &key.id);
                self.insert(Record { key, identity, state: State::Unknown });
            }
            Event::Select(generation, key) => {
                self.leave();
                let mut row = match self.records.iter().position(|r| r.key == key) {
                    Some(i) => self.records.remove(i),
                    None => Record { key, identity: None, state: State::Unknown },
                };
                self.active = Active::Selected(generation, row.key.clone());
                let effect = if matches!(row.state, State::Unknown) {
                    let a = Arc::new(self.seq.next());
                    let run = Effect::Run(Request::Read, row.key.clone(), Arc::downgrade(&a), *a);
                    row.state = State::Reading(a);
                    run
                } else {
                    Effect::Draw
                };
                self.insert(row);
                return Effects::one(effect);
            }
            Event::Press(_) | Event::Resolved(..) => {
                let Active::Selected(_, key) = &self.active else { return Effects::none() };
                let Some(row) = self.records.iter_mut().find(|r| r.key == *key) else { return Effects::none() };
                match event {
                    Event::Press(action) => {
                        let State::Bound(bound) = &mut row.state else { return Effects::none() };
                        if action == Action::Toggle {
                            bound.disclosure = match bound.disclosure {
                                Disclosure::Expanded => Disclosure::Collapsed,
                                Disclosure::Collapsed => Disclosure::Expanded,
                            };
                            return Effects::one(Effect::Draw);
                        }
                        if bound.mode.busy() {
                            return Effects::none();
                        }
                        let attempt = self.seq.next();
                        let a = Arc::new(attempt);
                        let run = Arc::downgrade(&a);
                        let (request, mode) = match action {
                            Action::Sync => (Request::Sync, Mode::Syncing(a)),
                            Action::Fork => (Request::Fork(row.identity.clone()), Mode::Forking(a)),
                            Action::Unbind => (Request::Unbind, Mode::Unbinding(a)),
                            Action::Toggle => unreachable!(),
                        };
                        let run = Effect::Run(request, key.clone(), run, attempt);
                        bound.mode = mode;
                        return Effects::one(run);
                    }
                    Event::Resolved(attempt, reply) if row.state.attempt().is_some_and(|a| **a == attempt) => match reply {
                        Reply::Forked(child) => {
                            let State::Bound(bound) = &mut row.state else { return Effects::none() };
                            bound.mode = Mode::Ready;
                            return Effects::one(Effect::OpenChild(child, row.identity.clone()));
                        }
                        Reply::ForkFailed(message) => {
                            if let State::Bound(bound) = &mut row.state {
                                bound.mode = Mode::Failed(message);
                            }
                        }
                        Reply::Unavailable => {
                            row.identity = None;
                            row.state = State::Unavailable;
                        }
                        Reply::Denied(reason) => {
                            // An unsolicited probe can meet a disabled feature on any native
                            // session. An account mismatch itself establishes a binding.
                            let known = row.identity.take().is_some() || matches!(row.state, State::Bound(_));
                            let message = match reason {
                                Denial::AccountMismatch => Some("External history belongs to a different account."),
                                Denial::AccessLost if known => {
                                    Some("External history is no longer accessible for this account or location.")
                                }
                                Denial::AccessLost => None,
                            };
                            row.state = if let Some(message) = message {
                                State::Bound(Box::new(Bound {
                                    preview: Preview::default(),
                                    mode: Mode::Failed(message.into()),
                                    disclosure: Disclosure::Collapsed,
                                }))
                            } else {
                                State::Unavailable
                            };
                        }
                        Reply::Failed => match &mut row.state {
                            State::Bound(b) => {
                                b.mode = Mode::Failed(
                                    (if matches!(b.mode, Mode::Unbinding(_)) {
                                        "Could not unbind. Try again."
                                    } else {
                                        "History sync failed. Try again."
                                    })
                                    .into(),
                                );
                            }
                            // A probe failure says nothing about binding. Stay invisible and retry next visit.
                            _ => row.state = State::Unknown,
                        },
                        Reply::History(preview) => match &mut row.state {
                            State::Bound(b) => {
                                b.preview = preview;
                                b.mode = Mode::Ready;
                            }
                            _ => {
                                row.state =
                                    State::Bound(Box::new(Bound { preview, mode: Mode::Ready, disclosure: Disclosure::Collapsed }))
                            }
                        },
                    },
                    _ => return Effects::none(),
                }
            }
        }
        Effects::one(Effect::Draw)
    }
}

fn dispatch(s: &mut App, event: Event<'_>, tx: &mut Tx) -> bool {
    let effects = s.kernel.slots.get_mut(&EXTERNAL_HISTORY).step(event);
    let mut changed = false;
    for effect in effects {
        changed = true;
        match effect {
            Effect::Draw => {}
            Effect::Refresh(key) => s.fetch_info(&key.id),
            Effect::OpenChild(child, parent) => {
                let account = parent.as_ref().and_then(|i| i.account.as_deref());
                let id = opened(s, child, account, tx);
                s.open(&id, tx);
            }
            Effect::Run(request, key, live, attempt) => s.job_async(move |server| async move {
                let fork = matches!(request, Request::Fork(_));
                if !matches!(request, Request::Unbind) && live.strong_count() == 0 {
                    return Box::new(|_: &mut App, _: &mut Tx| {}) as crate::jobs::Apply;
                }
                // The server-scoped job queue follows its checkout, not the selected
                // tab. A committed write must also retire any newer read on return.
                let Completion::Selected(reply) = request.send(&server, &key.id).await else {
                    return Box::new(move |s: &mut App, tx: &mut Tx| {
                        if key.source == Tracked::id(&s.source) && &key.server == crate::servers::runtime::active(s) {
                            dispatch(s, Event::Unbound(key), tx);
                        }
                    }) as crate::jobs::Apply;
                };
                if live.strong_count() == 0 {
                    return Box::new(|_: &mut App, _: &mut Tx| {}) as crate::jobs::Apply;
                }
                Box::new(move |s: &mut App, tx: &mut Tx| {
                    let history = s.kernel.slots.untracked(&EXTERNAL_HISTORY);
                    if live.strong_count() != 0 && history.current(selection(s).as_ref()) {
                        if fork {
                            // Jobs land before SSE in the frame. Wait for moves, detaches,
                            // and credential events before deciding whether to navigate.
                            s.kernel.slots.get_mut(&EXTERNAL_HISTORY).fork_reply = Some((attempt, reply));
                        } else {
                            dispatch(s, Event::Resolved(attempt, reply), tx);
                        }
                    }
                }) as crate::jobs::Apply
            }),
        }
    }
    if changed {
        tx.instant();
    }
    changed
}

pub(crate) fn poll(s: &mut App, tx: &mut Tx) -> bool {
    let selected = selection(s);
    let history = s.kernel.slots.untracked(&EXTERNAL_HISTORY);
    if history.current(selected.as_ref()) {
        if history.fork_reply.is_some()
            && let Some((attempt, reply)) = s.kernel.slots.get_mut(&EXTERNAL_HISTORY).fork_reply.take()
        {
            return dispatch(s, Event::Resolved(attempt, reply), tx);
        }
        return false;
    }
    if let Some(sel) = selected
        && !crate::session::meta::open::is_side_effects_armed(s, sel.server, &sel.session.id)
        && let Some(key) = Key::new(s, sel.session)
    {
        let generation = sel.generation;
        return dispatch(s, Event::Select(generation, Arc::new(key)), tx);
    }
    !matches!(history.active, Active::Idle) && dispatch(s, Event::Leave, tx)
}

pub(crate) fn invalidate(s: &mut App, server: &ServerKey) -> bool {
    s.kernel.slots.untracked(&EXTERNAL_HISTORY).records.iter().any(|r| &r.key.server == server)
        && dispatch(s, Event::Invalidate(server), &mut Tx::default())
}

pub(crate) fn on_session_event(s: &mut App, ty: &str, id: &str, data: &serde_json::Value) -> bool {
    let server = crate::servers::runtime::active(s).clone();
    if !s.kernel.slots.untracked(&EXTERNAL_HISTORY).records.iter().any(|r| r.key.matches(&server, id)) {
        return false;
    }
    let metadata = data.get("metadata").unwrap_or(data);
    let event = match ty {
        "session.moved" => Event::Moved(&server, id),
        "session.metadata.updated" => {
            // Missing fields in unrelated metadata updates aren't a detach.
            let removed = metadata.get("acpExternal").is_some_and(serde_json::Value::is_null);
            if metadata["acpDetached"] != true && !removed {
                return false;
            }
            Event::Detached(&server, id)
        }
        _ => return false,
    };
    // A move can keep the same session ID and history URL. Don't rejoin its old GET.
    if let Source::Live { server, .. } = Tracked::untracked(&s.source) {
        server.invalidate_inflight_gets();
    }
    dispatch(s, event, &mut Tx::default())
}

// Only Open and Fork supply these labels. Neither AcpHistory nor SessionInfo carries an external ID.
pub(crate) fn opened(s: &mut App, result: AcpOpenResult, account: Option<&str>, tx: &mut Tx) -> SharedStr {
    let AcpOpenResult { session, backend_id, external_session_id, .. } = result;
    if let Some(key) = Key::new(s, &session) {
        let identity = (backend_id.len() + external_session_id.len() <= MAX_KEY).then(|| {
            Arc::new(Identity {
                backend: backend_id.into_boxed_str(),
                external_id: external_session_id.into_boxed_str(),
                account: account.filter(|ctx| ctx.len() <= MAX_KEY).map(Box::from),
            })
        });
        dispatch(s, Event::Opened(Arc::new(key), identity), tx);
    }
    // Session-created SSE may already have arrived. Don't overwrite a newer row.
    let id = session.id.clone();
    if let Some(existing) = s.sessions.iter_mut().find(|row| row.id == id) {
        if existing.updated <= session.updated {
            *existing = *session;
        }
    } else {
        s.sessions.insert(0, *session);
    }
    id
}

pub(crate) fn view<'a>(s: &'a App, id: &str) -> Option<(&'a Bound, Option<&'a Identity>)> {
    let history = s.kernel.slots.get(&EXTERNAL_HISTORY);
    let row = history.selected()?;
    let State::Bound(bound) = &row.state else { return None };
    (row.key.id.as_ref() == id && history.current(selection(s).as_ref())).then_some((bound, row.identity.as_deref()))
}

pub(crate) fn press(s: &mut App, action: Action, version: u64, tx: &mut Tx) {
    if s.kernel.slots.version(&EXTERNAL_HISTORY) == version
        && s.kernel.slots.untracked(&EXTERNAL_HISTORY).current(selection(s).as_ref())
        && (action == Action::Toggle || s.can_write())
    {
        dispatch(s, Event::Press(action), tx);
    }
}

pub(crate) fn sweep(s: &mut App) {
    let Some(history) = s.kernel.slots.try_untracked(&EXTERNAL_HISTORY) else { return };
    let tabs = Tracked::untracked(&s.tabs);
    let keep = |row: &Record| {
        matches!(Tracked::untracked(&s.route), Route::Session { id, server } if id == row.key.id.as_ref() && server == &row.key.server)
            || tabs.iter().any(|t| t.is(&row.key.server, &row.key.id))
    };
    if history.records.iter().any(|r| !keep(r)) {
        let _ = s.kernel.slots.get_mut(&EXTERNAL_HISTORY).step(Event::Sweep(&keep));
    }
}

#[cfg(feature = "perf-monitor")]
impl ExternalHistory {
    fn retained_bytes(&self, session_bytes: impl FnOnce(&SessionInfo) -> usize) -> usize {
        let arc_header = 2 * size_of::<usize>();
        let mut bytes = size_of::<Self>() + self.records.capacity() * size_of::<Record>();
        if let Some((_, reply)) = &self.fork_reply {
            match reply {
                Reply::Forked(child) => {
                    bytes += child.backend_id.capacity() + child.external_session_id.capacity() + size_of::<SessionInfo>();
                    bytes += session_bytes(&child.session);
                }
                Reply::ForkFailed(Cow::Owned(message)) => bytes += message.capacity(),
                _ => {}
            }
        }
        for row in &self.records {
            bytes += arc_header
                + size_of::<Key>()
                + row.key.id.len()
                + row.key.directory.len()
                + row.key.workspace.as_deref().map_or(0, str::len);
            bytes += arc_header + row.key.server.as_str().len();
            if let Some(identity) = &row.identity {
                bytes += arc_header + size_of::<Identity>() + identity.backend.len() + identity.external_id.len();
                bytes += identity.account.as_deref().map_or(0, str::len);
            }
            if row.state.attempt().is_some() {
                bytes += arc_header + size_of::<Attempt>();
            }
            if let State::Bound(b) = &row.state {
                bytes += size_of::<Bound>() + size_of_val(&*b.preview.entries);
                bytes += b.preview.entries.iter().map(|e| e.text.len()).sum::<usize>();
                if let Mode::Failed(Cow::Owned(message)) = &b.mode {
                    bytes += message.capacity();
                }
            }
        }
        bytes
    }
}

#[cfg(feature = "perf-monitor")]
pub(crate) fn estimated_bytes(s: &App, session_bytes: impl FnOnce(&SessionInfo) -> usize) -> usize {
    s.kernel.slots.try_untracked(&EXTERNAL_HISTORY).map_or(0, |history| history.retained_bytes(session_bytes))
}

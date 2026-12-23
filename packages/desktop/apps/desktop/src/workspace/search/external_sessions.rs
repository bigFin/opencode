//! Home's scoped external ACP session list and lazy wrapper-session opens.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Weak};

use opencode_kit::async_task::BoxFuture;
use opencode_kit::client::acp::{AcpOpenResult, AcpSessionList};
use opencode_kit::client::{AcpBackend, AcpEndpoint, AcpExternalSession, Server};
use opencode_kit::servers::ServerKey;
use rune::machine::{Attempt, Effects, Seq};
use rune::{TextEdit, Tracked, Tx};

use crate::{App, Route, Source};

mod labels;
mod pages;

use labels::matches_external_query;
pub(crate) use labels::{disambiguated_titles, short_tail};
use pages::{Account, Answer, Batch, Query, ReadyData, Request, Reset, failure, fetch_more};

pub(crate) static EXTERNAL_SESSIONS: opencode_kernel::Slot<ExternalSessions> = opencode_kernel::Slot::new();

const MAX_ALL_PROJECT_DIRS: usize = 8;
pub(crate) const SELECT_ATTACH_PROJECT: &str = "Select a project on the left before attaching by ID";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ScopeData {
    pub server: ServerKey,
    pub selected_dir: Option<String>,
    pub directories: Vec<String>,
}

pub(crate) type Scope = Arc<ScopeData>;

impl ScopeData {
    pub fn attach_needs_project(&self) -> bool {
        self.selected_dir.is_none() && self.directories.len() > 1
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Row {
    pub backend_id: String,
    pub backend_name: String,
    pub directory: String,
    pub session: AcpExternalSession,
}

pub(crate) type ExternalEntry = Arc<Row>;

impl Row {
    pub fn display_directory(&self) -> &str {
        let cwd = opencode_kit::path::trim(self.session.cwd.trim());
        if cwd.is_empty() { &self.directory } else { cwd }
    }

    pub fn identity(&self) -> EntryKey<'_> {
        (&self.backend_id, &self.directory, &self.session.session_id)
    }

    pub fn key(&self) -> String {
        // Lengths keep arbitrary separators inside opaque IDs unambiguous, without scanning sibling rows.
        format!(
            "ext-row-{}:{}{}:{}{}",
            self.backend_id.len(),
            self.backend_id,
            self.directory.len(),
            self.directory,
            self.session.session_id
        )
    }
}

pub(crate) type EntryKey<'a> = (&'a str, &'a str, &'a str);

impl ReadyData {
    pub fn filtered_entries(&self, query: &str, backend: Option<&str>) -> Vec<&ExternalEntry> {
        let q = query.trim().to_lowercase();
        let mut out: Vec<_> = self
            .entries()
            .filter(|e| backend.is_none_or(|b| e.backend_id == b) && (q.is_empty() || matches_external_query(e, &q)))
            .collect();
        out.sort_by(|a, b| {
            b.session
                .updated_ms
                .cmp(&a.session.updated_ms)
                .then_with(|| a.backend_name.cmp(&b.backend_name))
                .then_with(|| a.session.session_id.cmp(&b.session.session_id))
                .then_with(|| a.directory.cmp(&b.directory))
        });
        out
    }
}

#[derive(Clone, Copy)]
enum Destination {
    Attach,
    Foreground,
    Background,
}

pub(crate) struct OpenPending {
    attempt: Attempt,
    pub key: String,
    destination: Destination,
}

#[derive(Default)]
pub(crate) enum State {
    #[default]
    Disabled,
    Loading {
        scope: Scope,
        listing: Arc<Attempt>,
        incoming: Box<ReadyData>,
    },
    Ready {
        scope: Scope,
        listing: Arc<Attempt>,
        data: Box<ReadyData>,
        load_more: Option<Attempt>,
        open: Option<Box<OpenPending>>,
    },
    Unsupported {
        scope: Scope,
    },
    Failed {
        scope: Scope,
        message: String,
    },
}

enum Event<'a> {
    LeftHome,
    Invalidate(&'a ServerKey),
    Sync(Scope),
    Refresh(Scope),
    LoadMore { scope: Scope, backend: Option<String> },
    Open { scope: Scope, request: Result<Box<OpenRequest>, String> },
    Resolved { scope: Scope, attempt: Attempt, result: Completion },
}

enum Completion {
    Load(Answer),
    More(Batch),
    Open(Result<Opened, String>),
    Invalidated(Reset),
}

struct Opened {
    result: AcpOpenResult,
    account: Option<String>,
}

struct OpenRequest {
    key: String,
    backend: String,
    directory: String,
    id: String,
    title: Option<String>,
    account: Account,
    destination: Destination,
}

impl OpenRequest {
    async fn send(&self, server: &Server, attempt: Attempt, listing: Attempt, live: &Weak<Attempt>) -> (Attempt, Completion) {
        let result = async {
            // A failed listing is not proof that this server omits account tokens.
            // Reacquire this exact target's context before posting a typed ID.
            let account = match &self.account {
                Account::Known(value) => value.clone(),
                Account::Retry(expected) => {
                    let fresh = server.list_acp_sessions(&self.backend, &self.directory, None).await?.account_context;
                    if expected.changed(&fresh) {
                        return Ok(None);
                    }
                    fresh
                }
            };
            if live.strong_count() == 0 {
                return Ok(None);
            }
            let result =
                server.open_acp_session(&self.backend, &self.directory, &self.id, self.title.as_deref(), account.as_deref()).await?;
            Ok(Some(Opened { result, account }))
        }
        .await;
        match result {
            Ok(Some(opened)) => (attempt, Completion::Open(Ok(opened))),
            Ok(None) => (listing, Completion::Invalidated(Reset::Restart)),
            Err(err) => match failure(err) {
                Ok(message) => (attempt, Completion::Open(Err(message))),
                // Account invalidation belongs to this listing, never a newer refresh.
                Err(reason) => (listing, Completion::Invalidated(reason)),
            },
        }
    }
}

enum Effect {
    Redraw,
    ResetControls,
    AccountChanged(String),
    Load { scope: Scope, attempt: Attempt, query: Query },
    More { scope: Scope, attempt: Attempt, targets: Vec<Request> },
    Open { scope: Scope, attempt: Attempt, listing: Attempt, request: Box<OpenRequest> },
    Opened { opened: Opened, destination: Destination },
}

impl State {
    fn load(&mut self, seq: &mut Seq, scope: Scope, previous: Option<Box<ReadyData>>) -> Effects<Effect> {
        let attempt = seq.next();
        let listing = Arc::new(attempt);
        let mut incoming = ReadyData::for_discovery(previous);
        if scope.directories.is_empty() {
            *self = Self::Ready { scope, listing, data: incoming, load_more: None, open: None };
            return Effects::one(Effect::ResetControls);
        }
        let effects = incoming.schedule(&scope, attempt);
        *self = Self::Loading { scope, listing, incoming };
        effects
    }

    // Only the state owns the listing. Jobs borrow its lifetime without keeping it alive
    // across a refresh, account switch, server change or departure from Home.
    fn listing(&self) -> Option<&Arc<Attempt>> {
        match self {
            Self::Loading { listing, .. } | Self::Ready { listing, .. } => Some(listing),
            _ => None,
        }
    }

    // A single account may cover several directories. Retire both attempts and all row
    // handles before rediscovery, including any provisional account comparisons.
    fn reset(&mut self, seq: &mut Seq, scope: Scope, reason: Reset) -> Effects<Effect> {
        let mut effects = match reason {
            Reset::Restart => self.load(seq, scope, None),
            Reset::Failed(message) => {
                *self = Self::Failed { scope, message };
                Effects::none()
            }
        };
        effects.push(Effect::ResetControls);
        effects
    }

    fn scope(&self) -> Option<&Scope> {
        match self {
            Self::Disabled => None,
            Self::Loading { scope, .. } | Self::Ready { scope, .. } | Self::Unsupported { scope } | Self::Failed { scope, .. } => {
                Some(scope)
            }
        }
    }

    pub fn data(&self) -> Option<&ReadyData> {
        match self {
            Self::Ready { data, .. } => Some(data),
            _ => None,
        }
    }

    pub fn opening(&self) -> Option<&OpenPending> {
        match self {
            Self::Ready { open, .. } => open.as_deref(),
            _ => None,
        }
    }

    fn accepts(&self, scope: &Scope, attempt: Attempt, result: &Completion) -> bool {
        self.scope() == Some(scope)
            && match (self, result) {
                (Self::Loading { listing, .. }, Completion::Load(_)) => **listing == attempt,
                (Self::Ready { listing, data, .. }, Completion::Load(_)) => **listing == attempt && data.discovering(),
                (Self::Ready { load_more: Some(want), .. }, Completion::More(_)) => *want == attempt,
                (Self::Ready { open: Some(want), .. }, Completion::Open(_)) => want.attempt == attempt,
                (Self::Ready { listing, .. }, Completion::Invalidated(_)) => **listing == attempt,
                _ => false,
            }
    }

    fn step(&mut self, seq: &mut Seq, event: Event<'_>) -> Effects<Effect> {
        match event {
            Event::LeftHome => {
                *self = Self::Disabled;
                Effects::one(Effect::ResetControls)
            }
            Event::Invalidate(server) => {
                if self.scope().is_some_and(|scope| &scope.server == server) {
                    return self.step(seq, Event::LeftHome);
                }
                Effects::none()
            }
            Event::Sync(scope) if self.scope() != Some(&scope) => self.reset(seq, scope, Reset::Restart),
            Event::Refresh(scope)
                if self.scope() == Some(&scope) && !matches!(self, Self::Loading { .. } | Self::Ready { open: Some(_), .. }) =>
            {
                let previous = match std::mem::take(self) {
                    Self::Ready { data, .. } => Some(data),
                    _ => None,
                };
                self.load(seq, scope, previous)
            }
            Event::LoadMore { scope, backend } => {
                let Self::Ready { scope: current, data, load_more, .. } = self else { return Effects::none() };
                if *current != scope || load_more.is_some() {
                    return Effects::none();
                }
                let targets: Vec<_> = data.requests(backend.as_deref());
                if targets.is_empty() {
                    return Effects::none();
                }
                let attempt = seq.next();
                *load_more = Some(attempt);
                data.partial_error = None;
                Effects::one(Effect::More { scope, attempt, targets })
            }
            Event::Open { scope, request } => {
                let Self::Ready { scope: current, listing, data, open, .. } = self else { return Effects::none() };
                if *current != scope || open.is_some() {
                    return Effects::none();
                }
                let request = match request {
                    Ok(request) => request,
                    Err(message) => {
                        data.set_open_error(message);
                        return Effects::one(Effect::Redraw);
                    }
                };
                let attempt = seq.next();
                *open = Some(Box::new(OpenPending { attempt, key: request.key.clone(), destination: request.destination }));
                data.open_error = None;
                Effects::one(Effect::Open { scope, attempt, listing: **listing, request })
            }
            Event::Resolved { scope, attempt, result } if self.accepts(&scope, attempt, &result) => match result {
                Completion::Load(answer) => self.discovered(seq, scope, attempt, answer),
                Completion::More(result) => {
                    let Self::Ready { data, load_more, .. } = self else { unreachable!() };
                    *load_more = None;
                    match data.merge(result) {
                        Ok(()) => Effects::one(Effect::Redraw),
                        Err(reason) => self.reset(seq, scope, reason),
                    }
                }
                Completion::Open(result) => {
                    let Self::Ready { data, open, .. } = self else { unreachable!() };
                    let Some(pending) = open.take() else { return Effects::none() };
                    match result {
                        Ok(opened) => Effects::one(Effect::Opened { opened, destination: pending.destination }),
                        Err(message) => {
                            data.set_open_error(message);
                            Effects::one(Effect::Redraw)
                        }
                    }
                }
                Completion::Invalidated(reason) => self.reset(seq, scope, reason),
            },
            _ => Effects::none(),
        }
    }
}

#[derive(Default)]
pub(crate) struct ExternalSessions {
    poll_stamp: std::cell::Cell<Option<[u64; 10]>>,
    version: u64,
    // The user's preference survives leaving Home; State::Disabled has no active scope or jobs.
    pub enabled: bool,
    state: State,
    seq: Seq,
    pub backend_filter: Option<String>,
    pub attach_backend: Option<String>,
    pub attach_input: TextEdit,
}

pub(crate) fn showing_all_sessions(s: &App) -> bool {
    // An overlay can hide Home without ending its explicit visit.
    *s.route == Route::Home && *s.gestures.home_open
}

pub(crate) fn enter_all_sessions(s: &mut App, tx: &mut Tx) {
    let server = crate::servers::runtime::active(s).clone();
    crate::projects::home::focus(s, &server);
    s.open_home(tx);
}

pub(crate) fn version(s: &App) -> u64 {
    s.kernel.slots.get(&EXTERNAL_SESSIONS).version
}

pub(crate) fn view_scope(s: &App) -> Option<Scope> {
    if !s.kernel.slots.get(&EXTERNAL_SESSIONS).enabled || !matches!(*s.source, Source::Live { .. }) {
        return None;
    }
    current_scope(s)
}

impl ExternalSessions {
    fn reset_controls(&mut self) {
        self.poll_stamp.set(None);
        self.backend_filter = None;
        self.attach_backend = None;
        // Discard edit history and composition too; undo must not restore an old account's ID.
        self.attach_input = TextEdit::default();
    }

    pub(crate) fn attach_id(&self) -> Option<&str> {
        let id = self.attach_input.text.as_str();
        (!id.trim().is_empty()).then_some(id)
    }

    fn attach_request(&self, scope: &Scope, data: &ReadyData, backend: &str) -> Result<Box<OpenRequest>, String> {
        if scope.attach_needs_project() {
            return Err(SELECT_ATTACH_PROJECT.to_owned());
        }
        let id = self.attach_id().ok_or("Enter an external session ID.")?;
        let directory = scope.directories.first().ok_or("Select a project before attaching an external session.")?;
        Ok(Box::new(OpenRequest {
            key: "home-external-attach-open".into(),
            backend: backend.to_owned(),
            directory: directory.clone(),
            id: id.to_owned(),
            title: None,
            account: data.account(backend, directory)?,
            destination: Destination::Attach,
        }))
    }

    pub(crate) fn state_for(&self, scope: &Scope) -> Option<&State> {
        (self.state.scope() == Some(scope)).then_some(&self.state)
    }

    fn touch(&mut self) {
        self.version = self.version.wrapping_add(1);
    }

    pub(crate) fn attach_edited(&mut self) {
        if let State::Ready { data, .. } = &mut self.state {
            data.open_error = None;
        }
        self.touch();
    }
}

fn current_scope(s: &App) -> Option<Scope> {
    let server = crate::projects::home::server(s);
    if !showing_all_sessions(s) || &server != crate::servers::runtime::active(s) {
        return None;
    }
    let selected_dir = crate::projects::home::selection(s)
        .directory
        .map(|dir| opencode_kit::path::trim(dir.trim()).to_owned())
        .filter(|dir| !dir.is_empty());
    let directories = selected_dir.as_ref().map_or_else(|| target_directories(s, &server), |dir| vec![dir.clone()]);
    Some(Arc::new(ScopeData { server, selected_dir, directories }))
}

fn target_directories(s: &App, server: &ServerKey) -> Vec<String> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    let mut collect = |dirs: &mut Vec<String>, raw: &str| {
        let dir = opencode_kit::path::trim(raw.trim());
        if !dir.is_empty() && dirs.len() < MAX_ALL_PROJECT_DIRS && seen.insert(opencode_servers::home::same_directory_key(dir)) {
            dirs.push(dir.to_owned());
        }
    };
    for proj in s.used_projects() {
        collect(&mut dirs, &proj.directory);
    }
    if dirs.is_empty() {
        for proj in &s.projects {
            collect(&mut dirs, &proj.directory);
        }
    }
    if dirs.is_empty() {
        for tab in s.tabs.iter().filter(|tab| &tab.server == server) {
            collect(&mut dirs, &tab.directory);
        }
    }
    if dirs.is_empty() {
        collect(&mut dirs, &s.default_dir);
    }
    dirs.sort();
    dirs
}

impl App {
    pub(crate) fn poll_external_sessions(&mut self, tx: &mut Tx) -> bool {
        let ext = self.kernel.slots.untracked(&EXTERNAL_SESSIONS);
        if !ext.enabled {
            return false;
        }
        if *self.route == Route::Home && self.settings_open() {
            // Settings may temporarily check out its own server. Keep Home's pending attempt
            // eligible for a background open, but never navigate over Settings on completion.
            return false;
        }
        // Do not rebuild used_projects and normalized directory strings on an unchanged frame.
        let stamp = [
            Tracked::version(&self.route),
            self.kernel.slots.version(&crate::projects::HOME_STATE),
            Tracked::version(&self.projects),
            Tracked::version(&self.project_state.used),
            Tracked::version(&self.tabs),
            Tracked::version(&self.default_dir),
            self.checkout.version(),
            crate::servers::runtime::version(),
            Tracked::version(&self.source),
            showing_all_sessions(self) as u64,
        ];
        if ext.poll_stamp.replace(Some(stamp)) == Some(stamp) {
            return false;
        }
        match view_scope(self) {
            Some(scope) if ext.state.scope() != Some(&scope) => self.step_external(Event::Sync(scope), tx),
            None if ext.state.scope().is_some() => self.step_external(Event::LeftHome, tx),
            _ => false,
        }
    }

    pub(crate) fn invalidate_external_sessions(&mut self, server: &ServerKey) -> bool {
        let ext = self.kernel.slots.untracked(&EXTERNAL_SESSIONS);
        ext.state.scope().is_some_and(|scope| &scope.server == server)
            && self.step_external(Event::Invalidate(server), &mut Tx::default())
    }

    pub(crate) fn external_providers_updated(&mut self, server: &ServerKey, tx: &mut Tx) -> bool {
        let ext = self.kernel.slots.untracked(&EXTERNAL_SESSIONS);
        let cold_empty = ext.enabled
            && ext.state.scope().is_some_and(|scope| &scope.server == server)
            && matches!(&ext.state, State::Ready { data, .. } if data.backends.is_empty() && !data.discovering());
        if !cold_empty {
            return false;
        }
        self.invalidate_external_sessions(server);
        self.poll_external_sessions(tx);
        true
    }

    pub(crate) fn external_config_updated(&mut self, server: &ServerKey, directory: Option<&str>, tx: &mut Tx) -> bool {
        use opencode_servers::home::same_directory_key;
        if let Some(dir) = directory.filter(|d| !d.trim().is_empty())
            && let Some(scope) = self.kernel.slots.untracked(&EXTERNAL_SESSIONS).state.scope()
            && !scope.directories.iter().any(|d| same_directory_key(d) == same_directory_key(dir))
        {
            return false;
        }
        self.refresh_external_sessions_on_event(server, None, tx)
    }

    pub(crate) fn refresh_external_sessions_on_event(&mut self, server: &ServerKey, provider: Option<&str>, tx: &mut Tx) -> bool {
        // Reconnection may hide a credential switch, even when Home isn't showing.
        let history_changed = provider.is_none() && crate::session::external_history::invalidate(self, server);
        let state = &self.kernel.slots.untracked(&EXTERNAL_SESSIONS).state;
        if let Some(id) = provider {
            // Any in-flight discovery or refresh may discover a newly enabled provider,
            // so treat every Loading state as potentially affected before filtering Ready catalogs.
            let affected = matches!(state, State::Loading { .. })
                || state
                    .data()
                    .is_some_and(|data| data.discovering() || data.backends.iter().any(|backend| backend.provider_id == id));
            if !affected {
                return false;
            }
        }
        if !self.invalidate_external_sessions(server) {
            return history_changed;
        }
        // Hide old account rows immediately. Settings defers discovery until Home is active.
        self.poll_external_sessions(tx);
        true
    }

    pub(crate) fn toggle_external_sessions(&mut self, tx: &mut Tx) {
        let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
        ext.poll_stamp.set(None);
        ext.enabled = !ext.enabled;
        ext.touch();
        if ext.enabled {
            self.poll_external_sessions(tx);
        } else {
            self.step_external(Event::LeftHome, tx);
        }
        tx.instant();
    }

    fn external_state_for_press(&self, scope: &Scope) -> Option<&State> {
        if self.settings_open() || view_scope(self).as_ref() != Some(scope) {
            return None;
        }
        self.kernel.slots.get(&EXTERNAL_SESSIONS).state_for(scope)
    }

    pub(crate) fn set_external_backend_filter(&mut self, scope: &Scope, backend: Option<String>, tx: &mut Tx) {
        if self
            .external_state_for_press(scope)
            .and_then(State::data)
            .is_some_and(|data| backend.as_ref().is_none_or(|id| data.backends.iter().any(|b| &b.id == id)))
        {
            let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
            ext.backend_filter = backend;
            ext.touch();
            tx.instant();
        }
    }

    pub(crate) fn toggle_external_attach(&mut self, scope: &Scope, tx: &mut Tx) {
        let Some(State::Ready { data, open: None, .. }) = self.external_state_for_press(scope) else { return };
        let Some(backend) = data.unlistable_backends.first().or_else(|| data.backends.first()).map(|b| b.id.clone()) else { return };
        let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
        ext.attach_input = TextEdit::default();
        ext.attach_backend = ext.attach_backend.is_none().then_some(backend);
        ext.attach_edited();
        if ext.attach_backend.is_some() {
            tx.focus("home-external-attach-input", false);
        }
        tx.instant();
    }

    pub(crate) fn set_external_attach_backend(&mut self, scope: &Scope, backend: String, tx: &mut Tx) {
        if let Some(State::Ready { data, open: None, .. }) = self.external_state_for_press(scope)
            && data.backends.iter().any(|b| b.id == backend)
        {
            let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
            if ext.attach_backend.as_ref() != Some(&backend) {
                ext.attach_input = TextEdit::default();
            }
            ext.attach_backend = Some(backend);
            ext.attach_edited();
            tx.instant();
        }
    }

    pub(crate) fn reload_external_sessions(&mut self, scope: &Scope, tx: &mut Tx) {
        if self.external_state_for_press(scope).is_some() {
            self.step_external(Event::Refresh(scope.clone()), tx);
        }
    }

    pub(crate) fn load_more_external_sessions(&mut self, scope: &Scope, tx: &mut Tx) {
        if self.external_state_for_press(scope).is_some() {
            let backend = self.kernel.slots.get(&EXTERNAL_SESSIONS).backend_filter.clone();
            self.step_external(Event::LoadMore { scope: scope.clone(), backend }, tx);
        }
    }

    pub(crate) fn submit_external_attach(&mut self, scope: &Scope, tx: &mut Tx) {
        if !self.can_write() {
            return;
        }
        let Some(State::Ready { data, open: None, .. }) = self.external_state_for_press(scope) else { return };
        let ext = self.kernel.slots.get(&EXTERNAL_SESSIONS);
        let Some(backend) = ext.attach_backend.as_deref() else { return };
        let request = ext.attach_request(scope, data, backend);
        self.step_external(Event::Open { scope: scope.clone(), request }, tx);
    }

    pub(crate) fn open_external_entry(&mut self, scope: &Scope, entry: &ExternalEntry, background: bool, tx: &mut Tx) {
        if !self.can_write() {
            return;
        }
        let Some(State::Ready { data, open: None, .. }) = self.external_state_for_press(scope) else { return };
        // A row from a prior refresh cannot submit if it disappeared from the active list.
        let Some(entry) = data.entries().find(|e| Arc::ptr_eq(e, entry)) else { return };
        let request = OpenRequest {
            key: entry.key(),
            backend: entry.backend_id.clone(),
            directory: entry.directory.clone(),
            id: entry.session.session_id.clone(),
            title: entry.session.title.clone(),
            account: match data.account(&entry.backend_id, &entry.directory) {
                Ok(account) => account,
                Err(_) => return,
            },
            destination: if background { Destination::Background } else { Destination::Foreground },
        };
        self.step_external(Event::Open { scope: scope.clone(), request: Ok(Box::new(request)) }, tx);
    }

    fn resolve_external(&mut self, scope: Scope, attempt: Attempt, result: Completion, tx: &mut Tx) {
        // Read-only check first: even obtaining the mutable tracked slot would stamp a stale reply.
        if view_scope(self).as_ref() == Some(&scope)
            && self.kernel.slots.untracked(&EXTERNAL_SESSIONS).state.accepts(&scope, attempt, &result)
        {
            self.step_external(Event::Resolved { scope, attempt, result }, tx);
        }
    }

    fn external_job(
        &self,
        scope: Scope,
        work: impl FnOnce(Server, Weak<Attempt>) -> BoxFuture<'static, (Attempt, Completion)> + Send + 'static,
    ) {
        let Some(listing) = self.kernel.slots.untracked(&EXTERNAL_SESSIONS).state.listing() else { return };
        let live = Arc::downgrade(listing);
        self.job_async(move |server| async move {
            if live.strong_count() == 0 {
                return Box::new(|_: &mut App, _: &mut Tx| {}) as crate::jobs::Apply;
            }
            let (attempt, result) = work(server, live.clone()).await;
            if live.strong_count() == 0 {
                return Box::new(|_: &mut App, _: &mut Tx| {}) as crate::jobs::Apply;
            }
            Box::new(move |s: &mut App, tx: &mut Tx| s.resolve_external(scope, attempt, result, tx)) as crate::jobs::Apply
        });
    }

    fn step_external(&mut self, event: Event<'_>, tx: &mut Tx) -> bool {
        let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
        let effects = ext.state.step(&mut ext.seq, event);
        let mut changed = false;
        for effect in effects {
            changed = true;
            match effect {
                Effect::Redraw => {}
                Effect::ResetControls => self.kernel.slots.get_mut(&EXTERNAL_SESSIONS).reset_controls(),
                Effect::AccountChanged(id) => self.kernel.slots.get_mut(&EXTERNAL_SESSIONS).account_changed(&id),
                Effect::Load { scope, attempt, query } => {
                    self.external_job(scope, move |server, _| {
                        Box::pin(async move { (attempt, Completion::Load(query.run(&server).await)) })
                    });
                }
                Effect::More { scope, attempt, targets } => {
                    self.external_job(scope, move |server, live| {
                        Box::pin(async move { (attempt, Completion::More(fetch_more(&server, targets, &live).await)) })
                    });
                }
                Effect::Open { scope, attempt, listing, request } => {
                    self.external_job(scope, move |server, live| {
                        Box::pin(async move { request.send(&server, attempt, listing, &live).await })
                    });
                }
                Effect::Opened { opened, destination } => {
                    let id = crate::session::external_history::opened(self, opened.result, opened.account.as_deref(), tx);
                    if matches!(destination, Destination::Attach) {
                        self.kernel.slots.get_mut(&EXTERNAL_SESSIONS).attach_input.clear();
                    }
                    if matches!(destination, Destination::Background) {
                        self.open_in_background(&id);
                    } else if *self.route == Route::Home && !self.settings_open() {
                        self.clear_home_search(false, tx);
                        self.open(&id, tx);
                    }
                }
            }
        }
        if changed {
            self.kernel.slots.get_mut(&EXTERNAL_SESSIONS).touch();
            tx.instant();
        }
        changed
    }
}

// A sweep may run before the next DERIVE_SEARCH poll. Never evict visible rows.
pub(crate) fn sweep(s: &mut App) {
    if *Tracked::untracked(&s.route) != Route::Home
        && s.kernel.slots.try_untracked(&EXTERNAL_SESSIONS).is_some_and(|ext| ext.state.scope().is_some())
    {
        s.step_external(Event::LeftHome, &mut Tx::default());
    }
}

#[cfg(feature = "perf-monitor")]
pub(crate) fn estimated_bytes(s: &App) -> usize {
    s.kernel.slots.try_untracked(&EXTERNAL_SESSIONS).map_or(0, ExternalSessions::retained_bytes)
}

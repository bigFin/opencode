//! A cursor belongs to one backend, request directory and opaque account context.
//! See packages/protocol/src/groups/acp.ts and packages/core/src/session/acp/external.ts.
use super::*;
use opencode_kit::client::acp::AcpErrorKind;
use opencode_kit::wire_error::WireError;

const MAX_TARGETS: usize = 32;
const MAX_ROWS: usize = 1024;
const MAX_PAGES: usize = 64;
const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_ERROR_BYTES: usize = 512;
const DATA_BYTES: usize = MAX_BYTES - 2 * MAX_ERROR_BYTES;
const LIMIT: &str = "External session limit reached. Select a project or refresh to narrow the list.";

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Target {
    backend: String,
    directory: String,
}

pub(super) struct Request {
    index: usize,
    target: Target,
    cursor: String,
    account: Option<String>,
}

#[derive(Default)]
enum Pagination {
    #[default]
    End,
    More {
        cursor: String,
        history: Vec<String>,
    },
}

struct Listing {
    target: Target,
    name: String,
    // Also needed for manual attach on empty, final and unlistable pages.
    account: Option<String>,
    status: Status,
    pagination: Pagination,
    entries: Vec<ExternalEntry>,
}

#[derive(PartialEq)]
enum Status {
    Pending,
    Failed,
    Rejected,
    Listed,
    Manual,
}

pub(super) enum Account {
    Known(Option<String>),
    Retry(Expected),
}

#[derive(Clone)]
pub(super) enum Expected {
    Unknown,
    // A known absent token must still compare unequal to a newly issued token.
    Known(Option<String>),
}

impl Expected {
    pub(super) fn changed(&self, fresh: &Option<String>) -> bool {
        matches!(self, Self::Known(old) if old != fresh)
    }
}

impl Listing {
    fn request(&self, index: usize) -> Option<Request> {
        let Pagination::More { cursor, .. } = &self.pagination else { return None };
        Some(Request { index, target: self.target.clone(), cursor: cursor.clone(), account: self.account.clone() })
    }

    fn bytes(&self) -> usize {
        self.target.backend.capacity()
            + self.name.capacity()
            + self.target.directory.capacity()
            + self.entries.capacity() * size_of::<ExternalEntry>()
            + self.entries.iter().map(|entry| entry.bytes()).sum::<usize>()
            + optional_bytes(&self.account)
            + match &self.pagination {
                Pagination::End => 0,
                Pagination::More { cursor, history } => {
                    cursor.capacity() + history.capacity() * size_of::<String>() + history.iter().map(String::capacity).sum::<usize>()
                }
            }
    }

    fn append(&mut self, page: AcpSessionList, mut rows: usize, mut bytes: usize) -> Result<(), &'static str> {
        // Exhaustion, limits and cycles all drop the old chain and disable Load more.
        let previous = std::mem::take(&mut self.pagination);
        if !page.supports_list {
            return Ok(());
        }
        let mut seen: HashSet<&str> = self.entries.iter().map(|e| e.session.session_id.as_str()).collect();
        let mut accepted = Vec::new();
        let mut limited = false;
        for (index, session) in page.sessions.iter().enumerate() {
            if !seen.insert(&session.session_id) {
                continue;
            }
            let cost = session_bytes(session)
                + self.target.backend.len()
                + self.name.len()
                + self.target.directory.len()
                + size_of::<Row>()
                + 3 * size_of::<usize>();
            if rows == 0 || cost > bytes {
                limited = true;
                break;
            }
            rows -= 1;
            bytes -= cost;
            accepted.push(index);
        }
        drop(seen);
        let mut sessions = page.sessions;
        self.entries.reserve_exact(accepted.len());
        // Move accepted rows without copying wire strings. Indices stay valid in reverse order.
        for index in accepted.into_iter().rev() {
            self.entries.push(Arc::new(Row {
                backend_id: self.target.backend.clone(),
                backend_name: self.name.clone(),
                directory: self.target.directory.clone(),
                session: sessions.swap_remove(index),
            }));
        }
        if limited {
            return Err(LIMIT);
        }
        let Some(cursor) = page.next_cursor else { return Ok(()) };
        let headroom = bytes.checked_sub(cursor.capacity()).ok_or(LIMIT)?;
        let history = match previous {
            Pagination::End => Vec::new(),
            Pagination::More { cursor: used, mut history } => {
                if cursor == used || history.contains(&cursor) {
                    return Ok(());
                }
                // Page one had no cursor. The used token's bytes are already charged,
                // but moving it into history needs one more slot alongside the new token.
                if history.len() + 2 >= MAX_PAGES || size_of::<String>() > headroom {
                    return Err(LIMIT);
                }
                history.reserve_exact(1);
                history.push(used);
                history
            }
        };
        self.pagination = Pagination::More { cursor, history };
        Ok(())
    }
}

fn optional_bytes(s: &Option<String>) -> usize {
    s.as_ref().map_or(0, String::capacity)
}

#[cfg(feature = "perf-monitor")]
impl ExternalSessions {
    /// Heap retained by the slot at export time. Keep these costs separate from the
    /// listing's MAX_BYTES budget; the shared server key belongs to the server store.
    pub(super) fn retained_bytes(&self) -> usize {
        let (undo, redo) = self.attach_input.history_len();
        // Rune exposes history lengths, not allocation sizes. Use the same estimate as Switcher.
        let controls = self.attach_input.text.capacity()
            + (undo + redo) * 64
            + optional_bytes(&self.backend_filter)
            + optional_bytes(&self.attach_backend);
        let arc_header = 2 * size_of::<usize>();
        let scope = self.state.scope().map_or(0, |s| {
            arc_header
                + size_of::<ScopeData>()
                + optional_bytes(&s.selected_dir)
                + s.directories.capacity() * size_of::<String>()
                + s.directories.iter().map(String::capacity).sum::<usize>()
        });
        let listing = self.state.listing().map_or(0, |_| arc_header + size_of::<Attempt>());
        let data = match &self.state {
            State::Loading { incoming: data, .. } | State::Ready { data, .. } => size_of::<ReadyData>() + data.bytes(),
            _ => 0,
        };
        let pending = self.state.opening().map_or(0, |p| size_of::<OpenPending>() + p.key.capacity());
        let failure = match &self.state {
            State::Failed { message, .. } => message.capacity(),
            _ => 0,
        };
        controls + scope + listing + data + pending + failure
    }
}

fn session_bytes(s: &AcpExternalSession) -> usize {
    s.session_id.capacity() + s.cwd.capacity() + optional_bytes(&s.title) + optional_bytes(&s.updated_at)
}
impl Row {
    fn bytes(&self) -> usize {
        size_of::<Row>()
            + 2 * size_of::<usize>()
            + self.backend_id.capacity()
            + self.backend_name.capacity()
            + self.directory.capacity()
            + session_bytes(&self.session)
    }
}

#[derive(Default)]
pub(crate) struct ReadyData {
    pub backends: Vec<AcpBackend>,
    pub unlistable_backends: Vec<AcpBackend>,
    pub partial_error: Option<String>,
    pub open_error: Option<String>,
    listings: Vec<Listing>,
    discovery: Discovery,
}

impl ReadyData {
    pub fn entries(&self) -> impl Iterator<Item = &ExternalEntry> {
        self.listings.iter().flat_map(|l| &l.entries)
    }
    pub fn count(&self) -> usize {
        self.listings.iter().map(|l| l.entries.len()).sum()
    }
    pub fn has_more(&self, backend: Option<&str>) -> bool {
        self.listings.iter().any(|l| matches!(l.pagination, Pagination::More { .. }) && backend.is_none_or(|b| l.target.backend == b))
    }
    pub(super) fn account(&self, backend: &str, directory: &str) -> Result<Account, String> {
        let listing = self
            .listings
            .iter()
            .find(|l| l.target.backend == backend && l.target.directory == directory)
            .ok_or("Refresh to discover this harness.")?;
        match listing.status {
            Status::Failed => Ok(Account::Retry(self.discovery.expected(&listing.target))),
            Status::Rejected => Err("Refresh to discover this harness.".into()),
            Status::Pending => Err("Still checking this harness. Try again when discovery finishes.".into()),
            _ => Ok(Account::Known(listing.account.clone())),
        }
    }
    pub(super) fn for_discovery(previous: Option<Box<Self>>) -> Box<Self> {
        let mut incoming = Box::<Self>::default();
        // Retain comparison keys only. Old rows, cursors and errors must not be
        // rendered or become actionable while the replacement is in flight.
        if let Some(mut old) = previous {
            // Each comparison replaces a larger, already budgeted Listing. Move
            // failed targets' tokens too, rather than copying them on every retry.
            incoming.discovery.previous = Vec::with_capacity(old.listings.len());
            for l in old.listings {
                let expected = match l.status {
                    Status::Listed | Status::Manual => Expected::Known(l.account),
                    _ => old.discovery.take(&l.target).map_or(Expected::Unknown, |(_, value)| value),
                };
                incoming.discovery.previous.push((l.target, expected));
            }
            debug_assert!(incoming.bytes() <= DATA_BYTES);
        }
        incoming
    }
    pub(super) fn requests(&self, backend: Option<&str>) -> Vec<Request> {
        self.listings
            .iter()
            .enumerate()
            .filter(|(_, l)| backend.is_none_or(|b| l.target.backend == b))
            .filter_map(|(index, listing)| listing.request(index))
            .collect()
    }
    pub(super) fn bytes(&self) -> usize {
        self.discovery.bytes()
            + self.listings.capacity() * size_of::<Listing>()
            + self.listings.iter().map(Listing::bytes).sum::<usize>()
            + optional_bytes(&self.partial_error)
            + optional_bytes(&self.open_error)
            + (self.backends.capacity() + self.unlistable_backends.capacity()) * size_of::<AcpBackend>()
            + self.backends.iter().chain(&self.unlistable_backends).map(backend_bytes).sum::<usize>()
    }
    fn append(&mut self, index: usize, page: AcpSessionList) {
        let rows = MAX_ROWS.saturating_sub(self.count());
        let bytes = DATA_BYTES.saturating_sub(self.bytes());
        if let Err(limit) = self.listings[index].append(page, rows, bytes) {
            self.record_partial_error(limit.to_owned());
        }
    }

    pub(super) fn record_partial_error(&mut self, message: String) {
        if self.partial_error.is_some() {
            return;
        }
        let capped = cap_error(message, MAX_BYTES.saturating_sub(self.bytes()));
        if !capped.is_empty() {
            self.partial_error = Some(capped);
        }
    }

    pub(super) fn set_open_error(&mut self, message: String) {
        self.open_error = None;
        let capped = cap_error(message, MAX_BYTES.saturating_sub(self.bytes()));
        self.open_error = (!capped.is_empty()).then_some(capped);
    }

    pub(super) fn merge(&mut self, batch: Batch) -> Result<(), Reset> {
        for (index, result) in batch? {
            match result {
                Reply::Page(page) => self.append(index, page),
                // A target-local failure owns neither the cursor nor a concurrent open.
                Reply::Failed(error) => self.record_partial_error(error),
                Reply::Rechecked { message, page } => {
                    // A directory may disable ACP independently. Retire only its data;
                    // neither another listing nor an already submitted Open owns this cursor.
                    let listing = &mut self.listings[index];
                    listing.entries = Vec::new();
                    listing.account = None;
                    listing.pagination = Pagination::End;
                    listing.status = Status::Rejected;
                    if let Some(page) = page {
                        self.accept_first(index, page);
                    } else {
                        self.record_partial_error(message);
                    }
                }
                Reply::Limited => {
                    self.listings[index].pagination = Pagination::End;
                    self.partial_error = Some(LIMIT.to_owned());
                }
            }
        }
        Ok(())
    }
}

fn cap_error(mut message: String, headroom: usize) -> String {
    let limit = headroom.min(MAX_ERROR_BYTES);
    if limit == 0 {
        return String::new();
    }
    if message.len() > limit {
        let mut end = limit;
        while end > 0 && !message.is_char_boundary(end) {
            end -= 1;
        }
        message.truncate(end);
    }
    message.shrink_to_fit();
    message
}

fn backend_bytes(b: &AcpBackend) -> usize {
    b.id.capacity() + b.name.capacity() + b.provider_id.capacity()
}

pub(super) enum Reset {
    Restart,
    Failed(String),
}

/// InvalidRequestError also covers malformed IDs and sessions that no longer exist.
pub(super) fn failure(err: WireError) -> Result<String, Reset> {
    if err.status() == Some(401) {
        return Err(Reset::Failed(explanation(err)));
    }
    if matches!(err.status(), Some(403 | 404)) || (err.status() == Some(400) && err.invalid_request_field() == Some("accountContext"))
    {
        return Err(Reset::Restart);
    }
    if AcpErrorKind::from(&err) == AcpErrorKind::InvalidRequest {
        let message = err.message().unwrap_or_default().to_ascii_lowercase();
        if ["account context", "accountcontext", "account"].iter().any(|subject| {
            message.split_once(subject).is_some_and(|(before, after)| {
                before.ends_with("stale ")
                    || [" changed", " has changed", " mismatch", " does not match", " no longer matches", " is stale"]
                        .iter()
                        .any(|reason| after.starts_with(reason))
            })
        }) {
            return Err(Reset::Restart);
        }
        return Ok("Check the session ID, harness and project, or refresh the session list.".into());
    }
    Ok(explanation(err))
}

fn explanation(err: WireError) -> String {
    match AcpErrorKind::from(&err) {
        AcpErrorKind::Forbidden => {
            "External sessions are disabled or forbidden. Check experimental.acp_external_sessions on the server.".into()
        }
        AcpErrorKind::ProviderNotFound => "ACP provider not found. Refresh to discover available harnesses.".into(),
        AcpErrorKind::LocationNotFound => "ACP location not found. Refresh or select another project.".into(),
        _ => cap_error(err.kind.to_string(), MAX_ERROR_BYTES),
    }
}

const PARALLEL: usize = 4;

// Only the UI thread advances these indices. Listings are append-only, so later
// discovery cannot renumber an outstanding page or disturb a pending open.
#[derive(Default)]
struct Discovery {
    directory: usize,
    listing: usize,
    active: usize,
    supported: bool,
    previous: Vec<(Target, Expected)>,
}

impl Discovery {
    fn expected(&self, target: &Target) -> Expected {
        self.previous.iter().find(|(t, _)| t == target).map_or(Expected::Unknown, |(_, value)| value.clone())
    }

    fn take(&mut self, target: &Target) -> Option<(Target, Expected)> {
        let index = self.previous.iter().position(|(t, _)| t == target)?;
        Some(self.previous.swap_remove(index))
    }

    fn bytes(&self) -> usize {
        self.previous.capacity() * size_of::<(Target, Expected)>()
            + self
                .previous
                .iter()
                .map(|(t, account)| {
                    let token = match account {
                        Expected::Known(value) => optional_bytes(value),
                        Expected::Unknown => 0,
                    };
                    t.backend.capacity() + t.directory.capacity() + token
                })
                .sum::<usize>()
    }
}

impl ExternalSessions {
    pub(super) fn account_changed(&mut self, backend: &str) {
        if self.backend_filter.as_deref() == Some(backend) {
            self.backend_filter = None;
        }
        if self.attach_backend.as_deref() == Some(backend) {
            self.attach_backend = None;
            self.attach_input = TextEdit::default();
        }
    }
}

pub(super) enum Query {
    Catalog(String),
    First(usize, Target),
}

pub(super) enum Answer {
    Catalog(String, Result<AcpEndpoint<Vec<AcpBackend>>, WireError>),
    First(usize, Result<AcpSessionList, WireError>),
}

impl Query {
    pub(super) async fn run(self, server: &Server) -> Answer {
        match self {
            Self::Catalog(dir) => {
                let result = server.list_acp_backends(Some(&dir)).await;
                Answer::Catalog(dir, result)
            }
            Self::First(index, target) => {
                Answer::First(index, server.list_acp_sessions(&target.backend, &target.directory, None).await)
            }
        }
    }
}

impl ReadyData {
    pub fn discovering(&self) -> bool {
        self.discovery.active != 0
    }

    pub(super) fn schedule(&mut self, scope: &Scope, attempt: Attempt) -> Effects<Effect> {
        let mut effects = Effects::none();
        let d = &mut self.discovery;
        while d.active < PARALLEL {
            let query = if let Some(dir) = scope.directories.get(d.directory) {
                d.directory += 1;
                Query::Catalog(dir.clone())
            } else if let Some(listing) = self.listings.get(d.listing) {
                d.listing += 1;
                Query::First(d.listing - 1, listing.target.clone())
            } else {
                break;
            };
            d.active += 1;
            effects.push(Effect::Load { scope: scope.clone(), attempt, query });
        }
        effects
    }

    fn receive(&mut self, answer: Answer) {
        self.discovery.active -= 1;
        match answer {
            Answer::Catalog(_, Ok(AcpEndpoint::Unsupported)) => {}
            Answer::Catalog(dir, Err(err)) => self.record_partial_error(format!("{dir}: {}", explanation(err))),
            Answer::Catalog(dir, Ok(AcpEndpoint::Supported(backends))) => {
                self.discovery.supported = true;
                for backend in backends {
                    if self.listings.iter().any(|l| l.target.directory == dir && l.target.backend == backend.id) {
                        continue;
                    }
                    let cost = size_of::<Listing>() + size_of::<AcpBackend>() + 2 * backend_bytes(&backend) + dir.len();
                    if self.listings.len() == MAX_TARGETS || self.bytes() + cost > DATA_BYTES {
                        self.record_partial_error(LIMIT.into());
                        break;
                    }
                    if !self.backends.iter().any(|b| b.id == backend.id) {
                        self.backends.reserve_exact(1);
                        self.backends.push(backend.clone());
                    }
                    self.listings.reserve_exact(1);
                    self.listings.push(Listing {
                        target: Target { backend: backend.id, directory: dir.clone() },
                        name: backend.name,
                        status: Status::Pending,
                        account: None,
                        pagination: Pagination::End,
                        entries: Vec::new(),
                    });
                }
            }
            Answer::First(i, Err(err)) => {
                let l = &mut self.listings[i];
                l.status = Status::Failed;
                let message = format!("{} ({}): {}", l.name, l.target.directory, explanation(err));
                self.record_partial_error(message);
            }
            Answer::First(i, Ok(page)) => self.accept_first(i, page),
        }
    }

    fn accept_first(&mut self, i: usize, mut page: AcpSessionList) {
        if self.bytes() + optional_bytes(&page.account_context) > DATA_BYTES {
            self.listings[i].status = Status::Failed;
            self.record_partial_error(LIMIT.into());
            return;
        }
        let l = &mut self.listings[i];
        l.account = page.account_context.take();
        l.status = if page.supports_list { Status::Listed } else { Status::Manual };
        let id = &self.listings[i].target.backend;
        if page.supports_list {
            self.unlistable_backends.retain(|b| b.id != *id);
        } else if !self.unlistable_backends.iter().any(|b| b.id == *id)
            && !self.listings.iter().any(|l| l.target.backend == *id && l.status == Status::Listed)
            && let Some(b) = self.backends.iter().find(|b| b.id == *id)
            && self.bytes() + size_of::<AcpBackend>() + backend_bytes(b) <= DATA_BYTES
        {
            self.unlistable_backends.reserve_exact(1);
            self.unlistable_backends.push(b.clone());
        }
        self.append(i, page);
    }
}

impl State {
    pub(super) fn discovered(&mut self, seq: &mut Seq, scope: Scope, attempt: Attempt, answer: Answer) -> Effects<Effect> {
        // Authentication belongs to the server, not one directory. Retire the
        // generation before scheduling any more work or publishing another row.
        if let Answer::Catalog(_, Err(err)) | Answer::First(_, Err(err)) = &answer
            && err.status() == Some(401)
        {
            return self.reset(seq, scope, Reset::Failed(explanation(err.clone())));
        }
        let first = matches!(answer, Answer::First(..));
        let data = match self {
            Self::Loading { incoming, .. } => incoming,
            Self::Ready { data, .. } => data,
            _ => unreachable!(),
        };
        // Compare before admission so replacing a large token doesn't require
        // space for two copies. Failed requests keep their retry guard charged.
        let comparison = match &answer {
            Answer::First(i, Ok(page)) => data
                .discovery
                .take(&data.listings[*i].target)
                .map(|(target, expected)| (*i, target, expected.changed(&page.account_context), expected)),
            _ => None,
        };
        data.receive(answer);
        let mut effects = data.schedule(&scope, attempt);
        if let Some((i, target, changed, expected)) = comparison {
            if changed {
                effects.push(Effect::AccountChanged(target.backend));
            } else if data.listings[i].status == Status::Failed {
                // An over-budget page was rejected. Keep the original binding.
                data.discovery.previous.push((target, expected));
            }
        }
        if !data.discovering() {
            data.discovery.previous.retain(|(target, _)| {
                if data.listings.iter().any(|l| l.target == *target) {
                    return true;
                }
                effects.push(Effect::AccountChanged(target.backend.clone()));
                false
            });
            data.discovery.previous.shrink_to_fit();
        }
        // Publish as soon as one harness answers. Later replies only extend this
        // generation's data; they never replace the user's open or pagination job.
        if (first || !data.discovering())
            && let Self::Loading { incoming, listing, .. } = self
        {
            let data = std::mem::take(incoming);
            *self = if data.backends.is_empty()
                && let Some(message) = data.partial_error.as_ref()
            {
                Self::Failed { scope, message: message.clone() }
            } else if !data.discovery.supported {
                Self::Unsupported { scope }
            } else {
                Self::Ready { scope, listing: listing.clone(), data, load_more: None, open: None }
            };
        }
        effects.push(Effect::Redraw);
        effects
    }
}

pub(super) enum Reply {
    Page(AcpSessionList),
    Failed(String),
    Rechecked { message: String, page: Option<AcpSessionList> },
    Limited,
}

pub(super) type Batch = Result<Vec<(usize, Reply)>, Reset>;

pub(super) async fn fetch_more(server: &Server, requests: Vec<Request>, live: &Weak<Attempt>) -> Batch {
    let mut remaining = MAX_BYTES;
    let mut replies = Vec::with_capacity(requests.len());
    for request in requests.into_iter().take_while(|_| live.strong_count() != 0) {
        let target = request.target;
        let result = server.list_acp_sessions(&target.backend, &target.directory, Some(&request.cursor)).await;
        if live.strong_count() == 0 {
            return Err(Reset::Restart);
        }
        let (page, refusal) = match result {
            Err(err) if err.status() == Some(403) => {
                let message = format!("{} ({}): {}", target.backend, target.directory, explanation(err));
                let page = match server.list_acp_backends(Some(&target.directory)).await {
                    Ok(AcpEndpoint::Supported(backends))
                        if live.strong_count() != 0 && backends.iter().any(|b| b.id == target.backend) =>
                    {
                        match server.list_acp_sessions(&target.backend, &target.directory, None).await {
                            Err(err) if err.status() == Some(401) => return Err(Reset::Failed(explanation(err))),
                            result => result.ok(),
                        }
                    }
                    Err(err) if err.status() == Some(401) => return Err(Reset::Failed(explanation(err))),
                    _ => None,
                };
                (page, Some(message))
            }
            // Cursor refusal or a vanished target is not a transient page failure.
            // Restart from discovery once; a fresh first-page failure does not loop.
            Err(err) if matches!(err.status(), Some(400 | 404)) => return Err(Reset::Restart),
            Err(err) => {
                replies.push((request.index, Reply::Failed(failure(err)?)));
                continue;
            }
            Ok(page) => (Some(page), None),
        };
        // Compare exact tokens, including None vs Some(""). The new account's page
        // establishes neither the provenance of the old rows nor of pending opens.
        if page.as_ref().is_some_and(|page| request.account != page.account_context) {
            return Err(Reset::Restart);
        }
        let page = page.filter(|page| {
            let cost = page.sessions.capacity() * size_of::<AcpExternalSession>()
                + page.sessions.iter().map(session_bytes).sum::<usize>()
                + optional_bytes(&page.next_cursor)
                + optional_bytes(&page.account_context);
            if cost > remaining {
                return false;
            }
            remaining -= cost;
            true
        });
        let reply = match (refusal, page) {
            (Some(message), page) => Reply::Rechecked { message, page },
            (None, Some(page)) => Reply::Page(page),
            (None, None) => Reply::Limited,
        };
        replies.push((request.index, reply));
    }
    Ok(replies)
}

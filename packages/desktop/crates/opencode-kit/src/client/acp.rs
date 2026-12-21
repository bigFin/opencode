//! Experimental external ACP session discovery and lazy-open endpoints
//! (`packages/protocol/src/groups/acp.ts`):
//! - `GET /api/experimental/acp/backends`
//! - `GET /api/experimental/acp/backends/:backend/sessions`
//! - `POST /api/experimental/acp/backends/:backend/sessions/open`
//! - Session-scoped passive history, sync, fork and local unbind (no location envelope).

use std::time::Duration;

use serde::{Deserialize, Deserializer};
use serde_json::Value;

use super::{Server, encode_component};
use crate::integration::location_query;
use crate::wire_error::{WireError, WireKind};

/// Outcome of calling an experimental ACP endpoint that older servers may not implement.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AcpEndpoint<T> {
    Supported(T),
    /// Missing experimental route.
    Unsupported,
}

/// One enabled ACP harness returned by `GET /api/experimental/acp/backends`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpBackend {
    pub id: String,
    pub name: String,
    pub provider_id: String,
}

/// One external session summary returned by `GET /api/experimental/acp/backends/:backend/sessions`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpExternalSession {
    pub session_id: String,
    pub cwd: String,
    pub title: Option<String>,
    pub updated_at: Option<String>,
    pub updated_ms: Option<i64>,
}

/// Response payload from `GET /api/experimental/acp/backends/:backend/sessions`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpSessionList {
    pub supports_list: bool,
    pub sessions: Vec<AcpExternalSession>,
    pub next_cursor: Option<String>,
    pub account_context: Option<String>,
}

/// Response payload from `POST /api/experimental/acp/backends/:backend/sessions/open`.
#[derive(Clone, Debug)]
pub struct AcpOpenResult {
    pub created: bool,
    pub backend_id: String,
    pub external_session_id: String,
    pub session: Box<crate::model::SessionInfo>,
}

/// Display-only data, never input to the native message or tool stores.
/// `packages/schema/src/acp-history.ts`: null support means not negotiated yet.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct AcpHistory {
    #[serde(deserialize_with = "Option::deserialize")]
    pub supported: Option<bool>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub snapshot: Option<AcpHistorySnapshot>,
    #[serde(rename = "syncedAt", default, deserialize_with = "present")]
    pub synced_at: Option<f64>,
}

// optionalKey differs from NullOr: present fields must not be null.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct AcpHistorySnapshot {
    pub version: u8,
    pub entries: Vec<AcpHistoryEntry>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AcpHistoryEntry {
    User {
        text: Box<str>,
    },
    Assistant {
        text: Box<str>,
    },
    Thought {
        text: Box<str>,
    },
    ToolCall {
        #[serde(rename = "toolCallId")]
        tool_call_id: Box<str>,
        title: Box<str>,
        #[serde(default, deserialize_with = "present")]
        status: Option<AcpToolStatus>,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AcpToolStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct AcpUnbindResult {
    #[serde(rename = "sessionID")]
    pub session_id: String,
    pub detached: bool,
}

/// Unlike discovery, a session probe can confirm that a previously valid binding is gone.
#[derive(Debug)]
pub enum AcpSessionError {
    Detached,
    AccountMismatch,
    AccessLost,
    Unsupported,
    Other(WireError),
}

impl From<WireError> for AcpSessionError {
    fn from(e: WireError) -> Self {
        match &e.kind {
            WireKind::Status { status: 400, .. } if e.invalid_request_field() == Some("accountContext") => Self::AccountMismatch,
            WireKind::Status { status: 400, message: Some(m), .. } => {
                let lower = m.to_ascii_lowercase();
                if lower.contains("not bound to an external acp session") || lower.contains("not an external acp session") {
                    Self::Detached
                } else if e.invalid_request_field() == Some("sessionID")
                    && lower.contains("external acp session scope or ownership changed")
                {
                    Self::AccessLost
                } else {
                    Self::Other(e)
                }
            }
            WireKind::Status { status: 404, tag: Some(_), .. } | WireKind::NotOpenCode { status: 401 | 403, .. } => Self::AccessLost,
            _ if e.is_auth_or_redirect() => Self::AccessLost,
            _ if is_acp_endpoint_unsupported(&e) => Self::Unsupported,
            _ => Self::Other(e),
        }
    }
}

fn session_path(session_id: &str, action: &str) -> String {
    format!("/api/experimental/acp/sessions/{}/{action}", encode_component(session_id))
}

impl Server {
    /// Reads only the authorized cached snapshot; never negotiates with the harness.
    pub async fn get_acp_session_history(&self, session_id: &str) -> Result<AcpHistory, AcpSessionError> {
        let path = session_path(session_id, "history");
        parse_history("GET", &path, self.get_within(&path, Duration::from_secs(15)).await)
    }

    pub async fn sync_acp_session_history(&self, session_id: &str) -> Result<AcpHistory, AcpSessionError> {
        let path = session_path(session_id, "history/sync");
        parse_history("POST", &path, self.post_acp_session(&path).await)
    }

    async fn post_acp_session(&self, path: &str) -> Result<Value, WireError> {
        self.write_raw("POST", path, Some(Vec::new()), Some(Duration::from_secs(60))).await
    }

    /// Forks a bound external session in its harness, not the local transcript.
    /// The expected parent identity is optional for wrappers opened from native sessions or restored tabs.
    pub async fn fork_acp_session(
        &self,
        session_id: &str,
        parent: Option<(&str, &str)>,
        account_context: Option<&str>,
    ) -> Result<AcpOpenResult, AcpSessionError> {
        let path = session_path(session_id, "fork");
        let result = match account_context {
            Some(context) => {
                self.write_within("POST", &path, Some(serde_json::json!({ "accountContext": context })), Duration::from_secs(60))
                    .await
            }
            None => self.post_acp_session(&path).await,
        };
        let value = result.map_err(|error| match &error.kind {
            WireKind::Status { status: 404, .. } | WireKind::NotOpenCode { status: 404, .. } => AcpSessionError::AccessLost,
            WireKind::Status { status: 400, message: Some(message), .. } if message.contains("ACP fork scope unconfirmed") => {
                AcpSessionError::AccessLost
            }
            _ => error.into(),
        })?;
        let child = parse_open_result(&path, &value, parent.map(|(backend, _)| backend), None, "fork")?;
        if !child.created || child.session.id == session_id || parent.is_some_and(|(_, id)| child.external_session_id == id) {
            return Err(
                WireError::new("POST", &path, WireKind::Shape("ACP fork response is not a newly created child".into())).into()
            );
        }
        Ok(child)
    }

    pub async fn unbind_acp_session(&self, session_id: &str) -> Result<AcpUnbindResult, AcpSessionError> {
        let path = session_path(session_id, "unbind");
        let value = self.post_acp_session(&path).await?;
        serde_json::from_value::<AcpUnbindResult>(value)
            .ok()
            .filter(|r| r.detached && r.session_id == session_id)
            .ok_or_else(|| WireError::new("POST", &path, WireKind::Shape("Invalid ACP unbind response".into())).into())
    }
}

fn parse_history(method: &'static str, path: &str, result: Result<Value, WireError>) -> Result<AcpHistory, AcpSessionError> {
    serde_json::from_value::<AcpHistory>(result?)
        .ok()
        .filter(|history| {
            history.snapshot.as_ref().is_none_or(|s| {
                s.version == 1
                    && !s
                        .entries
                        .iter()
                        .any(|e| matches!(e, AcpHistoryEntry::ToolCall { tool_call_id, .. } if tool_call_id.is_empty()))
            })
        })
        .ok_or_else(|| WireError::new(method, path, WireKind::Shape("Invalid ACP history response".into())).into())
}

pub fn is_acp_endpoint_unsupported(err: &WireError) -> bool {
    AcpErrorKind::from(err) == AcpErrorKind::Unsupported
}

/// Distinguish a missing experimental route from a refusal by an ACP backend.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AcpErrorKind {
    Unsupported,
    Forbidden,
    ProviderNotFound,
    LocationNotFound,
    InvalidRequest,
    Transient,
    Other,
}

impl From<&WireError> for AcpErrorKind {
    fn from(err: &WireError) -> Self {
        match &err.kind {
            WireKind::Status { status: 403, .. } => Self::Forbidden,
            WireKind::Status { status: 404, tag: Some(tag), .. } if tag == "ProviderNotFoundError" => Self::ProviderNotFound,
            WireKind::Status { status: 404, tag: Some(tag), .. } if tag == "LocationNotFoundError" => Self::LocationNotFound,
            WireKind::Status { status: 404 | 405 | 501, .. } | WireKind::NotOpenCode { status: 404 | 405 | 501, .. } => {
                Self::Unsupported
            }
            WireKind::Status { status: 400, tag: Some(tag), .. } if tag == "InvalidRequestError" => Self::InvalidRequest,
            _ if err.is_invalid_cursor_error() => Self::InvalidRequest,
            _ if err.transient() => Self::Transient,
            _ => Self::Other,
        }
    }
}

// WireError normally includes the full request target in Display. ACP cursors are opaque;
// never include the query in an error, even when the server echoes it back.
fn without_query(mut err: WireError) -> WireError {
    if let Some(index) = err.path.find('?') {
        err.path.truncate(index);
    }
    if let WireKind::Status { message, .. } = &mut err.kind
        && message.as_deref().is_some_and(|m| m.contains("?cursor=") || m.contains("&cursor=") || m.contains("?location"))
    {
        *message = None;
    }
    err
}

fn non_empty(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

/// Preserves opaque server-issued strings (session IDs, pagination cursors, account tokens) verbatim.
fn non_empty_raw(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned)
}

/// Parses an RFC 3339 / ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS[.frac](Z|+HH:MM|-HH:MM)`) into
/// Unix epoch milliseconds without pulling in extra date crates.
pub fn parse_rfc3339_ms(raw: &str) -> Option<i64> {
    fn digits(bytes: &[u8]) -> Option<i64> {
        bytes.iter().try_fold(0, |n, &b| b.is_ascii_digit().then(|| n * 10 + i64::from(b - b'0')))
    }

    let b = raw.as_bytes();
    if b.len() < 20 || !b.is_ascii() {
        return None;
    }
    if b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year = digits(&b[..4])?;
    let month = digits(&b[5..7])?;
    let day = digits(&b[8..10])?;
    let hour = digits(&b[11..13])?;
    let minute = digits(&b[14..16])?;
    let second = digits(&b[17..19])?;
    let days_in_month = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => 28 + i64::from(year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)),
        _ => return None,
    };
    if !(1..=days_in_month).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let mut rest = &b[19..];
    let mut millis: i64 = 0;
    if let [b'.', after_dot @ ..] = rest {
        let count = after_dot.iter().take_while(|b| b.is_ascii_digit()).count();
        if count == 0 {
            return None;
        }
        let mut scale = 100i64;
        for &ch in after_dot[..count].iter().take(3) {
            millis += i64::from(ch - b'0') * scale;
            scale /= 10;
        }
        rest = &after_dot[count..];
    }
    let offset_secs = match rest {
        [b'Z' | b'z'] => 0,
        [sign @ (b'+' | b'-'), h1, h2, b':', m1, m2] => {
            let hours = digits(&[*h1, *h2])?;
            let minutes = digits(&[*m1, *m2])?;
            if hours > 23 || minutes > 59 {
                return None;
            }
            let secs = hours * 3600 + minutes * 60;
            if *sign == b'+' { secs } else { -secs }
        }
        _ => return None,
    };

    // Howard Hinnant's civil-from-days inverse (`days_from_civil`), valid for all proleptic Gregorian dates.
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days.checked_mul(86_400)?.checked_add(hour * 3600 + minute * 60 + second)?.checked_sub(offset_secs)?;
    secs.checked_mul(1000)?.checked_add(millis)
}

// Leave transport headroom beyond the harness's 15-second list timeout.
const LIST_TIMEOUT: Duration = Duration::from_secs(22);

fn shape(path: &str, field: &str) -> WireError {
    WireError::new("GET", path, WireKind::Shape(format!("Invalid ACP list response: expected {field}")))
}

fn parse_backends(path: &str, v: &Value) -> Result<Vec<AcpBackend>, WireError> {
    let items = v["data"].as_array().ok_or_else(|| shape(path, "data array"))?;
    items
        .iter()
        .map(|item| {
            let id = non_empty(item, "id").ok_or_else(|| shape(path, "backend id"))?;
            let name = non_empty(item, "name").unwrap_or_else(|| id.clone());
            let provider_id = non_empty(item, "providerID").unwrap_or_else(|| id.clone());
            Ok(AcpBackend { id, name, provider_id })
        })
        .collect()
}

fn parse_session_list(path: &str, v: &Value) -> Result<AcpSessionList, WireError> {
    let data = &v["data"];
    let supports_list = data["supportsList"].as_bool().ok_or_else(|| shape(path, "data.supportsList boolean"))?;
    let token = |key: &str| match &data[key] {
        Value::Null => Ok(None),
        Value::String(raw) => Ok(Some(raw.clone())),
        _ => Err(shape(path, key)),
    };
    let next_cursor = token("nextCursor")?;
    let account_context = token("accountContext")?;
    let items = data["sessions"].as_array().ok_or_else(|| shape(path, "data.sessions array"))?;
    let sessions = items
        .iter()
        .map(|item| {
            let session_id = non_empty_raw(item, "sessionId").ok_or_else(|| shape(path, "sessionId"))?;
            let cwd = non_empty(item, "cwd").unwrap_or_default();
            let title = non_empty(item, "title");
            let updated_at = non_empty_raw(item, "updatedAt");
            let updated_ms = updated_at.as_deref().and_then(parse_rfc3339_ms);
            Ok(AcpExternalSession { session_id, cwd, title, updated_at, updated_ms })
        })
        .collect::<Result<_, WireError>>()?;
    Ok(AcpSessionList { supports_list, sessions, next_cursor, account_context })
}

fn parse_open_result(
    path: &str,
    v: &Value,
    backend: Option<&str>,
    external: Option<&str>,
    action: &str,
) -> Result<AcpOpenResult, WireError> {
    let matching_id = |key: &str, expected: Option<&str>| {
        non_empty_raw(v, key).filter(|id| expected.is_none_or(|expected| id == expected)).ok_or_else(|| {
            WireError::new("POST", path, WireKind::Shape(format!("ACP {action} response missing or mismatched {key}")))
        })
    };
    let backend_id = matching_id("backendID", backend)?;
    let external_session_id = matching_id("externalSessionId", external)?;
    let session = crate::model::parse_session(&v["session"]);
    if !session.id.starts_with("ses") {
        return Err(WireError::new("POST", path, WireKind::Shape(format!("ACP {action} response invalid session.id"))));
    }
    Ok(AcpOpenResult {
        created: v.get("created").and_then(Value::as_bool).unwrap_or(false),
        backend_id,
        external_session_id,
        session: Box::new(session),
    })
}

impl Server {
    /// `GET /api/experimental/acp/backends` for `dir`.
    pub async fn list_acp_backends(&self, dir: Option<&str>) -> Result<AcpEndpoint<Vec<AcpBackend>>, WireError> {
        let path = format!("/api/experimental/acp/backends{}", location_query(dir));
        match self.get_within(&path, LIST_TIMEOUT).await.and_then(|v| parse_backends(&path, &v)) {
            Ok(backends) => Ok(AcpEndpoint::Supported(backends)),
            Err(e) if is_acp_endpoint_unsupported(&e) => Ok(AcpEndpoint::Unsupported),
            Err(e) => Err(without_query(e)),
        }
    }

    /// `GET /api/experimental/acp/backends/:backend/sessions` for `dir` and optional `cursor`.
    pub async fn list_acp_sessions(&self, backend_id: &str, dir: &str, cursor: Option<&str>) -> Result<AcpSessionList, WireError> {
        let mut path =
            format!("/api/experimental/acp/backends/{}/sessions{}", encode_component(backend_id), location_query(Some(dir)),);
        if let Some(cur) = cursor {
            let sep = if path.contains('?') { '&' } else { '?' };
            path.push_str(&format!("{sep}cursor={}", encode_component(cur)));
        }
        self.get_within(&path, LIST_TIMEOUT).await.and_then(|v| parse_session_list(&path, &v)).map_err(without_query)
    }

    /// `POST /api/experimental/acp/backends/:backend/sessions/open` for `dir`.
    /// Preserves `session_id` verbatim so server-issued opaque IDs round-trip unchanged.
    pub async fn open_acp_session(
        &self,
        backend_id: &str,
        dir: &str,
        session_id: &str,
        title: Option<&str>,
        account_context: Option<&str>,
    ) -> Result<AcpOpenResult, WireError> {
        let path =
            format!("/api/experimental/acp/backends/{}/sessions/open{}", encode_component(backend_id), location_query(Some(dir)),);
        let mut obj = serde_json::Map::new();
        obj.insert("sessionId".to_owned(), Value::String(session_id.to_owned()));
        if let Some(t) = title.map(str::trim).filter(|t| !t.is_empty()) {
            obj.insert("title".to_owned(), Value::String(t.to_owned()));
        }
        if let Some(ctx) = account_context {
            obj.insert("accountContext".to_owned(), Value::String(ctx.to_owned()));
        }
        self.write_within("POST", &path, Some(Value::Object(obj)), Duration::from_secs(30))
            .await
            .and_then(|v| parse_open_result(&path, &v, Some(backend_id), Some(session_id), "open"))
            .map_err(without_query)
    }
}

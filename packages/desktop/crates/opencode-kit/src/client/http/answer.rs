//! Decode response bodies and preserve HTTP status and structured error details.

use std::time::Duration;

use rune_core::time::Instant;
use serde_json::Value;

use crate::wire_error::{WireError, WireKind, explanation, is_json, parse_retry_after};

/// A response as it came, its body read.
#[derive(Clone)]
pub(crate) struct Answer {
    pub status: u16,
    pub content_type: String,
    pub location: Option<String>,
    pub body: Vec<u8>,
    /// When its headers were in.
    pub first_byte: Instant,
}

impl Answer {
    /// Parses the RFC 9110 `Retry-After` response header (delta-seconds or HTTP-date), if present.
    pub(crate) fn parse_retry_after(headers: &ureq::http::HeaderMap) -> Option<Duration> {
        headers.get("retry-after").and_then(|v| v.to_str().ok()).and_then(parse_retry_after)
    }

    /// A redirect or an error status as the error it is; `None` for a 2xx.
    pub(super) fn refusal(&self, method: &'static str, path: &str) -> Option<WireError> {
        let kind = match self.status {
            200..=299 => return None,
            300..=399 => WireKind::Redirected { status: self.status, location: self.location.clone() },
            400.. => {
                let explanation = explanation(&self.content_type, &self.body);
                let kind = WireKind::Status { status: self.status, tag: explanation.tag, message: explanation.message };
                let mut err = WireError::new(method, path, kind);
                err.set_session_not_found(self.status == 404 && explanation.session_not_found);
                err.field = explanation.field;
                return Some(err);
            }
            _ => WireKind::NotOpenCode { status: self.status, what: "an informational answer".into() },
        };
        Some(WireError::new(method, path, kind))
    }

    /// Decodes a 2xx JSON body directly with `decode` (or `T::default()` on empty `204` / empty JSON).
    pub(crate) fn decode_json<T: Default>(
        self,
        method: &'static str,
        path: &str,
        decode: impl FnOnce(&[u8]) -> Result<T, serde_json::Error>,
    ) -> Result<(T, usize, Instant), WireError> {
        self.decode_json_with(method, path, |body| decode(body).map_err(|e| e.to_string()))
    }

    /// Decodes a 2xx JSON body directly with `decode` returning a parse-failure detail string (or
    /// `T::default()` on empty `204` / empty JSON), preserving `is_json` validation and exact HTTP
    /// status reporting.
    pub(crate) fn decode_json_with<T: Default>(
        self,
        method: &'static str,
        path: &str,
        decode: impl FnOnce(&[u8]) -> Result<T, String>,
    ) -> Result<(T, usize, Instant), WireError> {
        if let Some(e) = self.refusal(method, path) {
            return Err(e);
        }
        let parsing = Instant::now();
        let json = is_json(&self.content_type);
        if self.body.is_empty() && (self.status == 204 || json) {
            return Ok((T::default(), 0, parsing));
        }
        if !json {
            return Err(WireError::new(
                method,
                path,
                WireKind::NotOpenCode { status: self.status, what: kind_of(&self.content_type, self.body.is_empty()) },
            ));
        }
        let value = decode(&self.body).map_err(|e| {
            WireError::new(
                method,
                path,
                WireKind::NotOpenCode { status: self.status, what: format!("JSON that doesn't parse ({e})") },
            )
        })?;
        Ok((value, self.body.len(), parsing))
    }

    /// OpenCode's JSON: a 2xx with a JSON body, or `Value::Null` for its empty answers (`204`).
    pub fn json(self, method: &'static str, path: &str) -> Result<(Value, usize, Instant), WireError> {
        self.decode_json(method, path, crate::json::from_slice)
    }

    /// A file's bytes as OpenCode serves them (`/api/fs/read`, `/api/experimental/media`). OpenCode
    /// never serves raw bytes as a web page (it sends HTML as `text/plain`), so `text/html` or no
    /// type at all is someone else's page.
    pub fn bytes(self, method: &'static str, path: &str) -> Result<Vec<u8>, WireError> {
        if let Some(e) = self.refusal(method, path) {
            return Err(e);
        }
        let t = self.content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if t.is_empty() || t == "text/html" {
            return Err(WireError::new(
                method,
                path,
                WireKind::NotOpenCode { status: self.status, what: kind_of(&self.content_type, self.body.is_empty()) },
            ));
        }
        Ok(self.body)
    }
}

/// What an answer that isn't OpenCode's was, in words.
pub(crate) fn kind_of(content_type: &str, empty: bool) -> String {
    match content_type.split(';').next().map(str::trim).unwrap_or("") {
        "" if empty => "an empty answer".to_owned(),
        "" => "an answer with no content type".to_owned(),
        t if t.eq_ignore_ascii_case("text/html") => "a web page (text/html)".to_owned(),
        t => format!("an answer of type {t}"),
    }
}

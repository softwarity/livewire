//! Reading a client's query: the trust boundary.
//!
//! What arrives in [`Source::read_query`](crate::Source::read_query) is JSON
//! off a socket, written by whoever holds it. These clamp it, whitelist it and
//! default it, so a read can act on it without checking again.

use serde_json::Value;

/// The widest window a client may ask for.
///
/// Wider than a screen, narrower than a scan. The real ceiling is the wire, and
/// it is not this: some proxies silently drop frames over ~64 kB, so what fits
/// depends on the size of a row and is the source's business.
pub const MAX_LIMIT: u64 = 200;

/// A trimmed, non-empty string, or `None`.
pub fn text(raw: &Value, field: &str) -> Option<String> {
    let trimmed = raw.get(field)?.as_str()?.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// A whole number, at least zero, or the fallback. A fraction is truncated.
pub fn whole(raw: &Value, field: &str, fallback: u64) -> u64 {
    match raw.get(field).and_then(Value::as_f64) {
        Some(value) if value >= 0.0 && value.is_finite() => value as u64,
        _ => fallback,
    }
}

/// A window size kept inside what this server will send: between 1 and
/// [`MAX_LIMIT`], the fallback when absent.
pub fn limit(raw: &Value, field: &str, fallback: u64) -> u64 {
    whole(raw, field, fallback).clamp(1, MAX_LIMIT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn query_helpers() {
        let raw = json!({"search": "  HVN ", "blank": "   ", "number": 42, "offset": 3.7, "negative": -1});

        assert_eq!(text(&raw, "search").as_deref(), Some("HVN"));
        assert_eq!(text(&raw, "blank"), None);
        assert_eq!(text(&raw, "number"), None);
        assert_eq!(whole(&raw, "offset", 0), 3);
        assert_eq!(whole(&raw, "negative", 5), 5);
        assert_eq!(whole(&raw, "missing", 7), 7);
        assert_eq!(limit(&json!({"limit": 9999}), "limit", 50), MAX_LIMIT);
        assert_eq!(limit(&json!({"limit": 0}), "limit", 50), 1);
        assert_eq!(limit(&json!({}), "limit", 25), 25);
        // No query at all: what a subscribe without one carries.
        assert_eq!(whole(&Value::Null, "offset", 4), 4);
        assert_eq!(text(&Value::Null, "search"), None);
    }
}

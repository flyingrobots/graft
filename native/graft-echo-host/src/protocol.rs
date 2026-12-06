//! Strict decoding of a client request, mirroring `$defs/request` of
//! `schemas/graft-echo-host.v1.schema.json`.

use serde_json::{Map, Number, Value};

pub const PROTOCOL: &str = "graft-echo-host/1";
pub const KINDS: [&str; 3] = ["hello", "status", "submit"];
const MAX_SAFE: i128 = 9_007_199_254_740_991;

fn integer(n: &Number) -> Option<i128> {
    if let Some(i) = n.as_i64() {
        return Some(i128::from(i));
    }
    if let Some(u) = n.as_u64() {
        return Some(i128::from(u));
    }
    let f = n.as_f64()?;
    (f.is_finite() && f.fract() == 0.0).then_some(f as i128)
}

/// A request id is a safe integer of at least 1.
pub fn request_id(value: Option<&Value>) -> Option<u64> {
    match value {
        Some(Value::Number(n)) => integer(n)
            .filter(|i| (1..=MAX_SAFE).contains(i))
            .map(|i| i as u64),
        _ => None,
    }
}

/// True when an integer beyond 2^53 - 1 appears as a number anywhere.
pub fn has_unsafe_integer(value: &Value) -> bool {
    match value {
        Value::Number(n) => integer(n).is_some_and(|i| i.abs() > MAX_SAFE),
        Value::Array(items) => items.iter().any(has_unsafe_integer),
        Value::Object(map) => map.values().any(has_unsafe_integer),
        _ => false,
    }
}

/// Recovers a request id from the head of a line that cannot be decoded.
pub fn recover_request_id(head: &[u8]) -> u64 {
    let needle = b"\"requestId\"";
    let mut from = 0;
    while let Some(found) = head[from..].windows(needle.len()).position(|w| w == needle) {
        let mut at = from + found + needle.len();
        from += found + 1;
        let skip = |at: &mut usize| {
            while head.get(*at).is_some_and(|b| b.is_ascii_whitespace()) {
                *at += 1;
            }
        };
        skip(&mut at);
        if head.get(at) != Some(&b':') {
            continue;
        }
        at += 1;
        skip(&mut at);
        let digits = head[at..].iter().take_while(|b| b.is_ascii_digit()).count();
        let next = head.get(at + digits);
        if digits == 0 || digits > 16 || matches!(next, Some(b'.' | b'e' | b'E')) {
            continue;
        }
        let text = std::str::from_utf8(&head[at..at + digits]).unwrap_or("0");
        if let Ok(id) = text.parse::<u64>() {
            if (1..=MAX_SAFE as u64).contains(&id) {
                return id;
            }
        }
    }
    0
}

fn is_name(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::String(s)) if (1..=256).contains(&s.encode_utf16().count()))
}

fn is_digest(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::String(s)) if s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

fn only_keys(map: &Map<String, Value>, allowed: &[&str]) -> bool {
    map.keys().all(|k| allowed.contains(&k.as_str()))
}

fn valid_hello(request: &Map<String, Value>) -> bool {
    let Some(Value::Object(body)) = request.get("body") else {
        return false;
    };
    !request.contains_key("occurrence")
        && only_keys(body, &["client"])
        && is_name(body.get("client"))
}

fn valid_status(request: &Map<String, Value>) -> bool {
    let (Some(Value::Object(occurrence)), Some(Value::Object(body))) =
        (request.get("occurrence"), request.get("body"))
    else {
        return false;
    };
    body.is_empty() && only_keys(occurrence, &["id"]) && is_name(occurrence.get("id"))
}

fn valid_submit(request: &Map<String, Value>) -> bool {
    let (Some(Value::Object(occurrence)), Some(Value::Object(body))) =
        (request.get("occurrence"), request.get("body"))
    else {
        return false;
    };
    let binding = only_keys(
        occurrence,
        &[
            "id",
            "repository",
            "context",
            "operation",
            "basis",
            "inputDigest",
        ],
    ) && ["id", "repository", "context", "operation"]
        .iter()
        .all(|k| is_name(occurrence.get(*k)))
        && is_digest(occurrence.get("inputDigest"))
        && occurrence.get("basis").is_none_or(|b| is_digest(Some(b)));
    binding && only_keys(body, &["input"]) && matches!(body.get("input"), Some(Value::Object(_)))
}

pub fn valid_request(request: &Map<String, Value>) -> bool {
    if !only_keys(
        request,
        &["protocol", "requestId", "kind", "occurrence", "body"],
    ) {
        return false;
    }
    if request.get("protocol") != Some(&Value::String(PROTOCOL.to_string()))
        || request_id(request.get("requestId")).is_none()
    {
        return false;
    }
    match request.get("kind").and_then(Value::as_str) {
        Some("hello") => valid_hello(request),
        Some("status") => valid_status(request),
        Some("submit") => valid_submit(request),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovers_the_id_only_when_it_is_a_plain_safe_integer() {
        assert_eq!(recover_request_id(br#"{"requestId":7,"x":1"#), 7);
        assert_eq!(recover_request_id(br#"{"requestId" : 42}"#), 42);
        assert_eq!(recover_request_id(br#"{"requestId":"7"}"#), 0);
        assert_eq!(recover_request_id(br#"{"requestId":7.5}"#), 0);
        assert_eq!(recover_request_id(br#"{"requestId":9007199254740993}"#), 0);
        assert_eq!(recover_request_id(br#"{"requestId":0}"#), 0);
        assert_eq!(recover_request_id(br#"{"requestId":"x","requestId":3}"#), 3);
        assert_eq!(recover_request_id(b"requestId"), 0);
    }

    #[test]
    fn integers_beyond_two_to_the_53_are_unsafe() {
        let unsafe_value: Value = serde_json::from_str(r#"{"n":[9007199254740993]}"#).unwrap();
        let safe_value: Value = serde_json::from_str(r#"{"n":[9007199254740991,1.5]}"#).unwrap();
        assert!(has_unsafe_integer(&unsafe_value));
        assert!(!has_unsafe_integer(&safe_value));
    }
}

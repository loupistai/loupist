fn is_tracking_param(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.strip_prefix("utm_").is_some_and(|rest| {
        !rest.is_empty()
            && rest
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    }) || matches!(
        lower.as_str(),
        "fbclid" | "gclid" | "msclkid" | "mc_cid" | "mc_eid" | "igshid"
    )
}

fn form_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = |b: u8| match b {
                    b'0'..=b'9' => Some(b - b'0'),
                    b'a'..=b'f' => Some(b - b'a' + 10),
                    b'A'..=b'F' => Some(b - b'A' + 10),
                    _ => None,
                };
                if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn form_encode(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        match b {
            b' ' => out.push('+'),
            b'*' | b'-' | b'.' | b'_' | b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' => {
                out.push(b as char);
            }
            _ => {
                out.push('%');
                out.push(HEX[(b >> 4) as usize] as char);
                out.push(HEX[(b & 0x0f) as usize] as char);
            }
        }
    }
    out
}

pub(super) fn canonical_source_url(raw: &str) -> String {
    let trimmed = raw.trim();
    let no_hash = trimmed.split('#').next().unwrap_or(trimmed);
    let Some((scheme, rest)) = no_hash.split_once("://") else {
        return trimmed.to_owned();
    };
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return trimmed.to_owned();
    }
    let (before_q, query) = match rest.split_once('?') {
        Some((b, q)) => (b, Some(q)),
        None => (rest, None),
    };
    let (authority, raw_path) = match before_q.split_once('/') {
        Some((a, p)) => (a, format!("/{p}")),
        None => (before_q, "/".to_owned()),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => (h, Some(p)),
        _ => (authority, None),
    };
    let mut host = host.to_ascii_lowercase();
    if let Some(stripped) = host.strip_prefix("www.") {
        host = stripped.to_owned();
    }
    if let Some(stripped) = host.strip_suffix('.') {
        host = stripped.to_owned();
    }
    let port = match (scheme.as_str(), port) {
        ("http", Some("80")) | ("https", Some("443")) => None,
        (_, other) => other,
    };
    let path = if raw_path.len() > 1 {
        let stripped = raw_path.trim_end_matches('/');
        if stripped.is_empty() {
            "/"
        } else {
            stripped
        }
    } else {
        "/"
    };
    let mut params: Vec<(String, String)> = query
        .into_iter()
        .flat_map(|q| q.split('&'))
        .filter(|pair| !pair.is_empty())
        .filter_map(|pair| {
            let (raw_k, raw_v) = pair.split_once('=').unwrap_or((pair, ""));
            let k = form_decode(raw_k);
            (!is_tracking_param(&k)).then(|| (k, form_decode(raw_v)))
        })
        .collect();
    params.sort_by(|a, b| {
        a.0.encode_utf16()
            .cmp(b.0.encode_utf16())
            .then_with(|| a.1.encode_utf16().cmp(b.1.encode_utf16()))
    });
    let mut out = format!("{scheme}://{host}");
    if let Some(p) = port {
        out.push(':');
        out.push_str(p);
    }
    out.push_str(path);
    if !params.is_empty() {
        out.push('?');
        for (i, (k, v)) in params.iter().enumerate() {
            if i > 0 {
                out.push('&');
            }
            out.push_str(&form_encode(k));
            out.push('=');
            out.push_str(&form_encode(v));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_source_url_matches_decoded_query_parity() {
        assert_eq!(
            canonical_source_url("https://example.org/doc?q=a+b"),
            "https://example.org/doc?q=a+b"
        );
        assert_eq!(
            canonical_source_url("https://example.org/doc?q=a%20b"),
            "https://example.org/doc?q=a+b"
        );
        assert_eq!(
            canonical_source_url("https://example.org/doc?q=a%2Bb&b=1&a=2"),
            "https://example.org/doc?a=2&b=1&q=a%2Bb"
        );
        assert_eq!(
            canonical_source_url("https://example.org/doc?utm_source=x&%75tm_medium=y&q=%EC%82%BC%EC%84%B1+%EC%A0%84%EC%9E%90"),
            "https://example.org/doc?q=%EC%82%BC%EC%84%B1+%EC%A0%84%EC%9E%90"
        );
        assert_eq!(
            canonical_source_url("https://example.org/doc?fbclid=1&gclid=2&utm_=keep&flag"),
            "https://example.org/doc?flag=&utm_=keep"
        );
        assert_eq!(
            canonical_source_url("https://www.Example.ORG:443/path///?q=%7Etest*_-.#frag"),
            "https://example.org/path?q=%7Etest*_-."
        );
        assert_eq!(
            canonical_source_url("https://example.org/doc?%F0%9F%94%A5=1&%EF%BC%A1=2"),
            "https://example.org/doc?%F0%9F%94%A5=1&%EF%BC%A1=2"
        );
    }
}

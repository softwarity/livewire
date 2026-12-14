//! The request that opened a socket: who is asking (SPEC §1, §5.5).

use http::request::Parts;
use http::{Extensions, HeaderMap, Method, Request, Uri};

/// The upgrade request of a socket, kept for as long as the socket is open.
///
/// Every subscription of that socket is read with it (SPEC §5.5): who is
/// asking is taken from here — a header, a cookie, an extension an
/// authentication layer put on the request — never from the query, which the
/// client writes and could fill with someone else.
///
/// Built from the parsed request a server already has: `Opening::from(parts)`
/// with the `http::request::Parts` that hyper, axum or any `http`-based stack
/// hands out. Extensions travel with it, so a principal resolved by an earlier
/// layer reaches the sources as it is.
#[derive(Debug)]
pub struct Opening {
    parts: Parts,
}

impl Opening {
    /// The request line and headers of the upgrade.
    pub fn parts(&self) -> &Parts {
        &self.parts
    }

    pub fn method(&self) -> &Method {
        &self.parts.method
    }

    pub fn uri(&self) -> &Uri {
        &self.parts.uri
    }

    pub fn headers(&self) -> &HeaderMap {
        &self.parts.headers
    }

    /// What earlier layers attached to the request: an authenticated
    /// principal, a tenant.
    pub fn extensions(&self) -> &Extensions {
        &self.parts.extensions
    }

    /// The value of a header, if it is there and is text. The first one when
    /// it is repeated.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.parts.headers.get(name)?.to_str().ok()
    }

    /// The value of a cookie of the request, if it sent one by that name.
    ///
    /// Every `Cookie` header is read, as RFC 6265 pairs (`a=1; b=2`); a value
    /// in double quotes is answered without them.
    pub fn cookie(&self, name: &str) -> Option<&str> {
        self.parts
            .headers
            .get_all(http::header::COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|line| line.split(';'))
            .filter_map(|pair| pair.trim().split_once('='))
            .find(|(key, _)| *key == name)
            .map(|(_, value)| {
                value
                    .strip_prefix('"')
                    .and_then(|inner| inner.strip_suffix('"'))
                    .unwrap_or(value)
            })
    }

    /// A parameter of the upgrade URL's query string, percent-decoded. The
    /// first one when it is repeated.
    pub fn query_param(&self, name: &str) -> Option<String> {
        self.parts
            .uri
            .query()?
            .split('&')
            .map(|pair| pair.split_once('=').unwrap_or((pair, "")))
            .find(|(key, _)| decode(key) == name)
            .map(|(_, value)| decode(value))
    }
}

impl From<Parts> for Opening {
    fn from(parts: Parts) -> Self {
        Opening { parts }
    }
}

impl<B> From<Request<B>> for Opening {
    fn from(request: Request<B>) -> Self {
        Opening {
            parts: request.into_parts().0,
        }
    }
}

/// An upgrade with nothing on it: `GET /`, no header. For a socket that is not
/// opened by HTTP at all, and for tests.
impl Default for Opening {
    fn default() -> Self {
        Request::new(()).into()
    }
}

/// `%XX` and `+` as an `application/x-www-form-urlencoded` query writes them.
/// A malformed escape is kept as it is; bytes that are not UTF-8 are replaced.
fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'+' => decoded.push(b' '),
            b'%' if at + 2 < bytes.len() => {
                match std::str::from_utf8(&bytes[at + 1..at + 3])
                    .ok()
                    .and_then(|hex| u8::from_str_radix(hex, 16).ok())
                {
                    Some(byte) => {
                        decoded.push(byte);
                        at += 2;
                    }
                    None => decoded.push(b'%'),
                }
            }
            byte => decoded.push(byte),
        }
        at += 1;
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opening(uri: &str, headers: &[(&str, &str)]) -> Opening {
        let mut request = Request::get(uri);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        request.body(()).unwrap().into()
    }

    #[test]
    fn reads_a_header() {
        let opening = opening("/ws", &[("x-tenant", "acme")]);
        assert_eq!(opening.header("x-tenant"), Some("acme"));
        assert_eq!(opening.header("x-other"), None);
    }

    #[test]
    fn reads_a_cookie_among_several_and_across_headers() {
        let opening = opening(
            "/ws",
            &[
                ("cookie", "theme=dark; session=abc"),
                ("cookie", "lang=\"fr\""),
            ],
        );
        assert_eq!(opening.cookie("session"), Some("abc"));
        assert_eq!(opening.cookie("theme"), Some("dark"));
        assert_eq!(opening.cookie("lang"), Some("fr"));
        assert_eq!(opening.cookie("missing"), None);
    }

    #[test]
    fn reads_a_query_parameter_decoded() {
        let opening = opening("/ws?caller=b%C3%A9a+t&flag&caller=second", &[]);
        assert_eq!(opening.query_param("caller").as_deref(), Some("béa t"));
        assert_eq!(opening.query_param("flag").as_deref(), Some(""));
        assert_eq!(opening.query_param("missing"), None);
    }

    #[test]
    fn keeps_a_malformed_escape() {
        assert_eq!(decode("100%"), "100%");
        assert_eq!(decode("%zz"), "%zz");
        assert_eq!(decode("a%2"), "a%2");
    }

    #[test]
    fn carries_the_extensions_of_the_request() {
        #[derive(Clone, Debug, PartialEq)]
        struct Principal(&'static str);

        let mut request = Request::get("/ws").body(()).unwrap();
        request.extensions_mut().insert(Principal("alice"));
        let opening = Opening::from(request);

        assert_eq!(
            opening.extensions().get::<Principal>(),
            Some(&Principal("alice"))
        );
    }
}

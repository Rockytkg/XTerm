use super::Preview;
use bytes::Bytes;
use futures_util::stream;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Empty, StreamBody};
use hyper::{
    body::{Frame, Incoming},
    header::*,
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::{convert::Infallible, io, ops::Range, sync::Arc, time::Duration};
use tokio::{net::TcpListener, task::JoinSet};

type Body = UnsyncBoxBody<Bytes, io::Error>;

struct Endpoint {
    host: String,
    path: String,
    mime: String,
}
pub(super) struct Server(TcpListener, Arc<Endpoint>);

pub(super) async fn bind(id: &str, mime: &str) -> io::Result<Server> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let host = listener.local_addr()?.to_string();
    let mime = match mime.split_once('/') {
        Some(("audio" | "video", sub))
            if sub
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-+.".contains(&b)) =>
        {
            mime
        }
        _ => "application/pdf",
    };
    Ok(Server(
        listener,
        Arc::new(Endpoint {
            host,
            path: format!("/{id}"),
            mime: mime.into(),
        }),
    ))
}

impl Server {
    pub(super) fn start(self, p: Arc<Preview>) -> String {
        let Self(listener, endpoint) = self;
        let url = format!("http://{}{}", endpoint.host, endpoint.path);
        tokio::spawn(async move {
            // JoinSet 随预览销毁，同时终止所有 keep-alive 连接和进行中的读取。
            let mut clients = JoinSet::new();
            loop {
                tokio::select! {
                    biased;
                    _ = p.cancel.cancelled() => break,
                    Some(_) = clients.join_next(), if !clients.is_empty() => {},
                    result = listener.accept() => {
                        let Ok((socket, _)) = result else { break };
                        if clients.len() >= 12 { continue }
                        let endpoint = endpoint.clone();
                        let p = p.clone();
                        clients.spawn(async move {
                            let service = service_fn(move |req| serve(req, endpoint.clone(), p.clone()));
                            let _ = http1::Builder::new()
                                .timer(TokioTimer::new())
                                .header_read_timeout(Duration::from_secs(10))
                                .serve_connection(TokioIo::new(socket), service)
                                .await;
                        });
                    }
                }
            }
        });
        url
    }
}

// HTTP 末端为闭区间，内部统一使用半开区间。
fn range(value: &str, size: u64) -> Option<Range<u64>> {
    let (first, last) = value.strip_prefix("bytes=")?.split_once('-')?;
    let parse = |s: &str| {
        s.bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| s.parse::<u64>().ok())
            .flatten()
    };
    let span = if first.is_empty() {
        size.saturating_sub(parse(last)?)..size
    } else {
        parse(first)?..if last.is_empty() {
            size
        } else {
            parse(last)?.saturating_add(1).min(size)
        }
    };
    (!span.is_empty()).then_some(span)
}

fn empty() -> Body {
    Empty::new().map_err(|e| match e {}).boxed_unsync()
}

async fn serve(
    req: Request<Incoming>,
    endpoint: Arc<Endpoint>,
    p: Arc<Preview>,
) -> Result<Response<Body>, Infallible> {
    let headers = req.headers();
    let origin = headers.get(ORIGIN);
    let allowed = origin.is_none_or(|o| {
        o == "tauri://localhost"
            || o == "http://tauri.localhost"
            || o == "https://tauri.localhost"
            || (cfg!(debug_assertions) && o == "http://127.0.0.1:1420")
    });
    let mut response = Response::builder();
    if !allowed
        || headers.get(HOST) != Some(&HeaderValue::from_str(&endpoint.host).unwrap())
        || req.uri().path() != endpoint.path
        || !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS)
    {
        return Ok(response
            .status(StatusCode::NOT_FOUND)
            .body(empty())
            .unwrap());
    }
    if let Some(origin) = origin {
        response = response
            .header(ACCESS_CONTROL_ALLOW_ORIGIN, origin)
            .header(
                ACCESS_CONTROL_EXPOSE_HEADERS,
                "Accept-Ranges, Content-Range, Content-Length, Content-Encoding",
            )
            .header(ACCESS_CONTROL_ALLOW_HEADERS, "Range")
            .header(ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD");
    }
    if req.method() == Method::OPTIONS {
        return Ok(response
            .status(StatusCode::NO_CONTENT)
            .body(empty())
            .unwrap());
    }
    let size = p.size;
    let span = if let Some(value) = headers.get(RANGE) {
        let Some(span) = value.to_str().ok().and_then(|s| range(s, size)) else {
            return Ok(response
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(CONTENT_RANGE, format!("bytes */{size}"))
                .body(empty())
                .unwrap());
        };
        response = response.status(StatusCode::PARTIAL_CONTENT).header(
            CONTENT_RANGE,
            format!("bytes {}-{}/{size}", span.start, span.end - 1),
        );
        span
    } else {
        0..size
    };
    response = response
        .header(CONTENT_LENGTH, span.end - span.start)
        .header(ACCEPT_RANGES, "bytes")
        .header(CONTENT_TYPE, &endpoint.mime)
        .header(CACHE_CONTROL, "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header(CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox");
    let body = if req.method() == Method::HEAD {
        empty()
    } else {
        let frames = stream::try_unfold((p, span), |(p, mut span)| async move {
            if span.is_empty() {
                return Ok::<_, io::Error>(None);
            }
            let bytes = p.chunk(span.start, span.end).await?;
            span.start += bytes.len() as u64;
            Ok(Some((Frame::data(bytes), (p, span))))
        });
        StreamBody::new(frames).boxed_unsync()
    };
    Ok(response.body(body).unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn single_ranges() {
        assert_eq!(range("bytes=0-0", 10), Some(0..1));
        assert_eq!(range("bytes=-3", 10), Some(7..10));
        assert_eq!(range("bytes=2-", 10), Some(2..10));
        assert_eq!(range("bytes=2-55", 10), Some(2..10));
        for invalid in [
            "bytes=2-1",
            "bytes=10-",
            "bytes=-0",
            "bytes=1-2,3-5",
            "bytes=-",
            "other=1-2",
        ] {
            assert_eq!(range(invalid, 10), None);
        }
        assert_eq!(range("bytes=0-", 0), None);
    }
}

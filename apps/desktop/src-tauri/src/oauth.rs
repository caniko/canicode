use anyhow::{Context, Result, ensure};
use http_body_util::Full;
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::{
    collections::HashMap,
    convert::Infallible,
    io::{self, ErrorKind},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
    net::TcpListener,
    sync::oneshot,
    time::{Instant, sleep_until, timeout_at},
};
use tokio_util::sync::CancellationToken;
use url::Url;

const TTL: Duration = Duration::from_secs(600);
const MAX_STATE: usize = 512;
const MAX_URL: usize = 16_384;

#[derive(Clone, Default)]
pub(crate) struct Flows(Arc<Mutex<HashMap<String, CancellationToken>>>);

pub(crate) struct Flow {
    listener: TcpListener,
    pub(crate) redirect: Url,
    id: String,
    state: Option<String>,
    deadline: Instant,
    cancel: CancellationToken,
    flows: Flows,
}

impl Flows {
    pub(crate) async fn start(
        &self,
        id: String,
        state: Option<String>,
        ip: IpAddr,
        port: u16,
        path: &str,
    ) -> Result<Flow> {
        ensure!(ip.is_loopback(), "OAuth callback must bind to loopback");
        if let Some(state) = state.as_deref() {
            state_bytes(state).context("Invalid OAuth state")?;
        }
        let listener = TcpListener::bind(SocketAddr::new(ip, port))
            .await
            .context("Could not bind the OAuth callback on loopback")?;
        let redirect = Url::parse(&format!("http://{}{path}", listener.local_addr()?))?;
        ensure!(
            redirect.path() == path && redirect.query().is_none() && redirect.fragment().is_none(),
            "Invalid OAuth callback path"
        );
        let cancel = CancellationToken::new();
        {
            let mut active = self
                .0
                .lock()
                .map_err(|_| anyhow::anyhow!("OAuth state unavailable"))?;
            ensure!(
                !active.contains_key(&id) && active.len() < 16,
                "Sign-in already open or too many active sign-ins"
            );
            active.insert(id.clone(), cancel.clone());
        }
        Ok(Flow {
            listener,
            redirect,
            id,
            state,
            deadline: Instant::now() + TTL,
            cancel,
            flows: self.clone(),
        })
    }

    pub(crate) fn cancel(&self, id: &str) {
        if let Ok(active) = self.0.lock()
            && let Some(cancel) = active.get(id)
        {
            cancel.cancel();
        }
    }
}

impl Drop for Flow {
    fn drop(&mut self) {
        // A fork can briefly hold a copy of the socket before exec closes its descriptors.
        #[cfg(target_os = "linux")]
        let _ = rustix::net::shutdown(&self.listener, rustix::net::Shutdown::Both);
        if let Ok(mut active) = self.flows.0.lock() {
            active.remove(&self.id);
        }
    }
}

impl Flow {
    pub(crate) async fn receive(self) -> Result<Url> {
        tokio::select! {
            biased;
            () = self.cancel.cancelled() => Err(io::Error::new(ErrorKind::Interrupted, "Sign-in cancelled").into()),
            result = self.listen() => result,
            () = sleep_until(self.deadline) => Err(io::Error::new(ErrorKind::TimedOut, "Sign-in expired").into()),
        }
    }

    async fn listen(&self) -> Result<Url> {
        loop {
            let (stream, _) = self.listener.accept().await?;
            let (send, mut received) = oneshot::channel();
            let send = Mutex::new(Some(send));
            let service = service_fn(|request: Request<Incoming>| {
                let (status, body) = if Instant::now() >= self.deadline {
                    (StatusCode::GONE, "This sign-in has expired.")
                } else if let Some(callback) =
                    callback_url(&self.redirect, self.state.as_deref(), &request)
                {
                    if let Ok(mut send) = send.lock()
                        && let Some(send) = send.take()
                    {
                        let _ = send.send(callback);
                    }
                    (
                        StatusCode::OK,
                        "Sign-in response received. Return to Canicode and close this tab.",
                    )
                } else {
                    (
                        StatusCode::BAD_REQUEST,
                        "This response does not belong to the active sign-in.",
                    )
                };
                let mut response = Response::new(Full::new(Bytes::from_static(body.as_bytes())));
                *response.status_mut() = status;
                for (name, value) in [
                    ("cache-control", "no-store"),
                    ("referrer-policy", "no-referrer"),
                    (
                        "content-security-policy",
                        "default-src 'none'; frame-ancestors 'none'",
                    ),
                    ("content-type", "text/plain; charset=utf-8"),
                    ("x-content-type-options", "nosniff"),
                ] {
                    response
                        .headers_mut()
                        .insert(name, hyper::header::HeaderValue::from_static(value));
                }
                std::future::ready(Ok::<_, Infallible>(response))
            });
            let connection = http1::Builder::new()
                .keep_alive(false)
                .max_buf_size(MAX_URL + 4096)
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(3))
                .serve_connection(TokioIo::new(stream), service);
            let _ = timeout_at(
                self.deadline.min(Instant::now() + Duration::from_secs(4)),
                connection,
            )
            .await;
            if let Ok(url) = received.try_recv() {
                return Ok(url);
            }
        }
    }
}

fn state_bytes(state: &str) -> Option<([u8; MAX_STATE], [u8; 2])> {
    if !(8..=MAX_STATE).contains(&state.len()) || !state.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }
    let mut padded = [0; MAX_STATE];
    padded[..state.len()].copy_from_slice(state.as_bytes());
    Some((padded, (state.len() as u16).to_ne_bytes()))
}

fn exact_state(expected: &str, actual: &str) -> bool {
    let Some((expected_bytes, expected_len)) = state_bytes(expected) else {
        return false;
    };
    let Some((actual_bytes, actual_len)) = state_bytes(actual) else {
        return false;
    };
    bool::from(expected_bytes.ct_eq(&actual_bytes) & expected_len.ct_eq(&actual_len))
}

fn single<'a>(url: &'a Url, name: &str) -> Option<std::borrow::Cow<'a, str>> {
    let mut values = url
        .query_pairs()
        .filter_map(|(key, value)| (key == name).then_some(value));
    values
        .next()
        .filter(|value| !value.is_empty() && values.next().is_none())
}

fn is_loopback_host(request: &Request<Incoming>, redirect: &Url) -> bool {
    let Some((host, request_port)) = request
        .headers()
        .get(hyper::header::HOST)
        .and_then(|host| host.to_str().ok())
        .and_then(|host| host.rsplit_once(':'))
    else {
        return false;
    };
    let matches = match redirect.host_str() {
        Some("127.0.0.1") => host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost"),
        Some("[::1]") => host == "[::1]",
        _ => false,
    };
    matches && request_port.parse::<u16>().ok() == redirect.port()
}

fn callback_url(redirect: &Url, expected: Option<&str>, request: &Request<Incoming>) -> Option<Url> {
    let uri = request.uri();
    if request.method() != Method::GET
        || uri.scheme().is_some()
        || uri.authority().is_some()
        || uri.path() != redirect.path()
        || !is_loopback_host(request, redirect)
        || uri.query()?.len() > MAX_URL
    {
        return None;
    }
    let mut url = redirect.clone();
    url.set_query(uri.query());
    let present = |name| url.query_pairs().any(|(key, _)| key == name);
    match expected {
        Some(state) if exact_state(state, &single(&url, "state")?) => {}
        None if !present("state") => {}
        _ => return None,
    }
    if (single(&url, "code").is_some() && !present("error"))
        || (single(&url, "error").is_some() && !present("code"))
    {
        Some(url)
    } else {
        None
    }
}

pub(crate) struct LoopbackRequest {
    pub(crate) redirect: Url,
    pub(crate) state: Option<String>,
}

impl LoopbackRequest {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        if raw.len() > MAX_URL {
            return None;
        }
        let authorize = Url::parse(raw).ok()?;
        if !matches!(authorize.scheme(), "http" | "https")
            || authorize.host_str().is_none()
            || !authorize.username().is_empty()
            || authorize.password().is_some()
        {
            return None;
        }
        let redirect = Url::parse(
            &single(&authorize, "redirect_uri").or_else(|| single(&authorize, "callback_url"))?,
        )
        .ok()?;
        if redirect.scheme() != "http"
            || !matches!(redirect.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
            || !redirect.port().is_some_and(|port| port >= 1024)
            || !redirect.username().is_empty()
            || redirect.password().is_some()
            || redirect.fragment().is_some()
            || redirect.query().is_some()
        {
            return None;
        }
        let state = match single(&authorize, "state") {
            Some(state) => {
                state_bytes(&state)?;
                Some(state.into_owned())
            }
            None if !authorize.query_pairs().any(|(key, _)| key == "state")
                && single(&authorize, "code_challenge").is_some() =>
            {
                None
            }
            None => return None,
        };
        Some(Self { redirect, state })
    }

    pub(crate) fn id(&self) -> String {
        format!(
            "localhost:{}:{}",
            self.redirect,
            self.state.as_deref().unwrap_or("")
        )
    }

    pub(crate) fn bind_ip(&self) -> IpAddr {
        if self.redirect.host_str() == Some("[::1]") {
            Ipv6Addr::LOCALHOST.into()
        } else {
            Ipv4Addr::LOCALHOST.into()
        }
    }
}

pub(crate) struct ProviderRequest {
    pub(crate) authorize: Url,
    pub(crate) port: u16,
    pub(crate) state: String,
}

impl ProviderRequest {
    pub(crate) fn parse(raw: &str) -> Result<Self> {
        fn valid_id(s: &str) -> bool {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        }
        let invalid = "Invalid ChatGPT sign-in request";
        ensure!(raw.len() <= MAX_URL, "{invalid}");
        let authorize = Url::parse(raw).map_err(|_| anyhow::anyhow!("{invalid}"))?;
        ensure!(
            authorize.scheme() == "https"
                && authorize.host_str() == Some("auth.openai.com")
                && authorize.port().is_none()
                && authorize.path() == "/api/accounts/authorize"
                && authorize.username().is_empty()
                && authorize.password().is_none()
                && authorize.fragment().is_none(),
            "{invalid}"
        );
        let state = single(&authorize, "state")
            .filter(|s| (16..=128).contains(&s.len()) && valid_id(s))
            .context(invalid)?
            .into_owned();
        let redirect = single(&authorize, "redirect_uri").context(invalid)?;
        let port = redirect
            .strip_prefix("http://127.0.0.1:")
            .and_then(|s| s.strip_suffix("/auth/callback"))
            .filter(|s| !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|s| s.parse().ok())
            .context(invalid)?;
        ensure!(
            single(&authorize, "response_type").as_deref() == Some("code")
                && single(&authorize, "code_challenge_method").as_deref() == Some("S256")
                && single(&authorize, "code_challenge")
                    .is_some_and(|s| s.len() == 43 && valid_id(&s))
                && single(&authorize, "client_id").is_some_and(|s| s == "dynamic_agent_client"
                    || s.strip_prefix("oaiapp_").is_some_and(valid_id)),
            "{invalid}"
        );
        Ok(Self {
            authorize,
            port,
            state,
        })
    }

    pub(crate) fn id(&self) -> String {
        format!("provider:{}", self.state)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STATE: &str = "expected-callback-state";

    #[test]
    fn generic_auth_requires_a_local_redirect_and_state_or_pkce() -> Result<()> {
        let raw = |redirect: &str, state: Option<&str>, pkce: bool| -> Result<String> {
            let mut url = Url::parse("https://provider.example/oauth")?;
            url.query_pairs_mut().append_pair("redirect_uri", redirect);
            if let Some(state) = state {
                url.query_pairs_mut().append_pair("state", state);
            }
            if pkce {
                url.query_pairs_mut().append_pair("code_challenge", "challenge");
            }
            Ok(url.into())
        };
        let loopback = "http://localhost:8765/omp/callback";
        assert!(LoopbackRequest::parse(&raw(loopback, None, false)?).is_none());
        assert!(LoopbackRequest::parse(&raw(loopback, Some("short"), true)?).is_none());
        assert!(LoopbackRequest::parse(&raw("http://[::2]:8765/callback", None, true)?).is_none());
        let parsed = LoopbackRequest::parse(&raw(loopback, Some(STATE), false)?)
            .context("loopback redirect")?;
        assert_eq!(parsed.redirect.as_str(), loopback);
        assert_eq!(parsed.state.as_deref(), Some(STATE));
        let ipv6 = "http://[::1]:8765/omp/callback";
        let stateless =
            LoopbackRequest::parse(&raw(ipv6, None, true)?).context("IPv6 PKCE redirect")?;
        assert_eq!(stateless.redirect.as_str(), ipv6);
        assert_eq!(stateless.bind_ip(), IpAddr::V6(Ipv6Addr::LOCALHOST));
        assert_eq!(stateless.state, None);
        Ok(())
    }

    #[tokio::test]
    async fn rejects_invalid_states_and_stops_after_the_valid_callback() -> Result<()> {
        let flows = Flows::default();
        let flow = flows
            .start(
                "test".into(),
                Some(STATE.into()),
                Ipv4Addr::LOCALHOST.into(),
                0,
                "/callback",
            )
            .await?;
        let redirect = flow.redirect.clone();
        let task = tokio::spawn(flow.receive());
        let client = reqwest::Client::builder().no_proxy().build()?;
        for query in [
            "code=good",
            "state=incorrect-callback-state&code=good",
            "state=expected-callback-state&state=expected-callback-state&code=good",
            "state=expected-callback-state&code=good&error=",
        ] {
            let mut invalid = redirect.clone();
            invalid.set_query(Some(query));
            assert_eq!(
                client.get(invalid).send().await?.status(),
                StatusCode::BAD_REQUEST
            );
        }
        let callback = format!("{redirect}?state={STATE}&code=good");
        assert_eq!(client.get(&callback).send().await?.status(), StatusCode::OK);
        assert_eq!(task.await??.as_str(), callback);
        assert!(client.get(callback).send().await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn stateless_pkce_receives_ipv6_callback_without_state() -> Result<()> {
        let flow = Flows::default()
            .start("pkce".into(), None, Ipv6Addr::LOCALHOST.into(), 0, "/callback")
            .await?;
        let redirect = flow.redirect.clone();
        let task = tokio::spawn(flow.receive());
        let client = reqwest::Client::builder().no_proxy().build()?;
        assert_eq!(
            client
                .get(format!("{redirect}?code=wrong&state=unexpected"))
                .send()
                .await?
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            client
                .get(format!("{redirect}?code=wrong"))
                .header(
                    "Host",
                    format!("example.test:{}", redirect.port().context("test port")?),
                )
                .send()
                .await?
                .status(),
            StatusCode::BAD_REQUEST
        );
        let callback = format!("{redirect}?code=good");
        assert_eq!(client.get(&callback).send().await?.status(), StatusCode::OK);
        assert_eq!(task.await??.as_str(), callback);
        Ok(())
    }

    #[tokio::test(start_paused = true)]
    async fn expires_and_closes_loopback_socket_at_ten_minutes() -> Result<()> {
        let flow = Flows::default()
            .start(
                "test".into(),
                Some(STATE.into()),
                Ipv4Addr::LOCALHOST.into(),
                0,
                "/callback",
            )
            .await?;
        let address = flow.listener.local_addr()?;
        let task = tokio::spawn(flow.receive());
        tokio::time::advance(TTL - Duration::from_secs(1)).await;
        assert!(!task.is_finished());
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_eq!(
            task.await?.expect_err("expired").to_string(),
            "Sign-in expired"
        );
        assert!(tokio::net::TcpStream::connect(address).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn cancellation_releases_listener_and_flow_id() -> Result<()> {
        let flows = Flows::default();
        let flow = flows
            .start(
                "test".into(),
                Some(STATE.into()),
                Ipv4Addr::LOCALHOST.into(),
                0,
                "/callback",
            )
            .await?;
        let port = flow.listener.local_addr()?.port();
        flows.cancel("test");
        assert_eq!(
            flow.receive().await.expect_err("cancelled").to_string(),
            "Sign-in cancelled"
        );
        let _replacement = flows
            .start(
                "test".into(),
                Some(STATE.into()),
                Ipv4Addr::LOCALHOST.into(),
                port,
                "/callback",
            )
            .await?;
        Ok(())
    }
}

use anyhow::{Context, Result, ensure};
use reqwest::{
    Client, RequestBuilder,
    header::{HeaderMap, HeaderValue},
    redirect::Policy,
};
use std::{env, time::Duration};
use url::{Origin, Url};

pub(crate) struct Access {
    origin: Option<Origin>,
    headers: HeaderMap,
    client: Client,
}

impl Access {
    pub(crate) fn from_env() -> Result<Self> {
        let origin = env::var("CANICODE_CLOUDFLARE_ACCESS_ORIGIN").ok();
        let id = env::var("CANICODE_CLOUDFLARE_ACCESS_CLIENT_ID").ok();
        let secret = env::var("CANICODE_CLOUDFLARE_ACCESS_CLIENT_SECRET").ok();
        let jwt = env::var("CANICODE_CLOUDFLARE_ACCESS_JWT").ok();
        Self::new(
            origin.as_deref(),
            id.as_deref(),
            secret.as_deref(),
            jwt.as_deref(),
        )
    }

    fn new(
        origin: Option<&str>,
        id: Option<&str>,
        secret: Option<&str>,
        jwt: Option<&str>,
    ) -> Result<Self> {
        let headers = access_headers(id, secret, jwt)?;
        let origin = if headers.is_empty() {
            None
        } else {
            let url = Url::parse(origin.context(
                "Set CANICODE_CLOUDFLARE_ACCESS_ORIGIN to scope the configured credentials",
            )?)?;
            ensure!(
                url.scheme() == "https"
                    && url.host_str().is_some()
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.path() == "/"
                    && url.query().is_none()
                    && url.fragment().is_none(),
                "Cloudflare Access requires an exact HTTPS origin"
            );
            Some(url.origin())
        };
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self {
            origin,
            headers,
            client,
        })
    }

    pub(crate) fn get(&self, url: Url) -> Option<RequestBuilder> {
        if self.origin.as_ref() != Some(&url.origin())
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return None;
        }
        Some(self.client.get(url).headers(self.headers.clone()))
    }
}

fn access_headers(id: Option<&str>, secret: Option<&str>, jwt: Option<&str>) -> Result<HeaderMap> {
    fn sensitive(value: &str) -> Result<HeaderValue> {
        let mut header =
            HeaderValue::from_str(value).context("Invalid Cloudflare Access credential")?;
        header.set_sensitive(true);
        Ok(header)
    }
    let mut headers = HeaderMap::new();
    if let Some(jwt) = jwt.filter(|jwt| !jwt.is_empty()) {
        ensure!(
            jwt.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_')),
            "Invalid Cloudflare Access JWT"
        );
        headers.insert(
            reqwest::header::COOKIE,
            sensitive(&format!("CF_Authorization={jwt}"))?,
        );
    } else if let (Some(id), Some(secret)) = (
        id.filter(|s| !s.is_empty()),
        secret.filter(|s| !s.is_empty()),
    ) {
        headers.insert("cf-access-client-id", sensitive(id)?);
        headers.insert("cf-access-client-secret", sensitive(secret)?);
    }
    Ok(headers)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_and_incomplete_opt_in_send_no_access_headers() -> Result<()> {
        assert!(access_headers(None, None, None)?.is_empty());
        assert!(access_headers(Some("id"), None, None)?.is_empty());
        assert!(access_headers(None, Some("secret"), Some(""))?.is_empty());
        let access = Access::new(Some("https://protected.example"), None, None, None)?;
        assert!(
            access
                .get(Url::parse("https://protected.example/api")?)
                .is_none()
        );
        Ok(())
    }

    #[test]
    fn explicit_credentials_are_sensitive_and_bound_to_one_https_origin() -> Result<()> {
        let access = Access::new(
            Some("https://protected.example"),
            Some("id"),
            Some("secret"),
            None,
        )?;
        let request = access
            .get(Url::parse("https://protected.example/api")?)
            .context("protected request")?
            .build()?;
        assert_eq!(request.headers()["cf-access-client-id"], "id");
        assert_eq!(request.headers()["cf-access-client-secret"], "secret");
        assert!(request.headers()["cf-access-client-secret"].is_sensitive());
        for url in [
            "http://protected.example/",
            "https://protected.example:8080/",
            "https://protected.example.other/",
            "https://user@protected.example/",
        ] {
            assert!(access.get(Url::parse(url)?).is_none());
        }
        let jwt = access_headers(Some("id"), Some("secret"), Some("a.b.c"))?;
        assert_eq!(jwt.len(), 1);
        assert_eq!(jwt[reqwest::header::COOKIE], "CF_Authorization=a.b.c");
        assert!(Access::new(None, Some("id"), Some("secret"), None).is_err());
        Ok(())
    }
}

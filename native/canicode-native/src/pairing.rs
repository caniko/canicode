use anyhow::{Result, bail};
use qrcode::{QrCode, render::unicode};
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use url::{Host, Url, form_urlencoded};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingRequest {
    pub token: String,
    pub port: u16,
    #[serde(default)]
    pub tls: bool,
    pub wg_interface: Option<String>,
    pub host_override: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingInfo {
    pub url: String,
    pub deep_link: String,
    pub qr_ascii: String,
    pub bind_ip: IpAddr,
    pub interface: Option<String>,
}

pub fn generate(
    input: PairingRequest,
    bind_ip: IpAddr,
    interface: Option<String>,
) -> Result<PairingInfo> {
    if input.token.is_empty() || input.port == 0 {
        bail!("pairing needs a token and a nonzero port");
    }
    let host = match input.host_override.as_deref() {
        None => ip_host(bind_ip),
        Some(host) => {
            if let Ok(ip) = host.parse() {
                ip_host(ip)
            } else {
                Host::parse(host)?.to_string()
            }
        }
    };
    let scheme = if input.tls { "https" } else { "http" };
    let mut url = Url::parse(&format!("{scheme}://{host}:{}/pair", input.port))?;
    let fragment = form_urlencoded::Serializer::new(String::new())
        .append_pair("token", &input.token)
        .finish();
    let mut deep = Url::parse("canicode://pair")?;
    deep.query_pairs_mut()
        .append_pair("url", url.as_str())
        .append_pair("token", &input.token);
    url.set_fragment(Some(&fragment));
    let qr_ascii = QrCode::new(url.as_str().as_bytes())?
        .render::<unicode::Dense1x2>()
        .build();
    Ok(PairingInfo {
        url: url.into(),
        deep_link: deep.into(),
        qr_ascii,
        bind_ip,
        interface,
    })
}

fn ip_host(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(ip) => ip.to_string(),
        IpAddr::V6(ip) => format!("[{ip}]"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_escapes_tokens_and_brackets_ipv6() -> Result<()> {
        let token = "a+b ?#%☃";
        let info = generate(
            PairingRequest {
                token: token.into(),
                port: 3773,
                tls: true,
                wg_interface: None,
                host_override: None,
            },
            "fd00::7".parse()?,
            Some("wg0".into()),
        )?;
        let url = Url::parse(&info.url)?;
        assert_eq!(url.host_str(), Some("[fd00::7]"));
        let fields: Vec<_> = form_urlencoded::parse(url.fragment().unwrap().as_bytes()).collect();
        assert_eq!(fields[0].1, token);
        assert!(url.query().is_none());
        let deep = Url::parse(&info.deep_link)?;
        assert_eq!(
            deep.query_pairs().collect::<Vec<_>>(),
            [
                ("url".into(), "https://[fd00::7]:3773/pair".into()),
                ("token".into(), token.into())
            ]
        );
        assert!(!info.qr_ascii.is_empty());
        Ok(())
    }
}

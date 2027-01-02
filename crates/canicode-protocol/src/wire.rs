use serde::{Deserialize, Serialize};

/// Frozen orchestration wire protocol version negotiated across HTTP and WebSocket routes.
pub const PROTOCOL_VERSION: u64 = 2;

/// String form of [`PROTOCOL_VERSION`] used in headers and query strings.
pub const PROTOCOL_VERSION_TEXT: &str = "2";

/// HTTP header carrying [`PROTOCOL_VERSION_TEXT`].
pub const PROTOCOL_HEADER: &str = "x-t3-orchestration-protocol";

/// WebSocket/HTTP query parameter carrying [`PROTOCOL_VERSION_TEXT`].
pub const PROTOCOL_QUERY_PARAM: &str = "orchestrationProtocol";

/// Comma-separated query parameter advertising optional client wire capabilities.
pub const CLIENT_CAPABILITIES_QUERY_PARAM: &str = "clientCapabilities";

/// Secret fields may hold a secret provider reference instead of a literal string.
pub const CAPABILITY_SETTINGS_SECRET_REFERENCES: &str = "settingsSecretReferences";

/// Usage limit sources may have kind `"http"`, not only `"cliproxy"`.
pub const CAPABILITY_HTTP_USAGE_LIMIT_SOURCES: &str = "httpUsageLimitSources";

/// Frozen client capability tokens understood by protocol v2 servers.
pub const CLIENT_CAPABILITIES: [&str; 2] = [
    CAPABILITY_SETTINGS_SECRET_REFERENCES,
    CAPABILITY_HTTP_USAGE_LIMIT_SOURCES,
];

/// Typed identifier for an advertised wire client capability.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ClientCapability {
    #[serde(rename = "settingsSecretReferences")]
    SettingsSecretReferences,
    #[serde(rename = "httpUsageLimitSources")]
    HttpUsageLimitSources,
}

impl ClientCapability {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SettingsSecretReferences => CAPABILITY_SETTINGS_SECRET_REFERENCES,
            Self::HttpUsageLimitSources => CAPABILITY_HTTP_USAGE_LIMIT_SOURCES,
        }
    }

    pub fn parse(token: &str) -> Option<Self> {
        match token {
            CAPABILITY_SETTINGS_SECRET_REFERENCES => Some(Self::SettingsSecretReferences),
            CAPABILITY_HTTP_USAGE_LIMIT_SOURCES => Some(Self::HttpUsageLimitSources),
            _ => None,
        }
    }
}

/// Decoded set of wire capabilities advertised via [`CLIENT_CAPABILITIES_QUERY_PARAM`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientCapabilities {
    pub settings_secret_references: bool,
    pub http_usage_limit_sources: bool,
}

impl ClientCapabilities {
    pub const fn all() -> Self {
        Self {
            settings_secret_references: true,
            http_usage_limit_sources: true,
        }
    }

    /// Parses a comma-separated `clientCapabilities` query value, ignoring unknown tokens.
    pub fn from_query_param(raw: &str) -> Self {
        let mut caps = Self::default();
        for token in raw.split(',') {
            match ClientCapability::parse(token) {
                Some(ClientCapability::SettingsSecretReferences) => {
                    caps.settings_secret_references = true;
                }
                Some(ClientCapability::HttpUsageLimitSources) => {
                    caps.http_usage_limit_sources = true;
                }
                None => {}
            }
        }
        caps
    }

    /// Serializes enabled capabilities in canonical [`CLIENT_CAPABILITIES`] order.
    pub fn to_query_param(self) -> String {
        let mut parts = Vec::with_capacity(CLIENT_CAPABILITIES.len());
        if self.settings_secret_references {
            parts.push(CAPABILITY_SETTINGS_SECRET_REFERENCES);
        }
        if self.http_usage_limit_sources {
            parts.push(CAPABILITY_HTTP_USAGE_LIMIT_SOURCES);
        }
        parts.join(",")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frozen_protocol_constants_match_bridge_v2() {
        assert_eq!(PROTOCOL_VERSION, 2);
        assert_eq!(PROTOCOL_VERSION_TEXT, "2");
        assert_eq!(PROTOCOL_HEADER, "x-t3-orchestration-protocol");
        assert_eq!(PROTOCOL_QUERY_PARAM, "orchestrationProtocol");
        assert_eq!(CLIENT_CAPABILITIES_QUERY_PARAM, "clientCapabilities");
        assert_eq!(
            CLIENT_CAPABILITIES,
            ["settingsSecretReferences", "httpUsageLimitSources"]
        );
    }

    #[test]
    fn parses_and_round_trips_client_capabilities() {
        let caps = ClientCapabilities::from_query_param(
            "httpUsageLimitSources,unknownFutureCap,settingsSecretReferences",
        );
        assert_eq!(caps, ClientCapabilities::all());
        assert_eq!(
            caps.to_query_param(),
            "settingsSecretReferences,httpUsageLimitSources"
        );
        assert_eq!(
            ClientCapabilities::from_query_param(""),
            ClientCapabilities::default()
        );
    }
}

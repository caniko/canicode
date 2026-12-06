# Outbound connections

This page separates the mobile app’s direct connection from traffic the server,
desktop app, browser, or a configured provider can make independently. It is a
source inventory, not a packet capture of a particular release.

## Default mobile traffic

The mobile app connects directly to the Canicode server you pair with. Use the
server’s WireGuard address first. If you also save and prioritize a LAN address,
Canicode can use it when the WireGuard route is unavailable. The app does not set
up or start the WireGuard tunnel for you.

The stock mobile build does not send telemetry, use T3 Connect or a hosted relay,
check for Expo over-the-air updates, send Clerk beacons, or upload crash reports
and traces to Axiom or Expo Observe. It does not scrape OAuth pages or poll
third-party model catalogs or prices from the phone. The server and desktop
exceptions below are separate from this mobile baseline.

## Connections you initiate

- **Providers and agent CLIs.** When you run Claude, Codex, Oh My Pi, OpenCode, or
  another configured provider, the provider or its CLI may send prompts and
  attachments to its configured API. Agent tools, MCP servers, source-control
  integrations, and remote previews can reach their configured destinations.
- **Provider sign-in.** Start sign-in for the intended provider. If it asks you
  to open a device-code page or paste a redirect back into Canicode, use the
  URL provided by that flow. The provider handles authentication.
- **Canicode releases.** Manual Canicode updates check
  [caniko/canicode GitHub Releases](https://github.com/caniko/canicode/releases)
  for Harbor archives. GitHub may redirect the archive download to a release
  asset host. Updating a provider CLI is separate and can use its own package
  registry or release host.
- **External content.** Opening a link or a remote preview may contact the
  destination. An official ACP Registry icon can load from the registry CDN;
  an inline icon in a local registry overlay does not need a separate request.

## Optional delivery and access integrations

- **[Web Push](./web-notifications.md).** Off until you enable notifications for
  a browser. The browser registers with its push service; your server sends
  encrypted notifications to that subscription’s HTTPS endpoint. The push
  service is separate from the WireGuard connection.
- **Android FCM.** The stock APK does not configure Firebase Cloud Messaging.
  A deployment that adds native FCM delivery must opt in and supply its own
  Firebase configuration and sending credentials. Delivery then uses Google’s
  FCM endpoints. The stock app does not fall back to a hosted notification relay.

### Cloudflare Access

These are three independent opt-ins. Enabling one does not enable the others:

- **Managed tunnels for T3 Connect (server).** Start the server with
  `--cloudflare-access` or set `CANICODE_ENABLE_CLOUDFLARE_ACCESS=1` to allow
  managed Cloudflare tunnels. This does not link the server to T3 Connect or
  enable Access sign-in by itself.
- **Access sign-in (server).** Set `T3CODE_CLOUDFLARE_ACCESS_ENABLED` to `true`,
  `T3CODE_CLOUDFLARE_ACCESS_TEAM_DOMAIN` to your Access team hostname,
  `T3CODE_CLOUDFLARE_ACCESS_AUD` to the Access application's audience, and
  `T3CODE_CLOUDFLARE_ACCESS_EMAILS` to a comma-separated email allowlist.
  Set `T3CODE_CLOUDFLARE_ACCESS_*` on an independently launched server, since the
  desktop app strips `T3CODE_*` variables when it starts a managed server.
  Behind Access, the browser may contact the Access login endpoint and your
  identity provider. The server fetches signing keys from
  `https://<team-domain>/cdn-cgi/access/certs` and verifies the incoming
  `CF-Access-Jwt-Assertion` before issuing a browser session without pairing.
- **Protected media (desktop).** Set `CANICODE_CLOUDFLARE_ACCESS_ORIGIN` to the
  exact HTTPS origin, with no path other than `/`, query, fragment, or user
  credentials. Set `CANICODE_CLOUDFLARE_ACCESS_CLIENT_ID` and
  `CANICODE_CLOUDFLARE_ACCESS_CLIENT_SECRET` together to send the
  `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers, or set
  `CANICODE_CLOUDFLARE_ACCESS_JWT` to send a `CF_Authorization` cookie. If both
  credential types are configured, the JWT takes precedence. The desktop app
  uses these credentials only for native protected-media requests to that
  origin and does not follow redirects.

## Remaining server and desktop requests

The current source does **not** make a deployment-wide zero-background-traffic
promise. Provider health checks for Claude, Codex, and Antigravity can refresh the
model manifest from `raw.githubusercontent.com`. Opening Usage can trigger a
refresh of LiteLLM pricing from `raw.githubusercontent.com` or `api.github.com`,
including a background refresh of stale cached prices. Desktop installations
with automatic updates enabled can also check their update feed without a manual
request. A network allowlist that permits only direct server access must account
for these paths separately.

## Local diagnostics

Canicode stores mobile crash logs and connection diagnostics on the device. It
does not upload those records automatically. If you copy or export a report, you
choose where to send it. Review server addresses and other diagnostic details
before sharing.

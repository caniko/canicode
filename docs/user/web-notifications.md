# Web notifications

Canicode can send browser notifications when an agent finishes or needs your
attention, even when the thread is not open. Notifications are off until you
turn them on for that browser.

## Set up notifications

1. Open your Canicode server at its WireGuard **HTTPS** address. Web Push needs a
   secure browser origin: plain HTTP on a WireGuard or LAN address is not
   enough, even though WireGuard encrypts the connection. For deployments that
   provide the TLS helper, the server administrator runs `canicode tls init --wg`
   to set up WireGuard HTTPS. The browser must trust the certificate. For local
   testing, browsers also treat `http://localhost` as a secure origin.
2. On iOS or iPadOS 16.4 or later, use Safari’s **Add to Home Screen** and open
   Canicode from the Home Screen icon. A regular Safari tab cannot subscribe.
3. Go to **Settings → Notifications**, enable notifications, and allow them when
   the browser asks. Repeat on each browser or device where you want them.

If you denied permission before, reset it in the browser’s site settings for
that address. To stop notifications, turn them off in Canicode or revoke the
site’s notification permission in your browser.

Your Canicode server sends encrypted notifications to your browser’s push
service. It does not need a Canicode-hosted relay. See [Outbound
connections](./network-calls.md#optional-delivery-and-access-integrations) for
what leaves the server.

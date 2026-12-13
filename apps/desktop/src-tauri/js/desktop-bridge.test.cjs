const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(resolve(__dirname, "desktop-bridge.js"), "utf8");
const contract = readFileSync(
  resolve(__dirname, "../../../../packages/contracts/src/ipc.ts"),
  "utf8",
);

function interfaceBody(name) {
  const body = contract.match(
    new RegExp(`^export interface ${name} \\{\\n([\\s\\S]*?)^\\}`, "m"),
  )?.[1];
  assert.ok(body, `Missing ${name}`);
  return body;
}

function checkMembers(value, source, indent, label) {
  const members = [
    ...source.matchAll(new RegExp(`^${" ".repeat(indent)}(\\w+)(\\?)?:`, "gm")),
  ].filter(([, name, optional]) => !optional || name in value);
  assert.deepEqual(Object.keys(value).sort(), members.map((match) => match[1]).sort(), label);
  for (const [declaration, name] of members) {
    if (source.startsWith(" {\n", source.indexOf(declaration) + declaration.length)) {
      const nested = source.match(
        new RegExp(
          `^${" ".repeat(indent)}${name}\\??: \\{\\n([\\s\\S]*?)^${" ".repeat(indent)}\\};`,
          "m",
        ),
      )?.[1];
      assert.ok(nested, `${label}.${name}`);
      checkMembers(value[name], nested, indent + 2, `${label}.${name}`);
    } else if (name !== "preview") {
      assert.equal(typeof value[name], "function", `${label}.${name}`);
    }
  }
  return members.length;
}

function preload() {
  const calls = [];
  const callbacks = new Map();
  const listeners = new Map();
  let callbackId = 0;
  const window = {
    __TAURI_INTERNALS__: {
      transformCallback(callback) {
        callbacks.set(++callbackId, callback);
        return callbackId;
      },
      unregisterCallback(id) {
        callbacks.delete(id);
      },
      async invoke(method, args) {
        calls.push({ method, args });
        if (method === "plugin:event|listen") {
          listeners.set(args.handler, args.event);
          return args.handler;
        }
        if (method === "plugin:event|unlisten") listeners.delete(args.eventId);
        if (method === "local_bootstraps") return [];
        if (method === "get_host_environment_id") return "service";
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener(_, id) {
        listeners.delete(id);
      },
    },
  };
  window.top = window;
  const bootstrap = {
    branding: { baseName: "Canicode" },
    platform: "linux",
    relayTelemetry: false,
    locale: "en-GB",
    preferredLanguages: ["en-GB"],
    primaryPaste: true,
    localEnabled: true,
    localBootstraps: [{ id: "primary" }],
    fullscreen: false,
    zoom: 1,
  };
  vm.runInNewContext(source, { window, __CANICODE_BOOTSTRAP__: bootstrap });
  return {
    bridge: window.desktopBridge,
    calls,
    emit(event, payload) {
      for (const [id, name] of listeners) if (name === event) callbacks.get(id)?.({ payload });
    },
    listenerCount(event) {
      return [...listeners.values()].filter((name) => name === event).length;
    },
  };
}

test("matches every bridge and preview contract key and nested method", (t) => {
  const { bridge } = preload();
  const bridgeCount = checkMembers(bridge, interfaceBody("DesktopBridge"), 2, "DesktopBridge");
  const previewCount = checkMembers(
    bridge.preview,
    interfaceBody("DesktopPreviewBridge"),
    2,
    "DesktopPreviewBridge",
  );
  t.diagnostic(
    `${bridgeCount} DesktopBridge keys; ${previewCount} DesktopPreviewBridge keys (excluding nested members)`,
  );
});

test("passes localhost OAuth receipt and cancellation to the native listener", async () => {
  const { bridge, calls } = preload();
  const authorizationUrl =
    "https://provider.example/oauth?redirect_uri=http%3A%2F%2F127.0.0.1%3A7654%2Fcallback&state=state-fixture";
  await bridge.receiveLocalhostAuthCallback(authorizationUrl);
  await bridge.cancelLocalhostAuthCallback(authorizationUrl);
  const oauthCalls = calls.filter(({ method }) => method.endsWith("_localhost_auth_callback"));
  assert.deepEqual(JSON.parse(JSON.stringify(oauthCalls)), [
    { method: "receive_localhost_auth_callback", args: { authorizationUrl } },
    { method: "cancel_localhost_auth_callback", args: { authorizationUrl } },
  ]);
});

test("connection catalog reloads are scoped to active subscriptions", async () => {
  const { bridge, emit } = preload();
  let reloads = 0;
  const unsubscribe = bridge.onConnectionCatalogChanged(() => reloads++);
  await bridge.getConnectionCatalog();
  emit("canicode:reload-connections", null);
  assert.equal(reloads, 1);
  unsubscribe();
  emit("canicode:reload-connections", null);
  assert.equal(reloads, 1);
});

test("embedded preview creation and navigation report unavailable", async () => {
  const {
    bridge: { preview },
  } = preload();
  const unavailable = {
    name: "Error",
    message: "Embedded browser preview is unavailable in Canicode Desktop (Tauri)",
  };
  await assert.rejects(preview.createTab("fixture"), unavailable);
  await assert.rejects(preview.navigate("fixture", "https://example.com"), unavailable);
});

test("renderer bootstraps synchronously and setting updates the corresponding getter", async () => {
  const { bridge } = preload();
  assert.equal(bridge.getSystemLocale(), "en-GB");
  assert.equal(bridge.getClientPlatform(), "linux");
  assert.equal(bridge.getLocalEnvironmentBootstraps()[0]?.id, "primary");
  assert.equal(bridge.getLocalEnvironmentEnabled(), true);
  assert.equal(bridge.getWindowFullscreenState(), false);
  assert.equal(bridge.getWindowZoomFactor(), 1);
  await bridge.setLocalEnvironmentEnabled(false);
  assert.equal(bridge.getLocalEnvironmentEnabled(), false);
  assert.equal(bridge.getLocalEnvironmentBootstraps().length, 0);
  assert.equal(await bridge.preview.sharesLoopback("service"), true);
  assert.equal(await bridge.preview.sharesLoopback("other"), false);
});

test("web link readiness waits for subscription and unsubscribe is immediate and idempotent", async () => {
  const { bridge, calls, listenerCount, emit } = preload();
  const links = [];
  const unsubscribe = bridge.webLinks.onOpen((url) => links.push(url));
  await bridge.webLinks.setReady(true);
  const listen = calls.findIndex((call) => call.args?.event === "canicode:web-link");
  const ready = calls.findIndex((call) => call.method === "web_links_ready");
  assert.ok(listen >= 0 && ready > listen);
  emit("canicode:web-link", "t3code://thread/1");
  unsubscribe();
  unsubscribe();
  emit("canicode:web-link", "t3code://thread/2");
  assert.deepEqual(links, ["t3code://thread/1"]);
  await bridge.webLinks.setReady(false);
  assert.equal(listenerCount("canicode:web-link"), 0);
  assert.equal(calls.filter((call) => call.method === "plugin:event|unlisten").length, 1);
});

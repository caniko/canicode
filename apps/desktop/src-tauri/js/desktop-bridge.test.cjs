const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(resolve(__dirname, "desktop-bridge.js"), "utf8");
const shortcutSource = readFileSync(resolve(__dirname, "quit-shortcut.js"), "utf8");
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
    } else {
      assert.equal(typeof value[name], "function", `${label}.${name}`);
    }
  }
}

function preload(overrides = {}, sessionEntries = {}) {
  const calls = [];
  const callbacks = new Map();
  const listeners = new Map();
  const storage = new Map(Object.entries(sessionEntries));
  let callbackId = 0;
  const events = new Map();
  const window = {
    addEventListener: (name, callback) => events.set(name, callback),
    removeEventListener: (name) => events.delete(name),
    postMessage: (data) => events.get("message")?.({ data }),
    sessionStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => {
        storage.set(key, String(value));
      },
      removeItem: (key) => {
        storage.delete(key);
      },
    },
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
    quitChannel: "test-quit-channel",
    relayTelemetry: false,
    locale: "en-GB",
    preferredLanguages: ["en-GB"],
    primaryPaste: true,
    localEnabled: true,
    localBootstraps: [{ id: "primary" }],
    managed: false,
    fullscreen: false,
    zoom: 1,
    ...overrides,
  };
  vm.runInNewContext(source, {
    window,
    __CANICODE_BOOTSTRAP__: bootstrap,
    setTimeout,
    clearTimeout,
  });
  const keysFor = (context) => {
    const handlers = new Map();
    const frame = { ...context, addEventListener: (type, f) => handlers.set(type, f) };
    frame.top ??= frame;
    vm.runInNewContext(shortcutSource, {
      window: frame,
      __CANICODE_QUIT__: { channel: bootstrap.quitChannel, mac: bootstrap.platform === "darwin" },
    });
    return (type, options = {}) => {
      let consumed = false;
      handlers.get(type)?.({
        key: "q",
        ctrlKey: true,
        isTrusted: true,
        preventDefault() {
          consumed = true;
        },
        stopImmediatePropagation() {},
        ...options,
      });
      return consumed;
    };
  };
  return {
    bridge: window.desktopBridge,
    calls,
    storage,
    windowActions: () =>
      calls.filter(({ method }) => method === "window_action").map(({ args }) => args.action),
    key: keysFor({ postMessage: window.postMessage }),
    frameKey: () => keysFor({ top: window }),
    playerKey: () => keysFor({ opener: window }),
    postMessage: window.postMessage,
    emit(event, payload) {
      for (const [id, name] of listeners) if (name === event) callbacks.get(id)?.({ payload });
    },
    listenerCount(event) {
      return [...listeners.values()].filter((name) => name === event).length;
    },
  };
}

test("managed desktop omits the local-server toggle and ignores stale sessionStorage", () => {
  const { bridge, storage } = preload(
    { managed: true, localEnabled: false, localBootstraps: [] },
    { "canicode:local-enabled": "true" },
  );
  checkMembers(bridge, interfaceBody("DesktopBridge"), 2, "DesktopBridge");
  assert.equal(bridge.getLocalEnvironmentEnabled(), false);
  assert.equal(bridge.getLocalEnvironmentBootstraps().length, 0);
  assert.equal(bridge.setLocalEnvironmentEnabled, undefined);
  assert.equal(storage.has("canicode:local-enabled"), false);
});

test("matches the desktop bridge contract without advertising native guest webviews", () => {
  const { bridge } = preload();
  checkMembers(bridge, interfaceBody("DesktopBridge"), 2, "DesktopBridge");
  assert.equal(bridge.preview, undefined);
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
  assert.equal(await bridge.getHostEnvironmentId(), "service");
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

test("Ctrl+Q waits for a full hold and cancels on release, blur or unsubscribe", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bridge, windowActions, key } = preload();
  const hints = [];
  const stop = bridge.onQuitShortcut(
    (hint) => hints.push(hint.mode ?? hint.state),
    () => "hold",
  );
  key("keydown");
  key("keydown", { repeat: true });
  t.mock.timers.tick(1199);
  key("keyup");
  t.mock.timers.tick(1);
  key("keydown");
  key("blur");
  t.mock.timers.tick(1200);
  assert.deepEqual(hints, ["hold", "up", "hold", "up"]);
  assert.deepEqual(windowActions(), []);
  key("keydown");
  t.mock.timers.tick(1200);
  assert.deepEqual(windowActions(), ["quit"]);
  key("keyup");
  key("keydown");
  stop();
  key("keydown");
  t.mock.timers.tick(1200);
  assert.deepEqual(windowActions(), ["quit"]);
});

test("Cmd+Q requires two distinct presses inside 500ms and respects live mode changes", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bridge, windowActions, key } = preload({ platform: "darwin" });
  let mode = "double-click";
  const cmd = { metaKey: true, ctrlKey: false };
  const hints = [];
  const stop = bridge.onQuitShortcut(
    (hint) => hints.push(hint.mode ?? hint.state),
    () => mode,
  );
  key("keydown");
  key("keyup");
  key("keydown", { ...cmd, isTrusted: false });
  key("keydown", { ...cmd, shiftKey: true });
  key("keyup", cmd);
  key("keydown", cmd);
  key("keydown", { ...cmd, repeat: true });
  key("keyup", cmd);
  t.mock.timers.tick(501);
  key("keydown", cmd);
  key("keyup", cmd);
  assert.deepEqual(hints, ["double-click", "up", "double-click"]);
  assert.deepEqual(windowActions(), []);
  t.mock.timers.tick(499);
  key("keydown", cmd);
  assert.deepEqual(windowActions(), ["quit"]);
  key("keyup", cmd);
  mode = "hold";
  key("keydown", cmd);
  key("keyup", cmd);
  key("keydown", cmd);
  assert.deepEqual(windowActions(), ["quit", "quit"]);
  key("keyup", cmd);
  mode = "direct";
  key("keydown", cmd);
  assert.deepEqual(windowActions(), ["quit", "quit", "quit"]);
  stop();
});

test("quit ignores captured, interrupted and unrelated keys until a fresh press", () => {
  const { bridge, key, windowActions, postMessage } = preload();
  const stop = bridge.onQuitShortcut(
    () => assert.fail("direct mode has no hint"),
    () => "direct",
  );
  postMessage({ channel: "unrelated", action: "down" });
  assert.equal(key("keydown", { target: { closest: () => ({}) } }), false);
  key("keyup");
  key("keydown", { shiftKey: true });
  key("keyup", { key: "Shift" });
  key("keydown", { repeat: false });
  key("keyup");
  key("keydown", { key: "a", code: "KeyQ" });
  assert.deepEqual(windowActions(), []);
  key("keydown", { key: "й", code: "KeyQ" });
  key("keyup", { key: "й", code: "KeyQ" });
  key("keydown");
  assert.deepEqual(windowActions(), ["quit", "quit"]);
  stop();
});

test("a pending read or a preference change cannot turn a hold into an unintended quit", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bridge, key, windowActions } = preload();
  let mode = null;
  const hints = [];
  const stop = bridge.onQuitShortcut(
    (hint) => hints.push(hint.mode ?? hint.state),
    () => mode,
  );
  key("keydown");
  mode = "hold";
  t.mock.timers.tick(1200);
  key("keyup");
  assert.deepEqual(hints, []);
  key("keydown");
  mode = "double-click";
  t.mock.timers.tick(1200);
  assert.deepEqual(hints, ["hold", "up"]);
  assert.deepEqual(windowActions(), []);
  stop();
});

test("the player and an embedded preview use the main window's confirmation mode", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bridge, frameKey, playerKey, windowActions } = preload({ platform: "darwin" });
  const cmd = { metaKey: true, ctrlKey: false };
  const hints = [];
  const stop = bridge.onQuitShortcut(
    (hint) => hints.push(hint.mode ?? hint.state),
    () => "double-click",
  );
  const frame = frameKey();
  frame("keydown", cmd);
  frame("keyup", cmd);
  frame("blur");
  const player = playerKey();
  player("keydown", cmd);
  player("keyup", cmd);
  assert.deepEqual(windowActions(), []);
  player("keydown", cmd);
  assert.deepEqual(hints, ["double-click", "up", "double-click", "up"]);
  assert.deepEqual(windowActions(), ["quit"]);
  stop();
});

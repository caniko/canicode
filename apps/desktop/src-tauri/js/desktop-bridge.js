(() => {
  const state = globalThis.__CANICODE_BOOTSTRAP__;
  delete globalThis.__CANICODE_BOOTSTRAP__;
  if (!state || window.top !== window) return;

  const native = window.__TAURI_INTERNALS__;
  const invoke = (command, args) => native.invoke(command, args);
  const command = (name) => () => invoke(name);
  const constant = (value) => () => value;
  const unavailable =
    (value = undefined) =>
    async () =>
      value;
  const noSubscription = () => () => {};
  const persistedLocal = window.sessionStorage?.getItem("canicode:local-enabled");
  if (persistedLocal !== null && persistedLocal !== undefined)
    state.localEnabled = persistedLocal === "true";
  const getHostEnvironmentId = command("get_host_environment_id");

  function subscribe(event, listener, registrations) {
    let active = true;
    const handler = native.transformCallback(({ payload }) => {
      if (active) listener(payload);
    });
    const registration = invoke("plugin:event|listen", {
      event,
      target: { kind: "Any" },
      handler,
    });
    registrations?.add(registration);
    void registration.catch(() => {
      registrations?.delete(registration);
      native.unregisterCallback?.(handler);
    });
    return () => {
      if (!active) return;
      active = false;
      registrations?.delete(registration);
      void registration
        .then(async (eventId) => {
          window.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener(event, eventId);
          try {
            await invoke("plugin:event|unlisten", { event, eventId });
          } finally {
            native.unregisterCallback?.(handler);
          }
        })
        .catch(() => undefined);
    };
  }

  function readySubscription(event, name) {
    const registrations = new Set();
    let readiness = Promise.resolve();
    let generation = 0;
    return {
      subscribe: (listener) => subscribe(event, listener, registrations),
      setReady(ready) {
        const current = ++generation;
        readiness = readiness
          .catch(() => undefined)
          .then(async () => {
            if (ready) {
              await Promise.all(registrations);
              if (registrations.size === 0 || current !== generation) return;
            }
            await invoke(name, { ready });
          });
        return readiness;
      },
    };
  }

  const webLinkEvents = readySubscription("canicode:web-link", "web_links_ready");
  const activationEvents = readySubscription("canicode:activation", "app_activation_ready");
  const catalogReloadRegistrations = new Set();
  const readSetting = (setting) => invoke("read_setting", { setting });
  const writeSetting = (setting, value) => invoke("write_setting", { setting, value });
  const changeWindow = (action, value) => invoke("window_action", { action, value });
  const unsupported = "This feature is unavailable in the Canicode desktop shell.";
  const captureFailure = (stage) => ({
    _tag: "PreviewCaptureFailure",
    reason: "capture-unavailable",
    stage,
  });
  const updateState = {
    enabled: false,
    status: "disabled",
    channel: "latest",
    currentVersion: state.version,
    hostArch: state.arch,
    appArch: state.arch,
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
  const wslState = {
    enabled: false,
    distro: null,
    available: false,
    wslOnly: false,
    distros: [],
    preflightError: null,
  };
  const cliState = unavailable({
    supported: false,
    installedPath: null,
    onPath: false,
    launcherPath: null,
  });
  const updateAction = unavailable({ accepted: false, completed: false, state: updateState });
  const speechUnavailable = unavailable({ ok: false, code: "unavailable" });
  const empty = Object.freeze([]);
  const noop = unavailable();
  const noResult = unavailable(null);
  const noItems = unavailable(empty);
  const no = unavailable(false);
  const maxMediaBytes = 256 * 1024 * 1024;
  let fullscreen = state.fullscreen;
  let zoom = state.zoom;
  let rightResizeInset = 0;
  let localUpdate = Promise.resolve();

  const overlay = state.windowControls ? new EventTarget() : null;
  const captionWidth = 128;
  const captionHeight = 44;
  if (overlay) {
    overlay.visible = !fullscreen;
    overlay.getTitlebarAreaRect = () =>
      fullscreen
        ? new DOMRect()
        : new DOMRect(0, 0, window.innerWidth - captionWidth, captionHeight);
  }

  const fullscreenListeners = new Set();
  function setFullscreen(value) {
    if (fullscreen === value) return;
    fullscreen = value;
    if (overlay) {
      overlay.visible = !value;
      overlay.dispatchEvent(new Event("geometrychange"));
    }
    for (const listener of fullscreenListeners) listener(value);
  }

  function syncRightResizeInset() {
    if (!state.windowControls) return;
    document.documentElement.style.setProperty(
      "--desktop-window-right-resize-inset",
      `${Math.ceil(rightResizeInset / zoom)}px`,
    );
  }

  function installWindowControls(labels) {
    const controls = document.createElement("div");
    const root = document.documentElement;
    root.classList.add("canicode-frame");
    root.style.setProperty("--caption-width", `${captionWidth}px`);
    root.style.setProperty("--caption-height", `${captionHeight}px`);
    controls.className = "canicode-window-controls drag-region";
    function button(label, action, path) {
      const element = document.createElement("button");
      element.type = "button";
      element.title = label;
      element.setAttribute("aria-label", label);
      element.innerHTML = `<svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.25"><path d="${path}"/></svg>`;
      element.addEventListener("click", action);
      controls.append(element);
      return element;
    }

    const { minimize, toggleMaximize, closeWindow } = window.canicodeDesktop;
    button(labels.minimize, minimize, "M2 6h8");
    const maximizePath = "M2.5 2.5h7v7h-7z";
    const maximize = button(labels.maximize, toggleMaximize, maximizePath);
    button(labels.close, closeWindow, "M2 2l8 8M2 10l8-8");
    document.body.append(controls);

    const registrations = new Set();
    subscribe(
      "canicode:window-state",
      ({ maximized, fullscreen, rightResizeInset: inset }) => {
        rightResizeInset = inset;
        syncRightResizeInset();
        controls.hidden = fullscreen;
        const label = maximized ? labels.restore : labels.maximize;
        maximize.title = label;
        maximize.setAttribute("aria-label", label);
        maximize
          .querySelector("path")
          .setAttribute("d", maximized ? "M1.5 4.5h6v6h-6zM4.5 3V1.5h6v6H9" : maximizePath);
        setFullscreen(fullscreen);
      },
      registrations,
    );
    void Promise.all(registrations).then(() => changeWindow("sync-state"));

    // WebKitGTK ignores Chromium's app-region CSS. Hand the gesture to the
    // compositor once, leaving header controls and draggable tabs alone.
    document.addEventListener("mousedown", (event) => {
      if (fullscreen || event.defaultPrevented || event.button !== 0) return;
      const target = event.target;
      if (
        !target.closest(".drag-region") ||
        target.closest(
          'button, a, input, textarea, select, label, summary, [contenteditable], [role="button"], [role="tab"], [draggable="true"], [data-drag-region-clipped-no-drag], [class~="[-webkit-app-region:no-drag]"]',
        )
      ) {
        return;
      }
      event.preventDefault();
      if (event.detail === 2) void toggleMaximize();
      else void changeWindow("start-dragging");
    });
  }

  async function readMedia(url) {
    try {
      const target = new URL(url);
      if (!["http:", "https:"].includes(target.protocol) || target.username || target.password)
        return null;
      const nativeMedia = await invoke("read_protected_media", { url });
      if (nativeMedia)
        return {
          ...nativeMedia,
          data: Uint8Array.from(atob(nativeMedia.data), (byte) => byte.charCodeAt(0)),
        };
      const response = await fetch(target, {
        credentials: "omit",
        signal: AbortSignal.timeout(30000),
      });
      const mimeType = response.headers.get("content-type") ?? "";
      if (Number(response.headers.get("content-length")) > maxMediaBytes)
        return { status: 413, mimeType, data: new Uint8Array() };
      if (!response.ok || !response.body)
        return { status: response.status, mimeType, data: new Uint8Array() };
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxMediaBytes) {
          await reader.cancel();
          return { status: 413, mimeType, data: new Uint8Array() };
        }
        chunks.push(value);
      }
      const data = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { status: response.status, mimeType, data };
    } catch {
      return null;
    }
  }

  function dialog() {
    const modal = document.createElement("dialog");
    Object.assign(modal.style, {
      colorScheme: "light dark",
      border: "1px solid GrayText",
      borderRadius: "8px",
      background: "Canvas",
      color: "CanvasText",
      font: "14px system-ui",
    });
    modal.addEventListener("close", () => modal.remove(), { once: true });
    modal.addEventListener("click", (event) => {
      if (event.target === modal) modal.close();
    });
    document.body.append(modal);
    return modal;
  }

  let contextMenu;
  function showContextMenu(items, position) {
    contextMenu?.close();
    if (!items.length) return Promise.resolve(null);
    const modal = dialog();
    contextMenu = modal;
    Object.assign(modal.style, { padding: "4px", maxHeight: "80vh", overflow: "auto" });
    let selected = null;
    function append(parent, entries) {
      for (const item of entries) {
        if (item.separatorBefore) parent.append(document.createElement("hr"));
        const label = `${item.checked ? "✓ " : ""}${item.label}`;
        if (item.header || item.children?.length) {
          const group = document.createElement(item.header ? "div" : "details");
          const name = document.createElement(item.header ? "strong" : "summary");
          name.textContent = label;
          group.append(name);
          if (item.children?.length && !item.disabled) append(group, item.children);
          parent.append(group);
        } else {
          const button = document.createElement("button");
          button.type = "button";
          button.disabled = Boolean(item.disabled);
          button.textContent = label;
          button.title = item.detail ?? "";
          Object.assign(button.style, {
            display: "block",
            width: "100%",
            textAlign: "left",
            padding: "5px 10px",
          });
          if (item.destructive) button.style.color = "#d55555";
          button.onclick = () => {
            selected = item.id;
            modal.close();
          };
          parent.append(button);
        }
      }
    }
    append(modal, items);
    modal.showModal();
    if (position) {
      const margin = 4;
      Object.assign(modal.style, {
        margin: 0,
        left: `${Math.max(margin, Math.min(position.x, innerWidth - modal.offsetWidth - margin))}px`,
        top: `${Math.max(margin, Math.min(position.y, innerHeight - modal.offsetHeight - margin))}px`,
      });
    }
    return new Promise((resolve) => {
      modal.addEventListener(
        "close",
        () => {
          if (contextMenu === modal) contextMenu = undefined;
          resolve(selected);
        },
        { once: true },
      );
    });
  }

  function showPairing([source, copied]) {
    const modal = dialog();
    const title = document.createElement("h2");
    const image = document.createElement("img");
    const help = document.createElement("p");
    const close = document.createElement("button");
    title.textContent = "WireGuard pairing";
    image.src = source;
    image.alt = "WireGuard pairing QR code";
    image.width = image.height = 256;
    help.textContent = copied
      ? "Pairing link copied. Code expires in five minutes."
      : "Scan to pair. Code expires in five minutes.";
    close.textContent = "Close";
    close.onclick = () => modal.close();
    modal.append(title, image, help, close);
    modal.showModal();
  }

  const previewUnavailable = async () => {
    throw new Error("Embedded browser preview is unavailable in Canicode Desktop (Tauri)");
  };

  const preview = {
    setForwardedShortcuts: previewUnavailable,
    createTab: previewUnavailable,
    closeTab: previewUnavailable,
    registerWebview: previewUnavailable,
    navigate: previewUnavailable,
    goBack: previewUnavailable,
    goForward: previewUnavailable,
    refresh: previewUnavailable,
    stopLoading: previewUnavailable,
    zoomIn: previewUnavailable,
    zoomOut: previewUnavailable,
    resetZoom: previewUnavailable,
    setZoomFactor: previewUnavailable,
    hardReload: previewUnavailable,
    setColorScheme: previewUnavailable,
    setAudioMuted: previewUnavailable,
    findInPage: previewUnavailable,
    stopFindInPage: previewUnavailable,
    setShown: previewUnavailable,
    setCaptureDrawn: previewUnavailable,
    openDevTools: previewUnavailable,
    clearCookies: previewUnavailable,
    clearCache: previewUnavailable,
    getPreviewConfig: unavailable({ partition: "", webPreferences: "", preloadUrl: null }),
    onTunnelAccessRequest: noSubscription,
    resolveTunnelAccess: previewUnavailable,
    forwardPort: previewUnavailable,
    stopPortForward: previewUnavailable,
    listPortForwards: noItems,
    sharesLoopback: async (environmentId) => environmentId === (await getHostEnvironmentId()),
    onPortForwards: noSubscription,
    listBrowserImportSources: noItems,
    importBrowserCookies: unavailable({ imported: 0, skipped: 0, skippedDomains: [] }),
    setAnnotationTheme: previewUnavailable,
    setAnnotationSendEnabled: previewUnavailable,
    annotationVoice: { onEvent: noSubscription, update: previewUnavailable },
    pickElement: previewUnavailable,
    cancelPickElement: previewUnavailable,
    captureScreenshot: async () => captureFailure("screenshot"),
    revealArtifact: previewUnavailable,
    copyArtifactToClipboard: previewUnavailable,
    readArtifact: noResult,
    pictureInPicture: { open: previewUnavailable, close: previewUnavailable },
    recording: {
      onInput: noSubscription,
      startScreencast: async () => captureFailure("recording-start"),
      stopScreencast: previewUnavailable,
      save: previewUnavailable,
    },
    onStateChange: noSubscription,
    onPointerEvent: noSubscription,
    onOpenLink: noSubscription,
    onFindResult: noSubscription,
  };

  const desktopBridge = {
    getAppBranding: constant(state.branding),
    getDatabaseMigrationProgress: noResult,
    getRelayTelemetryEnabled: constant(state.relayTelemetry),
    // WebKit and WebView2 do not give JavaScript the original path of DOM File objects.
    getPathForFile: constant(""),
    getClientPlatform: constant(state.platform),
    restartAudioService: no,
    setNotificationBadge: (badge) => invoke("set_notification_badge", { badge }),
    onNotificationBadgeClear: (listener) => subscribe("canicode:badge-clear", () => listener()),
    onTrackpadScrollBegin: noSubscription,
    onTrackpadScrollEnd: noSubscription,
    revealWindow: command("reveal_window"),
    getSystemLocale: constant(state.locale),
    getPreferredSystemLanguages: constant(Object.freeze(state.preferredLanguages)),
    getPrimaryPasteEnabled: constant(state.primaryPaste),
    getLocalEnvironmentBootstraps: () => (state.localEnabled ? state.localBootstraps.slice() : []),
    getLocalEnvironmentEnabled: () => state.localEnabled,
    setLocalEnvironmentEnabled(enabled) {
      localUpdate = localUpdate
        .catch(() => undefined)
        .then(async () => {
          state.localBootstraps = await invoke("local_bootstraps", { enabled });
          state.localEnabled = enabled;
          window.sessionStorage?.setItem("canicode:local-enabled", String(enabled));
          window.location?.reload();
        });
      return localUpdate;
    },
    getHostEnvironmentId,
    getLocalEnvironmentBearerToken: command("get_local_bearer"),
    getClientSettings: () => readSetting("client"),
    setClientSettings: (settings) => writeSetting("client", settings),
    onConnectionCatalogChanged: (listener) =>
      subscribe("canicode:reload-connections", listener, catalogReloadRegistrations),
    async getConnectionCatalog() {
      await Promise.all(catalogReloadRegistrations);
      return readSetting("connections");
    },
    async setConnectionCatalog(catalog, sshTunnelClaim, expected) {
      if (sshTunnelClaim !== undefined) return false;
      await invoke("write_setting", { setting: "connections", value: catalog, expected });
      return true;
    },
    discoverSshHosts: noItems,
    resolveSshHost: noResult,
    requestSnapShotPermissions: noop,
    getSnapShotState: unavailable({
      mode: "unavailable",
      shortcut: { kind: "both-shift-keys" },
      shortcutRegistered: false,
      shortcutMessage: null,
      message: unsupported,
    }),
    setupSnapShot: noop,
    previewSnapShotConfig: noResult,
    applySnapShotConfig: unavailable({ backupPath: null, warning: unsupported }),
    checkSnapShotShortcut: unavailable({ available: false, message: unsupported }),
    setSnapShotShortcutSuppressed: noop,
    listPendingSnapShots: noItems,
    readSnapShot: noResult,
    setSnapShotAnimationDestination: noop,
    dismissSnapShotAnimation: noop,
    acknowledgeSnapShot: noop,
    ensureSshEnvironment: noResult,
    releaseSshTunnelClaim: noop,
    disconnectSshEnvironment: noop,
    fetchSshEnvironmentDescriptor: noResult,
    bootstrapSshBearerSession: noResult,
    fetchSshSessionState: noResult,
    onSshPasswordPrompt: noSubscription,
    onSshPasswordPromptSettled: noSubscription,
    resolveSshPasswordPrompt: noop,
    getServerExposureState: command("get_server_exposure"),
    setServerExposureMode: command("get_server_exposure"),
    setTailscaleServeEnabled: command("get_server_exposure"),
    getAdvertisedEndpoints: noItems,
    getWslState: unavailable(wslState),
    setWslBackendEnabled: unavailable(wslState),
    setWslDistro: unavailable(wslState),
    setWslOnly: unavailable(wslState),
    pickFolder: (options) => invoke("pick_folder", { options }),
    toLocalBackendPath: async (backendId, path) =>
      state.platform === "win32" && backendId === "primary" ? path : null,
    pickProjectFavicon: (initialPath) => invoke("pick_favicon", { initialPath }),
    pickThemeFiles: command("pick_themes"),
    setTheme: (theme) => invoke("set_theme", { theme }),
    showContextMenu,
    receiveProviderAuthCallback: (authorizationUrl) =>
      invoke("receive_provider_callback", { authorizationUrl }),
    cancelProviderAuthCallback: (authorizationUrl) =>
      invoke("cancel_provider_callback", { authorizationUrl }),
    receiveLocalhostAuthCallback: (authorizationUrl) =>
      invoke("receive_localhost_auth_callback", { authorizationUrl }),
    cancelLocalhostAuthCallback: (authorizationUrl) =>
      invoke("cancel_localhost_auth_callback", { authorizationUrl }),
    startFileDrag: no,
    openExternal: (url) => invoke("open_external", { url }),
    readMedia,
    openSystemSettings: no,
    checkSystemPermission: no,
    probeRemoteEditors: noItems,
    async pasteAsText() {
      const text = await invoke("clipboard_text");
      if (text) document.execCommand("insertText", false, text);
    },
    onMenuAction: noSubscription,
    onSnapShotEvent: noSubscription,
    onQuitShortcut: noSubscription,
    getWindowFullscreenState: () => fullscreen,
    onWindowFullscreenStateChange(listener) {
      fullscreenListeners.add(listener);
      return () => fullscreenListeners.delete(listener);
    },
    getWindowZoomFactor: () => zoom,
    getUpdateState: unavailable(updateState),
    setUpdateChannel: unavailable(updateState),
    checkForUpdate: unavailable({ checked: false, state: updateState }),
    downloadUpdate: updateAction,
    installUpdate: updateAction,
    onUpdateState: noSubscription,
    cliCommand: { getState: cliState, install: cliState, uninstall: cliState, addToPath: cliState },
    webLinks: { setReady: webLinkEvents.setReady, onOpen: webLinkEvents.subscribe },
    appActivation: {
      setReady: activationEvents.setReady,
      complete: (response) => invoke("app_activation_complete", { response }),
      onRequest: activationEvents.subscribe,
    },
    preview,
    appleSpeech: {
      supportedLocales: noItems,
      prepare: speechUnavailable,
      transcribe: speechUnavailable,
    },
  };

  Object.defineProperties(window, {
    desktopBridge: { value: Object.freeze(desktopBridge) },
    canicodeDesktop: {
      value: Object.freeze({
        windowControlsOverlay: overlay,
        minimize: () => changeWindow("minimize"),
        toggleMaximize: () => changeWindow("toggle-maximize"),
        closeWindow: () => changeWindow("hide"),
        setFullscreen: (value) => changeWindow("fullscreen", value),
        async setZoomFactor(value) {
          await changeWindow("zoom", value);
          zoom = value;
          syncRightResizeInset();
        },
        writeClipboardText: (text) => invoke("set_clipboard_text", { text }),
        notify: (title, body) => invoke("show_notification", { title, body }),
        getWireGuardStatus: command("read_wireguard"),
        getWireGuardPairing: command("wireguard_pairing"),
        startOAuth: (expectedState, port) => invoke("start_oauth", { expectedState, port }),
        cancelOAuth: (id) => invoke("cancel_oauth", { id }),
        onOAuthCallback: (listener) => subscribe("canicode:oauth-callback", listener),
      }),
    },
  });
  if (state.windowControls) {
    window.addEventListener("DOMContentLoaded", () => installWindowControls(state.windowControls), {
      once: true,
    });
  } else {
    subscribe("canicode:fullscreen", setFullscreen);
  }
  subscribe("canicode:pairing", showPairing);
  if (!state.primaryPaste) {
    window.addEventListener(
      "mouseup",
      (event) => {
        if (event.button === 1) event.preventDefault();
      },
      true,
    );
  }
})();

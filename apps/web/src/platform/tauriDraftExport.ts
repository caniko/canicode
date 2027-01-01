// Included verbatim by Tauri, including in the recovery WebView. Keep this valid JavaScript.
void (async () => {
  if (
    window.top !== window ||
    window.opener ||
    location.protocol !== "tauri:" ||
    location.hostname !== "localhost" ||
    !("__TAURI_INTERNALS__" in window)
  ) {
    return;
  }
  const native = window.__TAURI_INTERNALS__;
  if (
    !native ||
    typeof native !== "object" ||
    !("invoke" in native) ||
    typeof native.invoke !== "function"
  ) {
    return;
  }

  async function readRuntime() {
    // Never create a database or upgrade an older profile just to inspect it.
    const open = indexedDB.open("t3code:connection-runtime");
    const opened = Promise.withResolvers();
    let absent = false;
    open.onupgradeneeded = () => {
      absent = true;
      open.transaction?.abort();
    };
    open.onerror = () => (absent ? opened.resolve(null) : opened.reject());
    open.onblocked = () => opened.reject();
    open.onsuccess = () => opened.resolve(open.result);
    if ((await opened.promise) === null) return null;

    const db = open.result;
    try {
      if (db.version !== 5) throw new Error("Unsupported connection runtime");
      const shell = db.objectStoreNames.contains("shell");
      const tx = db.transaction(shell ? ["catalog", "shell"] : ["catalog"], "readonly");
      const catalog = tx.objectStore("catalog").get("document");
      const keys = shell ? tx.objectStore("shell").getAllKeys() : null;
      const done = Promise.withResolvers();
      tx.onabort = () => done.reject();
      tx.oncomplete = () => done.resolve(null);
      await done.promise;
      const raw = catalog.result;
      if (raw !== undefined && typeof raw !== "string") throw new Error("Invalid catalog");
      // Do not send credentials, grants, SSH targets or route URLs over IPC.
      return {
        version: db.version,
        environmentIds: keys?.result ?? [],
        catalog:
          raw === undefined
            ? null
            : JSON.stringify(JSON.parse(raw), [
                "schemaVersion",
                "targets",
                "profiles",
                "disabledEnvironmentIds",
                "_tag",
                "environmentId",
                "connectionId",
                "label",
                "network",
                "learned",
              ]),
      };
    } finally {
      db.close();
    }
  }

  let snapshot = null;
  try {
    const composer = localStorage.getItem("t3code:composer-drafts:v1");
    const runtime = await readRuntime();
    snapshot = { composer, runtime };
  } catch {
    // Report failure without exposing storage contents or parser errors.
  }
  await native.invoke("export_drafts", { snapshot });
})().catch(() => console.warn("Canicode draft export failed"));

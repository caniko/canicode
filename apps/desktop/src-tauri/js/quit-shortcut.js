(() => {
  const { channel, mac } = globalThis.__CANICODE_QUIT__;
  delete globalThis.__CANICODE_QUIT__;
  // Preview frames cannot access the bridge. Forward only trusted quit gestures,
  // never keystrokes or settings, to the main document that owns confirmation.
  const main = window.top === window ? window.opener || window : window.top;
  const send = main.postMessage.bind(main);
  const modifier = mac ? "Meta" : "Control";
  let qDown = false;
  let active = false;
  function cancel() {
    if (active) send({ channel, action: "cancel" }, "*");
    active = false;
  }
  function isQ(event) {
    return (
      event.key.toLowerCase() === "q" || (event.code === "KeyQ" && !/^[a-z]$/i.test(event.key))
    );
  }
  window.addEventListener(
    "keydown",
    (event) => {
      if (!event.isTrusted) return;
      if (!isQ(event)) {
        if (event.key !== modifier) cancel();
        return;
      }
      // WebKitGTK may lose event.repeat when another key is released before Q.
      const repeated = qDown || event.repeat;
      qDown = true;
      if (
        !(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.target?.closest?.("[data-keybinding-capture]")
      ) {
        cancel();
        return;
      }
      if (repeated && !active) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!repeated) {
        active = true;
        send({ channel, action: "down" }, "*");
      }
    },
    true,
  );
  window.addEventListener(
    "keyup",
    (event) => {
      if (!event.isTrusted) return;
      if (isQ(event)) qDown = false;
      else if (event.key !== modifier) return;
      if (active) send({ channel, action: "up" }, "*");
    },
    true,
  );
  window.addEventListener("blur", () => {
    qDown = false;
    cancel();
  });
  window.addEventListener("pagehide", cancel);
})();

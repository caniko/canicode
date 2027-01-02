const load = async () => {
  const app = await import("@appJs@");
  await app.default({ module_or_path: "@appWasm@" });
  return app;
};

if (typeof document === "undefined") {
  // Register before loading the module: module worker fetches can outlast the first edit.
  const ready = load();
  self.onmessage = async ({ data }) => {
    try {
      self.postMessage((await ready).plan_worker(data));
    } catch (error) {
      self.postMessage(JSON.stringify({ error: String(error) }));
    }
  };
} else {
  window.canicodeVt = "@ghosttyVt@";
  window.canicodePty = "@ghosttyPty@";
  window.canicodeBootstrap = import.meta.url;
  window.canicodeDictate = () =>
    new Promise((resolve, reject) => {
      const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!Speech || !("processLocally" in Speech.prototype)) {
        reject(new Error("Local speech recognition is unavailable"));
        return;
      }
      const speech = new Speech();
      speech.processLocally = true;
      speech.onresult = (event) => resolve(event.results[0][0].transcript);
      speech.onerror = (event) => reject(new Error(event.error));
      speech.onend = () => resolve("");
      speech.start();
    });
  try {
    const app = await load();
    app.mount();
    document.getElementById("startup").remove();
  } catch (error) {
    document.getElementById("startup-reason").textContent =
      `Canicode could not start: ${error.message || error}`;
  }
}

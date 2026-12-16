// Only the opener receives the stream. This window owns the canvas, not the connection.
window.opener?.postMessage("canicode:preview-player-ready", "*");

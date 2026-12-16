import { ANDROID_VIDEO_OFFER, AndroidVideoCodecId } from "@t3tools/contracts/androidVideo";
import * as NodeBuffer from "node:buffer";

// Inlined into the child by the loader below. Keep this function self-contained.
export function androidEncoderCandidates(output: string, offer: string, softwareAv1: boolean) {
  const encoders = Array.from(
    output.matchAll(/--video-codec=(av1|h265|h264)\s+--video-encoder=([\w.-]+)\s+\((hw|sw)\)/g),
  );
  const candidates: Array<{ codec: string; name?: string }> = [];
  for (const codec of offer.split(",")) {
    // Qualcomm's constant-quality (.cq) encoder is for small still images, not full displays.
    const match =
      encoders.find(
        ([, id, name, kind]) => id === codec && kind === "hw" && !name!.endsWith(".cq"),
      ) ??
      (codec === "h264" || (codec === "av1" && softwareAv1)
        ? encoders.find(([, id, , kind]) => id === codec && kind === "sw")
        : undefined);
    if (match) candidates.push({ codec, name: match[2]! });
  }
  // Keep the original scrcpy default for old devices without hardware classification.
  candidates.push({ codec: "h264" });
  return candidates;
}

// expo-device-hub 0.26.1 imports serve-emu as ESM. Patch only the pinned modules in the
// child process: the npm cache is shared with older servers and must stay pristine.
type Patch = readonly [firstLine: number, remove: number, replacement: string];
const emu = "vendor/serve-emu/dist/";
const encoderName =
  "encoderName: session.meta.encoderName ?? session.diagnostics?.().grpcCapture?.encoderName ?? null,";
const patches: Record<string, { sha256: string; changes: readonly Patch[] }> = {
  "dist/server/index.mjs": {
    sha256: "db714c503eca5f622d4f9f2c39e71c098f115b640fbe798b3f6b71c4d2b623e7",
    changes: [
      [
        12079,
        11,
        `
  const {video, frameMeta} = serveEmuWebSocketOptions(url);
  try {
    await router.attachViewer(fromWsSocket(socket), {request, video, frameMeta}, url, () => socket.readyState === 1);
  } catch (error) {
    const message = String(error.message);
    const reason = /not connected|offline|no booted/i.test(message) ? "Android device offline"
      : /cooling down/i.test(message) ? "Android capture cooling down"
      : /push|copy|jar/i.test(message) ? "scrcpy server installation failed"
      : /timed out/i.test(message) ? "scrcpy startup timed out"
      : /codec|encoder|decodable/i.test(message) ? "Android video encoder failed"
      : "scrcpy capture failed to start";
    console.error("[serve-emu] " + reason);
    socket.close(1011, reason);
  }`,
      ],
    ],
  },
  [emu + "middleware.js"]: {
    sha256: "fb5b14fb26f501b2dedd36a7c8d954e159b7188f4f4dd0bab22bf60f4d54dfdd",
    changes: [
      [180, 0, 'videoCodecs: opts.videoCodecs ?? "h264",'],
      [233, 0, "videoCodecs: streamEncoderSettings.videoCodecs,"],
      [336, 1, encoderName],
      [
        442,
        1,
        `out.writeUInt16BE(${JSON.stringify(AndroidVideoCodecId)}[session.meta.codecId], 6);`,
      ],
      [847, 0, "videoCodecs: settings.videoCodecs,"],
      [
        875,
        1,
        "if (previousSettings.videoCodecs === nextSettings.videoCodecs && streamEncoderSettingsEqual(previousSettings, nextSettings)) {",
      ],
      [1026, 1, encoderName],
      [1827, 0, 'videoCodecs: meta.videoCodecs ?? "h264",'],
      [
        1923,
        1,
        "getEncoderName: () => session.meta.encoderName ?? session.diagnostics?.().grpcCapture?.encoderName ?? null,",
      ],
      // A serial has one capture. A late viewer may narrow it; reuse the hub's serialized
      // settings transaction (including rollback and video-session notification).
      [
        1925,
        0,
        `
        async negotiate(videoCodecs) {
            if (session.mode !== "scrcpy" || streamSettings.transport === "webrtc" || recorder?.active) return;
            // A WebRTC offer or established peer holds the capture at H.264.
            if (webRtcPublisherTask || webRtcPublisher?.pendingSessionId || webRtcPublisher?.peers.size) return;
            const viewers = Array.from(clients).filter(c => c.video);
            const common = videoCodecs.split(",").filter(codec => viewers.every(c => c.videoCodecs.split(",").includes(codec)));
            await updateStreamEncoderSettings({videoCodecs: common.join(",")});
        },`,
      ],
      [2138, 0, "videoCodecs: encoderSettings?.videoCodecs,"],
      [2163, 1, "const getAppUnqueued = (serial, parentSignal, videoCodecs)=>{"],
      [
        2182,
        1,
        `const settings = videoCodecs
                ? {videoCodecs, maxDimension: defaults.maxSize, h264Bitrate: defaults.bitRate, h264Fps: defaults.maxFps}
                : undefined;
            // AEMU's screenshot feed can keep the original geometry after rotation.
            // Prefer scrcpy but retain host-side capture if the AVD cannot run it.
            const preferScrcpy = isEmulatorSerial(serial) && !streamModeOverrides.has(serial)
                && defaults.streamMode === "grpc-screenshot";
            let created;
            try {
                created = await createConfiguredApp(serial, preferScrcpy ? "scrcpy" : undefined, parentSignal, undefined, settings);
            } catch (error) {
                if (!preferScrcpy || parentSignal?.aborted || stopped || stoppingSerials.has(serial)) throw error;
                console.warn("[serve-emu] Android emulator capture failed; using host H.264");
                created = await createConfiguredApp(serial, "grpc-screenshot", parentSignal, undefined, settings);
            }`,
      ],
      // The transport probe must not start a default H.264 encoder before the WS offer.
      [
        2489,
        0,
        `if (req.method === "GET" && url.pathname === "/api" && url.searchParams.get("${ANDROID_VIDEO_OFFER}") === "probe" && defaults.streamSettings?.transport !== "webrtc") {
          return Response.json({stream: {transport: "websocket"}}, {headers: {"Cache-Control": "no-store"}});
        }`,
      ],
      [2796, 0, "videoCodecs: opts.videoCodecs,"],
      [
        2841,
        0,
        `
        async attachViewer(socket, meta, url, connected) {
            const serial = await resolveSerial(url.searchParams.get("device"));
            const offered = (url.searchParams.get("${ANDROID_VIDEO_OFFER}") ?? "").split(",");
            const videoCodecs = meta.video && meta.frameMeta && defaults.streamSettings?.transport !== "webrtc"
                ? ["av1", "h265", "h264"].filter(codec => codec === "h264" || offered.includes(codec)).join(",") : "h264";
            await enqueueStreamModeOperation(serial, async signal => {
                const app = await getAppUnqueued(serial, signal, videoCodecs);
                if (!connected()) return;
                if (meta.video) await app.negotiate(videoCodecs);
                if (connected()) attachWebSocket(socket, {...meta, serial, videoCodecs});
            });
        },`,
      ],
    ],
  },
  [emu + "scrcpy.js"]: {
    sha256: "7517679c3e0972c8d701f760382fd97d2f1ad01f7bd467f225cb511d94b36932",
    changes: [
      // Probe the same jar and serial that will encode. Never pass a browser-supplied
      // encoder name to adb shell, or let MediaCodec pick a software AV1 implementation.
      [
        683,
        0,
        String.raw`
        let selected;
        if (video && opts.candidates) {
            if (!opts.candidates.length) {
                let output = "";
                try {
                    output = await runAdbChecked(runtime, serial, ["shell", "CLASSPATH=" + jarPaths.working,
                        "app_process", "/", "com.genymobile.scrcpy.Server", SCRCPY_VERSION,
                        "list_encoders=true", "cleanup=false"], 3000, startupController.signal);
                } catch (error) {
                    if (startupController.signal.aborted) throw error;
                    console.warn("[serve-emu] Encoder probe failed; using H.264");
                }
                opts.candidates.push(...(${androidEncoderCandidates.toString()})(
                    output, opts.videoCodecs, process.env.CANICODE_ANDROID_SOFTWARE_AV1 === "1"));
            }
            selected = opts.candidates.shift();
        }
        const videoCodec = selected?.codec ?? "h264";`,
      ],
      [
        705,
        0,
        `...selected?.name ? ["video_codec=" + videoCodec, "video_encoder=" + selected.name] : [],`,
      ],
      [
        760,
        5,
        `if (preamble.codecName !== videoCodec) throw new Error("Unexpected scrcpy video codec: " + preamble.codecName);`,
      ],
      [772, 0, "encoderName: selected?.name,"],
    ],
  },
  [emu + "stream-session.js"]: {
    sha256: "841e09ac522d72034a9e9c9ce63dd259375d917573a08fc01fdc75edbe6c9d6a",
    changes: [
      [
        27,
        1,
        `
    const candidates = [];
    do {
        const remaining = candidates.length;
        try {
            const raw = await startScrcpy({...scrcpyOptions, candidates});
            const session = await prepareDecodableScrcpySession(raw, options.signal, raw.meta.encoderName ? 3000 : undefined);
            console.info("[serve-emu] Video " + raw.meta.codecId + " " + (raw.meta.encoderName ?? "default"));
            return session;
        } catch (error) {
            if (options.signal?.aborted || !candidates.length || remaining === candidates.length) throw error;
            console.warn("[serve-emu] Encoder startup failed; trying " + candidates[0].codec);
        }
    } while (candidates.length);`,
      ],
      [33, 1, "const gate = new H264StartupGate(raw.meta.codecId);"],
      [
        45,
        1,
        'throw new Error("scrcpy stream ended before producing decodable " + raw.meta.codecId);',
      ],
    ],
  },
  [emu + "h264-readiness.js"]: {
    sha256: "0444c631e60653c22cfe84cbc0938775971b25a29ae3389dce6bdec2324481cd",
    changes: [
      [22, 1, 'constructor(codec = "h264"){ this.codec = codec;'],
      [35, 1, 'if (this.codec === "h264" && frame.isConfig) {'],
      [
        41,
        1,
        'if (this.#sawKeyFrame && (this.codec !== "h264" || (this.#sawSps && this.#sawPps))) {',
      ],
      [61, 1, 'this.fail(new Error("timed out waiting for decodable " + this.codec));'],
    ],
  },
};

const loader = `
import { createHash } from "node:crypto";
const patches = ${JSON.stringify(patches)};
function apply(url, result) {
  if (!url.includes("/node_modules/expo-device-hub/")) return result;
  const name = url.split("/node_modules/expo-device-hub/")[1];
  const patch = patches[name];
  if (!patch) return result;
  if (createHash("sha256").update(result.source).digest("hex") !== patch.sha256)
    throw new Error("Unexpected expo-device-hub 0.26.1 module: " + name);
  const lines = Buffer.from(result.source).toString().split("\\n");
  for (const [line, count, text] of patch.changes.toReversed()) lines.splice(line - 1, count, text);
  return {...result, source: lines.join("\\n")};
}`;
const preload = `
// registerHooks arrived in Node 22.15; SSH device hosts can still run 22.12.
import * as Module from "node:module";
${loader}
if (Module.registerHooks) {
  Module.registerHooks({load(url, context, next) { return apply(url, next(url, context)); }});
} else {
  const source = 'import {createHash} from "node:crypto"; const patches=' + JSON.stringify(patches) + ';' +
    apply.toString() + "export async function load(url, context, next) { return apply(url, await next(url, context)); }";
  Module.register("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
}`;
export const deviceHubVideoPreload = `data:text/javascript;base64,${NodeBuffer.Buffer.from(preload).toString("base64")}`;

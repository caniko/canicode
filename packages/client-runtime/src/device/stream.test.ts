import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { scanAv1Unit } from "./androidVideo.ts";

import {
  createDeviceStreamClient,
  AvccDemuxer,
  avcCodecString,
  parseSemuPacket,
  scanAccessUnit,
} from "./stream.ts";

const envelope = (tag: number, payload: number[]) => {
  const length = 1 + payload.length;
  return [
    (length >>> 24) & 0xff,
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
    tag,
    ...payload,
  ];
};

describe("AvccDemuxer", () => {
  it("reassembles envelopes split across reads", () => {
    const demuxer = new AvccDemuxer();
    const bytes = new Uint8Array([
      ...envelope(1, [1, 0x64, 0x00, 0x1f]),
      ...envelope(2, [9, 9, 9]),
      ...envelope(0x7f, [0]),
      ...envelope(3, [4]),
    ]);
    const first = demuxer.push(bytes.subarray(0, 7));
    const rest = demuxer.push(bytes.subarray(7));
    const chunks = [...first, ...rest];
    expect(chunks.map((chunk) => chunk.type)).toEqual(["description", "keyframe", "delta"]);
    expect(Array.from(chunks[0]!.payload)).toEqual([1, 0x64, 0x00, 0x1f]);
    expect(Array.from(chunks[1]!.payload)).toEqual([9, 9, 9]);
  });
});

describe("native device stream transport", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup(platform: "ios" | "android") {
    vi.useFakeTimers();
    vi.stubGlobal("VideoDecoder", vi.fn());
    vi.stubGlobal("EncodedVideoChunk", vi.fn());
    let resolveOpened!: (socket: FakeSocket) => void;
    const waitForSocket = () =>
      new Promise<FakeSocket>((resolve) => {
        resolveOpened = resolve;
      });
    const opened = waitForSocket();
    class FakeSocket {
      static OPEN = 1;
      readyState = 1;
      binaryType = "";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      readonly url: string;
      constructor(url: string) {
        this.url = url;
        resolveOpened(this);
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    const fetch = vi.fn(() => Promise.resolve(Response.json({})));
    vi.stubGlobal("fetch", fetch);
    const events = {
      onStatus: vi.fn(),
      onScreen: vi.fn(),
      onUnauthorized: vi.fn(),
      onMjpegFallback: vi.fn(),
      onInputConnected: vi.fn(),
    };
    const client = createDeviceStreamClient(
      {
        platform,
        deviceId: "test device",
        preferMjpeg: platform === "ios",
        access: {
          httpBase: "https://environment.test/api/device-hub",
          wsBase: "wss://environment.test/api/device-hub",
          credentials: false,
          query: { wsTicket: "stream-ticket", hostId: "ssh-host" },
        },
      },
      { getContext: () => null } as unknown as HTMLCanvasElement,
      events,
    );
    return { client, opened, waitForSocket, events, fetch };
  }

  it("renews an expired Android ticket when the HTTP upgrade is rejected instead of retrying it forever", async () => {
    const { client, opened, events } = setup("android");
    client.start();
    const socket = await opened;
    socket.onclose?.({ code: 1006, reason: "" });
    expect(events.onUnauthorized).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    client.stop();
  });

  it.each(["ios", "android"] as const)(
    "does not renew credentials or reconnect a stopped %s stream",
    async (platform) => {
      const { client, opened, events } = setup(platform);
      client.start();
      const socket = await opened;
      events.onInputConnected.mockClear();
      client.stop();
      socket.onclose?.({ code: 1006, reason: "" });
      expect(events.onUnauthorized).not.toHaveBeenCalled();
      expect(events.onInputConnected).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("iOS keypad protocol", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("encodes keypad presses and releases as HID key packets", async () => {
    const packets: Uint8Array[] = [];
    let opened!: (socket: Socket) => void;
    const connected = new Promise<Socket>((resolve) => {
      opened = resolve;
    });
    class Socket {
      static OPEN = 1;
      readyState = 1;
      binaryType = "";
      onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
      constructor() {
        opened(this);
      }
      send(packet: Uint8Array) {
        packets.push(packet);
      }
      close() {}
    }
    vi.stubGlobal("WebSocket", Socket);
    vi.stubGlobal("fetch", async () => new Response("frame"));
    const client = createDeviceStreamClient(
      {
        platform: "ios",
        deviceId: "keypad-device",
        preferMjpeg: true,
        access: {
          httpBase: "https://device.test",
          wsBase: "wss://device.test",
          credentials: false,
          query: {},
        },
      },
      { getContext: () => null } as unknown as HTMLCanvasElement,
      {
        onStatus() {},
        onScreen() {},
        onUnauthorized() {},
        onMjpegFallback() {},
        onInputConnected() {},
      },
    );
    try {
      client.start();
      const socket = await connected;
      socket.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      const keys = [
        ["NumpadDivide", 0x54],
        ["NumpadMultiply", 0x55],
        ["NumpadSubtract", 0x56],
        ["NumpadAdd", 0x57],
        ["NumpadEnter", 0x58],
        ["Numpad1", 0x59],
        ["Numpad2", 0x5a],
        ["Numpad3", 0x5b],
        ["Numpad4", 0x5c],
        ["Numpad5", 0x5d],
        ["Numpad6", 0x5e],
        ["Numpad7", 0x5f],
        ["Numpad8", 0x60],
        ["Numpad9", 0x61],
        ["Numpad0", 0x62],
        ["NumpadDecimal", 0x63],
        ["NumpadEqual", 0x67],
        ["Digit1", 0x1e],
        ["Enter", 0x28],
      ] as const;
      for (const [code] of keys) {
        for (const phase of ["down", "up"] as const) {
          client.sendKey({ code } as KeyboardEvent, phase);
        }
      }
      const decoder = new TextDecoder();
      expect(
        packets.map((packet) => [packet[0], JSON.parse(decoder.decode(packet.subarray(1)))]),
      ).toEqual(
        keys.flatMap(([, usage]) => [
          [0x06, { type: "down", usage }],
          [0x06, { type: "up", usage }],
        ]),
      );
    } finally {
      client.stop();
    }
  });
});

// Scrcpy 4.0 sequence headers from a Tensor G5 and Snapdragon 865.
const av1Key = Uint8Array.fromHex("12000a170400000004000000f30000084d47d3fc42181010101140320110");
const hevcKey = Uint8Array.fromHex("00000001420101016000000300b000000300000300780000012601af");
// libaom 64x64 Main 10, level 2.0. Unlike the preflight probe, this requires 10-bit decode.
const av1Main10 = Uint8Array.fromHex(
  "12000a0a00000002afff9b5f380832141000c00000028000000a0576a4d62f1ffa1e3cd8",
);
function semu(codec: number, data: Uint8Array) {
  return Uint8Array.of(0x53, 0x45, 0x4d, 0x55, 1, 1, 0, codec, 0, 0, 0, 0, 0, 0, 0, 42, ...data)
    .buffer;
}

describe("serve-emu frames", () => {
  it("reads AV1 timing and operating points, extended OBUs, and frame headers", () => {
    expect(scanAv1Unit(av1Key)).toEqual({ codec: "av01.0.08M.08", isKey: true });
    expect(scanAv1Unit(av1Main10)).toEqual({ codec: "av01.0.00M.10", isKey: true });
    expect(scanAv1Unit(Uint8Array.of(0x1e, 0, 0x81, 0, 0x30)).isKey).toBe(false);
    expect(scanAv1Unit(Uint8Array.of(0x1a, 1, 0x80)).isKey).toBe(false);
    expect(() => scanAv1Unit(av1Key.subarray(0, 12))).toThrow(/Truncated/);
    expect(() => scanAv1Unit(Uint8Array.of(0x0a, 0x80))).toThrow(/size/);
  });

  it("strips the SEMU header and reads the keyframe flag and timestamp", () => {
    const buffer = new ArrayBuffer(16 + 3);
    const view = new DataView(buffer);
    view.setUint32(0, 0x53454d55);
    view.setUint8(4, 1);
    view.setUint8(5, 1);
    view.setBigUint64(8, 123456n);
    new Uint8Array(buffer).set([7, 8, 9], 16);
    const packet = parseSemuPacket(buffer);
    expect(packet.isKey).toBe(true);
    expect(packet.timestamp).toBe(123456);
    expect(Array.from(packet.data)).toEqual([7, 8, 9]);
  });

  it("finds the SPS and IDR NAL units in an Annex-B access unit", () => {
    const unit = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 1, 0x65, 0xaa]);
    const scanned = scanAccessUnit(unit);
    expect(scanned.isKey).toBe(true);
    expect(scanned.sps && avcCodecString(scanned.sps)).toBe("avc1.64001f");
    expect(scanAccessUnit(new Uint8Array([0, 0, 1, 0x41, 0x00])).isKey).toBe(false);
  });
});

class MjpegImage extends EventTarget {
  naturalWidth = 0;
  naturalHeight = 0;
  src = "";
  removeAttribute(name: string) {
    if (name === "src") {
      this.src = "";
      this.naturalWidth = 0;
      this.naturalHeight = 0;
    }
  }
}

function recoveryFixture(options: { serveSimOnly?: boolean; preferAvcc?: boolean } = {}) {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    binaryType = "";
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: ArrayBuffer | string }) => void) | null = null;
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    send = vi.fn();
    close = vi.fn();
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  const decoders: Decoder[] = [];
  class Decoder {
    static isConfigSupported = vi.fn(async (_config: VideoDecoderConfig) => ({ supported: true }));
    state = "unconfigured";
    decodeQueueSize = 0;
    configure() {
      this.state = "configured";
    }
    reset = vi.fn(() => {
      this.state = "unconfigured";
      this.decodeQueueSize = 0;
    });
    close() {
      this.state = "closed";
    }
    decode = vi.fn();
    readonly callbacks: VideoDecoderInit;
    constructor(callbacks: VideoDecoderInit) {
      this.callbacks = callbacks;
      decoders.push(this);
    }
  }
  vi.stubGlobal("VideoDecoder", Decoder);
  const chunks = vi.fn();
  vi.stubGlobal("EncodedVideoChunk", chunks);
  const videoBodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const signals: AbortSignal[] = [];
  const fetch = vi.fn((url: string, init: RequestInit) => {
    const signal = init.signal!;
    signals.push(signal);
    if (url.includes("/api?")) return Promise.resolve(Response.json({}));
    if (!url.includes("stream.avcc")) return Promise.resolve(new Response("prime"));
    return Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(body) {
            videoBodies.push(body);
            signal.addEventListener("abort", () => body.error(new Error("aborted")), {
              once: true,
            });
          },
        }),
      ),
    );
  });
  vi.stubGlobal("fetch", fetch);
  const events = {
    onStatus: vi.fn(),
    onScreen: vi.fn(),
    onUnauthorized: vi.fn(),
    onMjpegFallback: vi.fn(),
    onInputConnected: vi.fn(),
  };
  const drawImage = vi.fn();
  const image = new MjpegImage();
  const client = createDeviceStreamClient(
    {
      platform: "android",
      ...options,
      deviceId: "test-device",
      access: {
        httpBase: "https://test/api/device-hub",
        wsBase: "wss://test/api/device-hub",
        credentials: true,
        query: {},
      },
    },
    { getContext: () => ({ drawImage }) } as unknown as HTMLCanvasElement,
    events,
  );
  client.setMjpegImage(image as unknown as HTMLImageElement);
  const imageReady = () => {
    image.naturalWidth = 400;
    image.naturalHeight = 800;
    image.dispatchEvent(new Event("load"));
  };
  const decodedFrame = (index = decoders.length - 1) => {
    const close = vi.fn();
    decoders[index]!.callbacks.output({
      displayWidth: 400,
      displayHeight: 800,
      close,
    } as unknown as VideoFrame);
    return close;
  };
  const sps = [0x67, 0x64, 0, 0x1f];
  const pps = [0x68, 0xee];
  const idr = [0x65, 0xaa];
  const keyframe = Uint8Array.of(0, 0, 0, 1, ...sps, 0, 0, 0, 1, ...pps, 0, 0, 1, ...idr).buffer;
  return {
    client,
    events,
    image,
    imageReady,
    sockets,
    signals,
    fetch,
    videoBodies,
    decoders,
    Decoder,
    drawImage,
    decodedFrame,
    keyframe,
    sps,
    pps,
    idr,
    chunks,
  };
}

describe("shared device stream readiness and recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("offers only supported hardware profiles, keeping H.264 as the portable fallback", async () => {
    const { client, sockets, Decoder } = recoveryFixture();
    Decoder.isConfigSupported.mockImplementation(async (config) => ({
      supported:
        config.codec.startsWith("hvc1") && config.hardwareAcceleration === "prefer-hardware",
    }));
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(new URL(sockets[0]!.url).searchParams.get("video-codecs")).toBe("h265,h264");
    client.stop();
  });

  it("keeps AV1 OBUs in-band, skips AVC replay, and renegotiates HEVC then AVC after actual decode failures", async () => {
    const { client, sockets, Decoder, decoders, chunks, keyframe } = recoveryFixture({
      preferAvcc: true,
    });
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets[0]!.url).toContain("video-codecs=av1,h265,h264");
    sockets[0]!.onmessage?.({ data: semu(2, Uint8Array.of(0x81, 8, 12, 0, ...av1Key)) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(Decoder.isConfigSupported).toHaveBeenLastCalledWith({
      codec: "av01.0.08M.08",
      optimizeForLatency: true,
      hardwareAcceleration: "prefer-hardware",
    });
    expect(chunks).toHaveBeenCalledExactlyOnceWith({ data: av1Key, type: "key", timestamp: 42 });
    expect(decoders[0]!.decode).toHaveBeenCalledOnce();
    decoders[0]!.callbacks.error(new DOMException("AV1 negotiation failed"));
    expect(sockets[1]!.url).toContain("video-codecs=h265,h264");
    sockets[1]!.onmessage?.({ data: semu(1, hevcKey) });
    await vi.advanceTimersByTimeAsync(0);
    expect(Decoder.isConfigSupported).toHaveBeenLastCalledWith(
      expect.objectContaining({ codec: "hvc1.1.6.L120.B0" }),
    );
    expect(chunks).toHaveBeenLastCalledWith({ data: hevcKey, type: "key", timestamp: 42 });
    decoders[1]!.callbacks.error(new DOMException("HEVC failed"));
    expect(sockets[2]!.url).toContain("video-codecs=h264");
    sockets[2]!.onmessage?.({ data: keyframe });
    await vi.advanceTimersByTimeAsync(0);
    expect(Decoder.isConfigSupported).toHaveBeenLastCalledWith(
      expect.objectContaining({ codec: "avc1.64001f", description: expect.any(Uint8Array) }),
    );
    client.stop();
  });

  it("keeps the hub diagnostic across retries without extending the startup deadline", async () => {
    const { client, fetch, events, sockets } = recoveryFixture();
    fetch.mockImplementation(async () =>
      Response.json({ error: "scrcpy startup timed out" }, { status: 503 }),
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(events.onStatus).toHaveBeenLastCalledWith("connecting", "scrcpy startup timed out");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(events.onStatus).toHaveBeenLastCalledWith("error", "scrcpy startup timed out");
    expect(sockets).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reconnects after a transient hub outage and waits for attachment before allowing input", async () => {
    const { client, sockets, events, fetch, keyframe } = recoveryFixture();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    fetch.mockResolvedValueOnce(new Response("Device hub is not running", { status: 503 }));
    sockets[0]!.onclose?.({ code: 1001, reason: "going away" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.onStatus).toHaveBeenLastCalledWith("connecting", "Device hub: HTTP 503");
    await vi.advanceTimersByTimeAsync(1_000);
    const next = sockets[1]!;
    next.onopen?.();
    expect(events.onInputConnected).not.toHaveBeenCalledWith(true);
    next.onmessage?.({ data: keyframe });
    expect(events.onInputConnected).toHaveBeenLastCalledWith(true);
    client.stop();
  });

  it("reports capture rejection during fallback instead of the previous decoder error", async () => {
    const { client, sockets, events, decoders } = recoveryFixture();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.onmessage?.({ data: semu(2, av1Key) });
    await vi.advanceTimersByTimeAsync(0);
    decoders[0]!.callbacks.error(new DOMException("AV1 negotiation failed"));
    sockets[1]!.onclose?.({ code: 1011, reason: "Android device offline" });
    expect(events.onStatus).toHaveBeenLastCalledWith("error", "Android device offline");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("remembers a rejected AV1 profile across reconnects but probes again on a fresh start", async () => {
    const { client, sockets, Decoder, chunks, decodedFrame, events } = recoveryFixture();
    Decoder.isConfigSupported.mockImplementation(async ({ codec }) => ({
      supported: codec !== "av01.0.00M.10",
    }));
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.onmessage?.({ data: semu(2, av1Main10) });
    await vi.advanceTimersByTimeAsync(0);
    expect(chunks).not.toHaveBeenCalled();
    expect(sockets[1]!.url).toContain("video-codecs=h265,h264");
    sockets[1]!.onmessage?.({ data: semu(1, hevcKey) });
    await vi.advanceTimersByTimeAsync(0);
    decodedFrame();
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    sockets[1]!.onclose?.({ code: 1001, reason: "going away" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets[2]!.url).toContain("video-codecs=h265,h264");
    client.stop();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets[3]!.url).toContain("video-codecs=av1,h265,h264");
    client.stop();
  });

  it("discards stale frames and decoder errors when a shared capture changes codecs", async () => {
    const {
      client,
      sockets,
      decoders,
      decodedFrame,
      drawImage,
      events,
      chunks,
      keyframe,
      sps,
      pps,
      idr,
    } = recoveryFixture({ preferAvcc: true });
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const ws = sockets[0]!;
    ws.onmessage?.({ data: semu(2, av1Key) });
    await vi.advanceTimersByTimeAsync(0);
    ws.onmessage?.({ data: '{"type":"video-session"}' });
    ws.onmessage?.({ data: semu(1, hevcKey) });
    await vi.advanceTimersByTimeAsync(0);
    expect(decodedFrame(0)).toHaveBeenCalledOnce();
    decoders[0]!.callbacks.error(new DOMException("retired AV1 decoder"));
    expect(drawImage).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    decodedFrame(1);
    expect(drawImage).toHaveBeenCalledOnce();
    ws.onmessage?.({ data: semu(0, new Uint8Array(keyframe)) });
    await vi.advanceTimersByTimeAsync(0);
    expect(chunks).toHaveBeenLastCalledWith({
      type: "key",
      timestamp: 42,
      data: Uint8Array.of(0, 0, 0, 4, ...sps, 0, 0, 0, 2, ...pps, 0, 0, 0, 2, ...idr),
    });
    decodedFrame(2);
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    expect(drawImage).toHaveBeenCalledTimes(2);
    client.stop();
  });

  it("falls back on a truncated AV1 header and a stalled HEVC decoder without resetting the phone", async () => {
    const { client, sockets, events, decodedFrame, keyframe } = recoveryFixture();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.onmessage?.({ data: semu(2, av1Key.subarray(0, 12)) });
    expect(events.onStatus).toHaveBeenLastCalledWith(
      "connecting",
      expect.stringContaining("Truncated AV1"),
    );
    sockets[1]!.onmessage?.({ data: semu(1, hevcKey) });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sockets[2]!.url).toContain("video-codecs=h264");
    sockets[2]!.onmessage?.({ data: keyframe });
    await vi.advanceTimersByTimeAsync(0);
    decodedFrame();
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    for (const ws of sockets) expect(ws.send).not.toHaveBeenCalled();
    client.stop();
  });

  it("plays the first Android keyframe and queued deltas without resetting the encoder", async () => {
    const { client, sockets, keyframe, chunks, decoders } = recoveryFixture();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const ws = sockets[0]!;
    ws.onmessage?.({ data: keyframe });
    ws.onmessage?.({ data: Uint8Array.of(0, 0, 1, 0x41, 1).buffer });
    await vi.advanceTimersByTimeAsync(0);
    expect(decoders[0]!.decode).toHaveBeenCalledTimes(2);
    expect(chunks).toHaveBeenNthCalledWith(1, {
      type: "key",
      timestamp: 0,
      data: new Uint8Array(keyframe),
    });
    expect(chunks).toHaveBeenNthCalledWith(2, expect.objectContaining({ type: "delta" }));
    expect(ws.send).not.toHaveBeenCalled();
    client.stop();
  });

  it("reframes mixed Annex-B start codes for VA decode and drops pre-rotation frames", async () => {
    const { client, sockets, keyframe, Decoder, chunks, pps, idr } = recoveryFixture({
      preferAvcc: true,
    });
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const ws = sockets[0]!;
    ws.onmessage?.({ data: keyframe });
    ws.onmessage?.({ data: '{"type":"video-session"}' });
    ws.onmessage?.({ data: Uint8Array.of(0, 0, 1, 0x41, 1).buffer });
    const sps = [0x67, 0x42, 0, 0x1f];
    const rotated = new Uint8Array(keyframe.slice(0));
    rotated.set(sps, 4);
    ws.onmessage?.({ data: rotated.buffer });
    await vi.advanceTimersByTimeAsync(0);
    expect(Decoder.isConfigSupported).toHaveBeenLastCalledWith({
      codec: "avc1.42001f",
      optimizeForLatency: true,
      description: Uint8Array.of(1, 0x42, 0, 0x1f, 255, 225, 0, 4, ...sps, 1, 0, 2, ...pps),
    });
    expect(chunks).toHaveBeenCalledExactlyOnceWith({
      type: "key",
      timestamp: 0,
      data: Uint8Array.of(0, 0, 0, 4, ...sps, 0, 0, 0, 2, ...pps, 0, 0, 0, 2, ...idr),
    });
    const delta = new Uint8Array(22);
    delta.set([0x53, 0x45, 0x4d, 0x55, 1]);
    new DataView(delta.buffer).setBigUint64(8, 999n);
    delta.set([0, 0, 0, 1, 0x41, 0xab], 16);
    ws.onmessage?.({ data: delta.buffer });
    expect(chunks).toHaveBeenLastCalledWith({
      type: "delta",
      timestamp: 999,
      data: Uint8Array.of(0, 0, 0, 2, 0x41, 0xab),
    });
    expect(ws.send).not.toHaveBeenCalled();
    client.stop();
  });

  it("releases a lone buffered VA picture without asking an idle phone to encode again", async () => {
    const { client, sockets, keyframe, decoders } = recoveryFixture({ preferAvcc: true });
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const ws = sockets[0]!;
    ws.onmessage?.({ data: keyframe });
    await vi.advanceTimersByTimeAsync(1_000);
    const { decode } = decoders[0]!;
    expect(decode).toHaveBeenCalledTimes(2);
    expect(decode.mock.calls[1]![0]).toBe(decode.mock.calls[0]![0]);
    expect(ws.send).not.toHaveBeenCalled();
    client.stop();
  });

  it("requests one fresh keyframe instead of playing deltas across a startup gap", async () => {
    const { client, sockets, keyframe, chunks } = recoveryFixture();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const ws = sockets[0]!;
    ws.onmessage?.({ data: keyframe });
    const delta = Uint8Array.of(0, 0, 1, 0x41, 1).buffer;
    for (let i = 0; i < 20; i++) ws.onmessage?.({ data: delta });
    await vi.advanceTimersByTimeAsync(0);
    ws.onmessage?.({ data: delta });
    expect(chunks).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledExactlyOnceWith('{"type":"reset-video","ack":false}');
    ws.onmessage?.({ data: keyframe });
    expect(chunks).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "key" }));
    client.stop();
  });

  it("requests a new keyframe if recovery overflow discards the requested one", async () => {
    const { client, sockets, keyframe, decoders } = recoveryFixture();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const ws = sockets[0]!;
    ws.onmessage?.({ data: keyframe });
    await vi.advanceTimersByTimeAsync(0);
    decoders[0]!.callbacks.error(new DOMException("decode interrupted"));
    ws.onmessage?.({ data: keyframe });
    for (let i = 0; i < 10; i++) ws.onmessage?.({ data: Uint8Array.of(0, 0, 1, 0x41, i).buffer });
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.send).toHaveBeenCalledTimes(2);
    ws.onmessage?.({ data: keyframe });
    expect(decoders[1]!.decode).toHaveBeenCalledOnce();
    client.stop();
  });

  it("ignores in-flight deltas while the phone recovers from a decoder error", async () => {
    const { client, sockets, keyframe, decoders } = recoveryFixture();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const ws = sockets[0]!;
    ws.onmessage?.({ data: keyframe });
    await vi.advanceTimersByTimeAsync(0);
    decoders[0]!.callbacks.error(new DOMException("decode interrupted"));
    for (let i = 0; i < 3; i++) ws.onmessage?.({ data: Uint8Array.of(0, 0, 1, 0x41, i).buffer });
    ws.onmessage?.({ data: keyframe });
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.send).toHaveBeenCalledExactlyOnceWith('{"type":"reset-video","ack":false}');
    expect(decoders[1]!.decode).toHaveBeenCalledOnce();
    decoders[1]!.callbacks.error(new DOMException("H.264 output failed"));
    expect(ws.send).toHaveBeenCalledOnce();
    client.stop();
  });

  it("streams and drives a serve-sim-only Android device over serve-sim's AVCC and input socket", async () => {
    const { client, events, fetch, sockets, videoBodies, decoders } = recoveryFixture({
      serveSimOnly: true,
    });
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    // No MJPEG priming: Simlock serves only the AVCC stream and the input socket.
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://test/api/device-hub/vendor/serve-sim/helper/test-device/stream.avcc",
    ]);
    expect(sockets.map((socket) => socket.url)).toEqual([
      "wss://test/api/device-hub/vendor/serve-sim/helper/ws?device=test-device",
    ]);
    // Simlock adds meta (5), keep-alive (6), and lease-end (7) frames to serve-sim's envelopes.
    videoBodies[0]!.enqueue(
      new Uint8Array([
        ...envelope(5, [0x7b, 0x7d]),
        ...envelope(1, [1, 0x64, 0, 0x1f]),
        ...envelope(6, []),
        ...envelope(2, [2]),
        ...envelope(7, [0x7b, 0x7d]),
      ]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(decoders[0]!.decode).toHaveBeenCalledOnce();

    const input = sockets[0]!;
    input.onmessage?.({ data: Uint8Array.of(0x83).buffer });
    input.onmessage?.({
      data: new Uint8Array([
        0x82,
        ...new TextEncoder().encode('{"width":1080,"height":2400,"orientation":"portrait"}'),
      ]).buffer,
    });
    expect(events.onInputConnected).toHaveBeenLastCalledWith(true, undefined);
    client.sendTouch("begin", 0.25, 0.5);
    client.pressButton("back");
    const sent = input.send.mock.calls.map(([payload]) => {
      const bytes = payload as Uint8Array;
      return [bytes[0], JSON.parse(new TextDecoder().decode(bytes.subarray(1)))];
    });
    expect(sent).toEqual([
      [0x03, { type: "begin", x: 0.25, y: 0.5 }],
      [0x04, { button: "back" }],
    ]);
    client.stop();
  });
});

describe("WebRTC device streams", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup(
    platform: "ios" | "android" = "android",
    stream: unknown = { transport: "webrtc" },
  ) {
    vi.useFakeTimers();
    // The iOS cases model an Android WebView on a plain-http origin: no WebCodecs.
    expect("VideoDecoder" in globalThis).toBe(false);
    const sockets: Socket[] = [];
    class Socket {
      static OPEN = 1;
      readyState = 1;
      binaryType = "";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      readonly url: string;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
    }
    const videos: Video[] = [];
    class Video {
      muted = false;
      playsInline = false;
      style = { cssText: "" };
      srcObject: unknown = null;
      videoWidth = 400;
      videoHeight = 800;
      setAttribute = vi.fn();
      remove = vi.fn();
      play = vi.fn(async () => {});
      callback: (() => void) | null = null;
      requestVideoFrameCallback(callback: () => void) {
        this.callback = callback;
        return 0;
      }
      constructor() {
        videos.push(this);
      }
    }
    const peers: Peer[] = [];
    class Peer {
      iceGatheringState = "complete";
      connectionState = "connected";
      localDescription = { type: "offer", sdp: "offer-sdp" };
      ontrack: ((event: { streams: unknown[]; track: unknown }) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      close = vi.fn();
      createOffer = vi.fn(async () => this.localDescription);
      setLocalDescription = vi.fn(async () => {});
      setRemoteDescription = vi.fn(async () => {});
      addTransceiver = vi.fn(() => ({ setCodecPreferences: vi.fn() }));
      addEventListener = vi.fn();
      removeEventListener = vi.fn();
      readonly config: unknown;
      constructor(config: unknown) {
        this.config = config;
        peers.push(this);
      }
    }
    vi.stubGlobal("WebSocket", Socket);
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [] }) });
    vi.stubGlobal("document", { createElement: () => new Video(), body: { append: vi.fn() } });
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      Promise.resolve(
        url.includes("/api?")
          ? Response.json({ serial: "emulator-5554", stream })
          : Response.json({ type: "answer", sdp: "answer-sdp" }),
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const events = {
      onStatus: vi.fn(),
      onScreen: vi.fn(),
      onUnauthorized: vi.fn(),
      onMjpegFallback: vi.fn(),
      onCanvasVideo: vi.fn(),
      onInputConnected: vi.fn(),
    };
    const present = vi.fn(() => true);
    const client = createDeviceStreamClient(
      {
        platform,
        deviceId: "session-1",
        access: {
          httpBase: "https://test/api/device-hub",
          wsBase: "wss://test/api/device-hub",
          credentials: true,
          query: { hostId: "eas" },
        },
      },
      { present },
      events,
    );
    const image = new MjpegImage();
    client.setMjpegImage(image as unknown as HTMLImageElement);
    return { client, events, fetch, peers, videos, sockets, present, image };
  }

  const serveSim = "https://test/api/device-hub/vendor/serve-sim";
  const mjpegUrl = `${serveSim}/helper/session-1/stream.mjpeg?hostId=eas`;

  it("streams over WebRTC when serve-emu advertises it, with input that reconnects on its own", async () => {
    const { client, events, fetch, peers, videos, sockets, present } = setup();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://test/api/device-hub/vendor/serve-emu/api?device=session-1&hostId=eas",
      "https://test/api/device-hub/vendor/serve-emu/webrtc/offer?device=session-1&hostId=eas",
    ]);
    expect(peers[0]?.setRemoteDescription).toHaveBeenCalledWith({
      type: "answer",
      sdp: "answer-sdp",
    });
    peers[0]?.ontrack?.({ streams: [{}], track: {} });
    videos[0]?.callback?.();
    expect(present).toHaveBeenCalledWith(videos[0], 400, 800);
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);

    expect(sockets.map((socket) => socket.url)).toEqual([
      "wss://test/api/device-hub/vendor/serve-emu/ws?device=session-1&video=0&hostId=eas",
    ]);
    sockets[0]!.onopen?.();
    client.pressButton("back");
    expect(sockets[0]!.send).toHaveBeenCalledWith(JSON.stringify({ type: "back" }));
    events.onStatus.mockClear();
    sockets[0]!.onclose?.({ code: 1001, reason: "going away" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets[1]?.url).toContain("video=0");
    expect(peers).toHaveLength(1);
    expect(peers[0]?.close).not.toHaveBeenCalled();
    expect(events.onStatus).not.toHaveBeenCalled();
    client.stop();
  });

  it("streams an iOS simulator over WebRTC instead of MJPEG when WebCodecs is missing", async () => {
    // T3 Code's own device hub reports "http" and still answers WebRTC offers.
    const iceServers = [{ urls: "turn:turn.test:3478", username: "u", credential: "c" }];
    const { client, events, fetch, peers, videos, present, image } = setup("ios", {
      transport: "http",
      h264Fps: 60,
      iceServers,
      iceTransportPolicy: "relay",
    });
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      // The input socket primes serve-sim's capture with one aborted MJPEG request.
      mjpegUrl,
      `${serveSim}/api?device=session-1&hostId=eas`,
      `${serveSim}/helper/session-1/webrtc/offer?hostId=eas`,
    ]);
    expect(peers[0]?.config).toEqual({ iceServers, iceTransportPolicy: "relay" });
    peers[0]?.ontrack?.({ streams: [{}], track: {} });
    videos[0]?.callback?.();
    expect(present).toHaveBeenCalledWith(videos[0], 400, 800);
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    expect(events.onMjpegFallback).not.toHaveBeenCalled();
    expect(image.src).toBe("");
    client.stop();
  });

  it("drops to MJPEG at once when serve-sim refuses the iOS WebRTC offer", async () => {
    const { client, events, fetch, peers, image } = setup("ios", null);
    fetch.mockImplementation((url: string) =>
      Promise.resolve(
        url.includes("/webrtc/offer")
          ? new Response(null, { status: 404 })
          : Response.json({ serial: "sim" }),
      ),
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(peers).toHaveLength(1);
    expect(peers[0]?.close).toHaveBeenCalled();
    expect(events.onMjpegFallback).toHaveBeenCalledWith(mjpegUrl);
    expect(image.src).toBe(mjpegUrl);
    client.stop();
  });

  it("falls back to MJPEG once when an iOS WebRTC attempt shows no video", async () => {
    const stream = { transport: "http" };
    const { client, events, peers, image } = setup("ios", stream);
    const imageReady = () => {
      image.naturalWidth = 400;
      image.naturalHeight = 800;
      image.dispatchEvent(new Event("load"));
    };
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    peers[0]!.connectionState = "failed";
    peers[0]!.onconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(events.onMjpegFallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.onMjpegFallback).toHaveBeenCalledWith(mjpegUrl);
    expect(image.src).toBe(mjpegUrl);
    expect(peers.every((peer) => peer.close.mock.calls.length > 0)).toBe(true);
    imageReady();
    expect(events.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    const attempts = peers.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(peers).toHaveLength(attempts);
    expect(events.onStatus).not.toHaveBeenCalledWith("error", expect.anything());

    // A refused MJPEG image switches to WebRTC, which then fails instead of bouncing back.
    stream.transport = "webrtc";
    image.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(peers).toHaveLength(attempts + 1);
    expect(events.onMjpegFallback).toHaveBeenCalledOnce();
    expect(events.onStatus).toHaveBeenLastCalledWith("error", expect.any(String));
    client.stop();
  });
});

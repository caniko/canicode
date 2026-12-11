// @effect-diagnostics nodeBuiltinImport:off -- This bridge runs before the Effect runtime is loaded.
import * as NodeStream from "node:stream";

const MAX_REQUESTS = 63; // One more slot is reserved for client replies.

interface Envelope {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

interface BridgeOptions {
  readonly endpoint: string;
  readonly authorization: string;
  readonly toolExposure?: "deferred" | "deferred-proxy";
  readonly input: NodeStream.Readable;
  readonly output: NodeStream.Writable;
  readonly fetchImplementation?: typeof fetch;
  readonly signal?: AbortSignal;
}

function asEnvelope(value: unknown): Envelope | undefined {
  return typeof value === "object" && value !== null ? (value as Envelope) : undefined;
}

async function* lines(chunks: AsyncIterable<string>, flushPartial: boolean) {
  let partial = "";
  let skipLf = false;
  for await (const text of chunks) {
    if (text.length === 0) continue;
    let start = 0;
    if (skipLf && text[0] === "\n") start = 1;
    skipLf = false;
    for (const match of text.matchAll(/\r\n?|\n/g)) {
      if (match.index < start) continue;
      yield partial + text.slice(start, match.index);
      partial = "";
      start = match.index + match[0].length;
      skipLf = match[0] === "\r" && start === text.length;
    }
    partial += text.slice(start);
  }
  if (flushPartial && partial.length !== 0) yield partial;
}

async function* stdinText(input: NodeStream.Readable) {
  const decoder = new TextDecoder();
  for await (const chunk of input) {
    yield typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
  }
  yield decoder.decode();
}

async function* ssePayloads(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader();
  const cancel = () => reader.cancel().catch(() => undefined);
  const onAbort = () => void cancel();
  signal.addEventListener("abort", onAbort, { once: true });
  async function* text() {
    const decoder = new TextDecoder();
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) return;
      yield decoder.decode(value, { stream: true });
    }
  }
  let data: string[] = [];
  try {
    for await (const line of lines(text(), false)) {
      if (line.length === 0 && data.length !== 0) {
        const event = data.join("\n");
        data = [];
        if (event.length !== 0) yield JSON.parse(event) as unknown;
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).trimStart());
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    await cancel();
    reader.releaseLock();
  }
}

export async function runNodeAcpMcpStdioBridge(options: BridgeOptions): Promise<void> {
  const { input, output } = options;
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const closed = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, closed.signal]) : closed.signal;
  const stop = () => closed.abort();
  output.on("error", stop).on("close", stop);
  NodeStream.addAbortSignal(signal, input);

  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  let drain: Promise<void> | undefined;
  const write = async (message: unknown) => {
    for (;;) {
      const pending = drain;
      if (pending === undefined) break;
      await pending;
    }
    if (signal.aborted) return;
    if (!output.write(`${JSON.stringify(message)}\n`) && !signal.aborted) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const ready = () => {
        output.off("drain", ready);
        signal.removeEventListener("abort", ready);
        drain = undefined;
        resolve();
      };
      drain = promise;
      output.once("drain", ready);
      signal.addEventListener("abort", ready, { once: true });
      await promise;
    }
  };
  const respondWithError = (id: unknown, message: string, code = -32603) =>
    write({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

  const MAX_PENDING_REQUESTS = 64;
  const MAX_CONTROL_LANE_BACKLOG = 64;
  const requests = new Set<Promise<void>>();
  const pendingRequests: Array<{ readonly line: string; readonly envelope: Envelope }> = [];
  const unsentBarrierRequestIds = new Set<unknown>();
  const cancelledBeforeDispatch = new Set<unknown>();
  let clientResponse: Promise<void> | undefined;
  let pendingClientResponses = 0;
  let notificationLane: Promise<void> | undefined;
  let pendingNotifications = 0;
  let sessionBarrier: Promise<void> | undefined;
  let openSse = 0;

  const handlePayload = async (payload: unknown) => {
    const entries = Array.isArray(payload) ? payload : [payload];
    for (const entry of entries) {
      const result = asEnvelope(entry)?.result;
      if (typeof result === "object" && result !== null && "protocolVersion" in result) {
        const version = result.protocolVersion;
        if (typeof version === "string" && version.length > 0) protocolVersion = version;
      }
      await write(entry);
    }
  };

  const forward = async (line: string, envelope: Envelope) => {
    if (signal.aborted) return;
    try {
      const response = await fetchImplementation(options.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: options.authorization,
          ...(options.toolExposure === undefined
            ? {}
            : { "t3-tool-exposure": options.toolExposure }),
          ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
          ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
        },
        body: line,
        signal,
      });
      sessionId = response.headers.get("mcp-session-id") ?? sessionId;
      if (!response.ok || response.status === 202 || response.status === 204) {
        await response.body?.cancel().catch(() => undefined);
        if (!response.ok && envelope.id !== undefined) {
          await respondWithError(
            envelope.id,
            `T3 Code MCP endpoint responded with HTTP ${response.status}.`,
          );
        }
      } else if (response.body !== null) {
        const mediaType = response.headers
          .get("content-type")
          ?.split(";", 1)[0]
          ?.trim()
          .toLowerCase();
        if (mediaType === "text/event-stream") {
          openSse++;
          try {
            for await (const payload of ssePayloads(response.body, signal))
              await handlePayload(payload);
          } finally {
            openSse--;
          }
        } else {
          const text = await response.text();
          if (text.trim().length !== 0) await handlePayload(JSON.parse(text));
        }
      }
    } catch (error) {
      if (!signal.aborted && envelope.id !== undefined) {
        await respondWithError(
          envelope.id,
          `T3 Code MCP bridge request failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  const launchRequest = (line: string, message: Envelope) => {
    const handshake = message.method === "initialize";
    const prior = sessionBarrier;
    if (prior !== undefined && message.id !== undefined) {
      unsentBarrierRequestIds.add(message.id);
    }
    const task = (
      prior === undefined
        ? forward(line, message)
        : prior.then(() => {
            if (message.id !== undefined) {
              unsentBarrierRequestIds.delete(message.id);
              if (cancelledBeforeDispatch.delete(message.id)) return;
            }
            return forward(line, message);
          })
    ).finally(() => {
      if (message.id !== undefined) {
        unsentBarrierRequestIds.delete(message.id);
        cancelledBeforeDispatch.delete(message.id);
      }
      requests.delete(task);
      if (sessionBarrier === task) sessionBarrier = undefined;
      while (!signal.aborted && requests.size < MAX_REQUESTS && pendingRequests.length > 0) {
        const next = pendingRequests.shift()!;
        launchRequest(next.line, next.envelope);
      }
    });
    requests.add(task);
    if (handshake) sessionBarrier = task;
  };

  let overflowError: Error | undefined;
  try {
    try {
      for await (const line of lines(stdinText(input), true)) {
        if (signal.aborted) break;
        if (line.trim().length === 0) continue;
        let envelope: Envelope | undefined;
        try {
          envelope = asEnvelope(JSON.parse(line));
        } catch {
          await respondWithError(null, "Parse error", -32700);
          continue;
        }
        if (envelope === undefined) continue;
        if (envelope.id === undefined && envelope.method === "notifications/cancelled") {
          const requestId =
            typeof envelope.params === "object" &&
            envelope.params !== null &&
            "requestId" in envelope.params
              ? envelope.params.requestId
              : undefined;
          if (requestId !== undefined) {
            const pendingIndex = pendingRequests.findIndex(
              (entry) => entry.envelope.id === requestId,
            );
            if (pendingIndex !== -1) {
              // Cancel unsent queued request locally so side effects never dispatch upstream.
              pendingRequests.splice(pendingIndex, 1);
              continue;
            }
            if (unsentBarrierRequestIds.delete(requestId)) {
              cancelledBeforeDispatch.add(requestId);
              continue;
            }
          }
        }
        if (
          (envelope.id !== undefined && ("result" in envelope || "error" in envelope)) ||
          (envelope.id === undefined && envelope.method === "notifications/cancelled")
        ) {
          if (pendingClientResponses >= MAX_CONTROL_LANE_BACKLOG) {
            overflowError = new Error("T3 Code MCP bridge reply lane backlog exceeded.");
            stop();
            break;
          }
          // Replies and cancellations stay barrier-free on the reserved lane so SSE/saturation cannot deadlock them.
          pendingClientResponses++;
          const previous = clientResponse;
          const message = envelope;
          const task = (
            previous === undefined
              ? forward(line, message)
              : previous.then(() => forward(line, message))
          ).finally(() => {
            pendingClientResponses--;
            if (clientResponse === task) clientResponse = undefined;
          });
          clientResponse = task;
          continue;
        }
        if (envelope.id === undefined) {
          if (pendingNotifications >= MAX_CONTROL_LANE_BACKLOG) {
            overflowError = new Error("T3 Code MCP bridge notification lane backlog exceeded.");
            stop();
            break;
          }
          // Keep barrier-dependent notifications off clientResponse so initialize SSE replies cannot cycle.
          pendingNotifications++;
          const priorBarrier = sessionBarrier;
          const priorNotification = notificationLane;
          const message = envelope;
          const task = Promise.all([priorBarrier, priorNotification])
            .then(() => forward(line, message))
            .finally(() => {
              pendingNotifications--;
              if (sessionBarrier === task) sessionBarrier = undefined;
              if (notificationLane === task) notificationLane = undefined;
            });
          notificationLane = task;
          if (envelope.method === "notifications/initialized") sessionBarrier = task;
          continue;
        }
        if (requests.size < MAX_REQUESTS) {
          launchRequest(line, envelope);
          continue;
        }
        if (openSse === 0 && pendingRequests.length < MAX_PENDING_REQUESTS) {
          // Admit into bounded pending queue without stopping stdin so replies/cancellations remain readable.
          pendingRequests.push({ line, envelope });
          continue;
        }
        await respondWithError(envelope.id, "T3 Code MCP bridge is busy.");
      }
    } catch (error) {
      if (!signal.aborted && !input.errored) throw error;
    }
    while (requests.size > 0 || pendingRequests.length > 0) {
      if (signal.aborted) {
        pendingRequests.length = 0;
        break;
      }
      await Promise.all(requests);
    }
    await Promise.all([clientResponse, notificationLane]);
    if (overflowError !== undefined) throw overflowError;
  } finally {
    output.off("error", stop).off("close", stop);
  }
}

export async function runAcpMcpBridgeCli(): Promise<void> {
  const endpoint = process.env.T3_ACP_MCP_ENDPOINT;
  const authorization = process.env.T3_ACP_MCP_AUTHORIZATION;
  if (endpoint === undefined || authorization === undefined) {
    process.stderr.write(
      "acp-mcp-bridge requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.\n",
    );
    process.exitCode = 2;
    return;
  }
  const mode = process.env.T3_ACP_MCP_TOOL_EXPOSURE?.trim();
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on("SIGINT", stop).on("SIGTERM", stop);
  try {
    await runNodeAcpMcpStdioBridge({
      endpoint,
      authorization,
      ...(mode === "deferred" || mode === "deferred-proxy" ? { toolExposure: mode } : {}),
      input: process.stdin,
      output: process.stdout,
      signal: shutdown.signal,
    });
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
  }
  // Node's stdout pipe can keep the process alive after the bridge stops waiting for drain.
  if (shutdown.signal.aborted && process.stdout.writableNeedDrain) process.exit(0);
}

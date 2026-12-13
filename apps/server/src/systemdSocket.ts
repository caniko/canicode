// The startup gate has to run before Effect attaches the HTTP and upgrade handlers.
// @effect-diagnostics nodeBuiltinImport:off
import type * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

export class SystemdSocketError extends Schema.TaggedError<SystemdSocketError>()(
  "SystemdSocketError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override readonly [Runtime.errorExitCode] = 78;
  override get message() {
    return "Canicode systemd socket does not match the configured listener";
  }
}

export class SystemdSocket extends Context.Reference<3 | undefined>("canicode/SystemdSocket", {
  defaultValue: () => undefined,
}) {}

export function takeSystemdSocket(
  env: NodeJS.ProcessEnv,
  pid: number,
  platform: NodeJS.Platform,
  command: string | undefined,
): 3 | SystemdSocketError | undefined {
  if (env.CANICODE_SYSTEMD_SOCKET === undefined) return undefined;
  const valid =
    env.CANICODE_SYSTEMD_SOCKET === "1" &&
    platform === "linux" &&
    command === "serve" &&
    env.LISTEN_PID === String(pid) &&
    env.LISTEN_FDS === "1" &&
    env.LISTEN_FDNAMES === "canicode" &&
    env.T3CODE_BOOTSTRAP_FD === undefined;
  delete env.CANICODE_SYSTEMD_SOCKET;
  delete env.LISTEN_PID;
  delete env.LISTEN_FDS;
  delete env.LISTEN_FDNAMES;
  return valid ? 3 : new SystemdSocketError({});
}

export interface ListenerGate {
  validate(port: number): boolean;
  resume(): void;
  close(): void;
}

// Delay the first read, not the response: POST bodies and upgrade bytes must reach the real handler once.
export function holdConnections(server: NodeHttp.Server, acquire: () => () => void): ListenerGate {
  const pending = new Set<NodeNet.Socket>();
  let ready = false;
  server.on("connection", (socket) => {
    if (socket.destroyed) return;
    const release = acquire();
    socket.once("close", () => {
      pending.delete(socket);
      release();
    });
    if (ready) return;
    if (pending.size >= 128) {
      socket.destroy();
      return;
    }
    // Node's native HTTP parser can restart reads on a paused socket. A readable
    // listener switches it to the buffered stream path before that queued resume.
    socket.on("readable", socket.pause);
    socket.pause();
    socket.setTimeout(30_000);
    pending.add(socket);
  });
  return {
    validate(port: number) {
      const address = server.address();
      return (
        address !== null &&
        typeof address !== "string" &&
        address.family === "IPv4" &&
        address.address === "0.0.0.0" &&
        address.port === port
      );
    },
    resume() {
      ready = true;
      for (const socket of pending) {
        socket.off("readable", socket.pause);
        socket.setTimeout(server.timeout);
        socket.resume();
      }
      pending.clear();
    },
    close() {
      if (server.listening) server.close();
      for (const socket of pending.keys()) socket.destroy();
    },
  };
}

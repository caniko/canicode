// @effect-diagnostics-next-line nodeBuiltinImport:off - The descriptor walk requires O_NOFOLLOW, O_DIRECTORY and O_NONBLOCK.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Pins open directory handles for descriptor-relative /proc/self/fd reads.
import * as NodeFSP from "node:fs/promises";
import * as DateTime from "effect/DateTime";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

/** Server-only projection of x86Sim's share::State. Never use a URL supplied by the file. */
export interface X86SimDescriptor {
  readonly origin: string;
  readonly pid: number;
  readonly started: number;
  readonly token: Redacted.Redacted<string>;
}

export class X86SimDescriptorError extends Schema.TaggedError<X86SimDescriptorError>()(
  "X86SimDescriptorError",
  {
    code: Schema.Literals(["invalid_descriptor", "stale_service", "credentials_expired"]),
  },
) {
  override get message() {
    return this.code;
  }
}

const isState = Schema.is(
  Schema.Struct({
    pid: Schema.Int,
    started: Schema.Int,
    port: Schema.Int,
    listen: Schema.String,
    local_url: Schema.String,
    require_token: Schema.Literal(true),
    control_token: Schema.String,
    expires: Schema.NullOr(Schema.Int),
  }),
);

const invalid = () => new X86SimDescriptorError({ code: "invalid_descriptor" });
const directory =
  NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY | NodeFS.constants.O_NOFOLLOW;
const child = (dir: NodeFSP.FileHandle, name: string) => `/proc/self/fd/${dir.fd}/${name}`;

async function checkPrivate(handle: NodeFSP.FileHandle, uid: number, mode: number) {
  const info = await handle.stat();
  if (info.uid !== uid || (info.mode & 0o7777) !== mode) throw invalid();
  return info;
}

// Pin each component before opening the next one. lstat(path) followed by readFile(path)
// would let a directory replacement redirect the credential read.
async function readState(root: string, uid: number): Promise<unknown> {
  if (!root.startsWith("/") || root.split("/").some((part) => part === "." || part === "..")) {
    throw invalid();
  }
  let dir = await NodeFSP.open("/", directory);
  try {
    for (const part of root.split("/")) {
      if (!part) continue;
      const previous = dir;
      dir = await NodeFSP.open(child(previous, part), directory);
      await previous.close();
    }
    await checkPrivate(dir, uid, 0o700);
    await using runtime = await NodeFSP.open(child(dir, "harbor-x86sim"), directory);
    await checkPrivate(runtime, uid, 0o700);
    await using file = await NodeFSP.open(
      child(runtime, "x86sim-serve.json"),
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    const info = await checkPrivate(file, uid, 0o600);
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 65536) throw invalid();
    const { bytesRead, buffer } = await file.read({
      length: info.size + 1,
      buffer: Buffer.alloc(info.size + 1),
    });
    if (bytesRead !== info.size) throw invalid();
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead)),
    );
  } finally {
    await dir.close();
  }
}

// kill(pid, 0) alone accepts PID reuse and a different process listening on a stale port.
// Linux x86_64 /proc/net/tcp{,6} stores each 32-bit address word little-endian.
async function ownsListener(pid: number, uid: number, port: number, ipv6: boolean) {
  const proc = `/proc/${pid}`;
  if (
    (await NodeFSP.stat(proc)).uid !== uid ||
    (await NodeFSP.readFile(`${proc}/comm`, "utf8")) !== "x86sim-serve\n"
  ) {
    return false;
  }
  const address = ipv6 ? "00000000000000000000000001000000" : "0100007F";
  const local = `${address}:${port.toString(16).padStart(4, "0").toUpperCase()}`;
  const table = await NodeFSP.readFile(ipv6 ? "/proc/net/tcp6" : "/proc/net/tcp", "utf8");
  let socket: string | undefined;
  for (const line of table.split("\n")) {
    if (!line.includes(local)) continue;
    const fields = line.trim().split(/\s+/);
    if (fields[1] !== local || fields[3] !== "0A") continue;
    if (socket || fields[7] !== String(uid)) return false;
    socket = `socket:[${fields[9]}]`;
  }
  if (!socket) return false;
  for (const fd of await NodeFSP.readdir(`${proc}/fd`)) {
    try {
      if ((await NodeFSP.readlink(`${proc}/fd/${fd}`)) === socket) return true;
    } catch (error) {
      // A connection can close while enumerating the server's file descriptors.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return false;
}

/** Missing provisioning is normal. Fail closed without exposing file contents or OS errors. */
export async function readX86SimDescriptor(): Promise<X86SimDescriptor | null> {
  const root = process.env.XDG_RUNTIME_DIR;
  if (!root || !process.getuid) return null;
  const uid = process.getuid();
  let state: unknown;
  try {
    state = await readState(root, uid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw invalid();
  }
  if (!isState(state)) throw invalid();
  const { port, pid, started, listen, local_url, control_token, expires } = state;
  const ipv6 = listen === `[::1]:${port}`;
  const host = ipv6 ? "[::1]" : "127.0.0.1";
  // 0.23 reports an IPv4 local_url even for an IPv6 listener. Only listen selects the host.
  if (
    port < 1 ||
    port > 65535 ||
    pid <= 1 ||
    pid > 0x7fffffff ||
    started <= 0 ||
    listen !== `${host}:${port}` ||
    !/^[0-9a-f]{32}$/.test(control_token) ||
    (local_url !== `http://${host}:${port}/` && local_url !== `http://127.0.0.1:${port}/`)
  ) {
    throw invalid();
  }
  if (expires !== null && expires <= DateTime.nowUnsafe().epochMilliseconds / 1000) {
    throw new X86SimDescriptorError({ code: "credentials_expired" });
  }
  if (!(await ownsListener(pid, uid, port, ipv6).catch(() => false))) {
    throw new X86SimDescriptorError({ code: "stale_service" });
  }
  return { origin: `http://${host}:${port}`, pid, started, token: Redacted.make(control_token) };
}

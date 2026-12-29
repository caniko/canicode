// @effect-diagnostics-next-line nodeBuiltinImport:off - Inventory reads require O_DIRECTORY and O_NOFOLLOW.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Pins the simulator directory handle across identity reads.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The pinned hub requires a direct, single-use socket with no redirects or proxy.
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolves Harbor inventory roots before opening directory handles.
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { DeviceHostUnavailableError, DeviceOperationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { DeviceHostReady, DeviceOperations, HostDevice } from "./DeviceHost.ts";
import {
  readX86SimDescriptor,
  X86SimDescriptorError,
  type X86SimDescriptor,
} from "./X86SimDescriptor.ts";

const hostId = "x86sim:local";
const vendor = "/vendor/serve-sim";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
// Web IDL converts every own key, even non-enumerable symbols, to a header name.
const privateHeaders = {
  toJSON: () => ({}),
  [NodeUtil.inspect.custom]: () => "[Redacted]",
};
const isOwner = Schema.is(
  Schema.Struct({
    schema: Schema.Literal(1),
    role: Schema.Literal("control"),
    owner: Schema.Literal(true),
    server: Schema.Struct({ started: Schema.Int }),
  }),
);
const isPhoneList = Schema.is(
  Schema.Struct({
    schema: Schema.Literal(1),
    phones: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        platform: Schema.Literal("ios"),
        installed: Schema.Literal(true),
        retail: Schema.Literal(false),
      }),
    ),
  }),
);
const isDeviceList = Schema.is(
  Schema.Struct({
    simulators: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        version: Schema.String,
        booted: Schema.Boolean,
        platform: Schema.Literal("ios"),
        physical: Schema.Literal(false),
      }),
    ),
    emulators: Schema.Array(Schema.Never),
    errors: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  }),
);
const isAction = Schema.is(
  Schema.Struct({ ok: Schema.Boolean, id: Schema.optionalKey(Schema.String) }),
);

class HubError extends Schema.TaggedError<HubError>()("HubError", {
  code: Schema.Literals([
    "invalid_payload",
    "hub_rejected",
    "ambiguous_identity",
    "unmapped_identity",
    "unavailable",
  ]),
}) {}
const isHubError = Schema.is(HubError);
const isDescriptorError = Schema.is(X86SimDescriptorError);

// Only fixed codes cross the Effect boundary. HTTP errors, JSON parse errors and even
// the hub's action diagnostics can contain the Authorization header or a signed URL.
function failure(error: unknown) {
  if (isDescriptorError(error) || isHubError(error)) return error.code;
  return "request_failed";
}

interface Simulator {
  readonly device: HostDevice;
  readonly folder: string;
  readonly udid: string;
}

// x86Sim 0.23: simctl's dataPath is <var>/<folder>/data. Its sibling sim.env is
// instance::load's source of SIMULATOR_UDID. Neither HTTP list includes both keys.
async function simulatorId(root: string, folder: string) {
  if (!/^device-a64[A-Za-z0-9._-]*$/.test(folder))
    throw new HubError({ code: "unmapped_identity" });
  await using device = await NodeFSP.open(
    NodePath.join(root, folder),
    NodeFS.constants.O_DIRECTORY | NodeFS.constants.O_NOFOLLOW,
  );
  const base = `/proc/self/fd/${device.fd}`;
  if (!(await NodeFSP.lstat(`${base}/data`)).isDirectory())
    throw new HubError({ code: "unmapped_identity" });
  await using env = await NodeFSP.open(
    `${base}/sim.env`,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_NOFOLLOW,
  );
  const info = await env.stat();
  if (!info.isFile() || info.size > 65536) throw new HubError({ code: "unmapped_identity" });
  const ids = (await env.readFile("utf8")).matchAll(/^SIMULATOR_UDID=(.*)$/gm);
  const id = ids.next().value?.[1];
  if (!id || !uuid.test(id)) throw new HubError({ code: "unmapped_identity" });
  if (!ids.next().done) throw new HubError({ code: "ambiguous_identity" });
  return id.toLowerCase();
}

// The Harbor exec wrapper scopes XDG_DATA_HOME before the FHS launcher derives
// X86SIM_ROOT. Never merge inventories or pick a winner when both have state.
async function inventoryRoot() {
  const data = process.env.XDG_DATA_HOME || NodePath.join(NodeOS.homedir(), ".local", "share");
  if (!NodePath.isAbsolute(data)) throw new HubError({ code: "unmapped_identity" });
  const root = NodePath.join(data, "harbor", "x86sim");
  let found: string | undefined;
  for (const dir of [NodePath.join(root, "var"), NodePath.join(root, "harbor", "x86sim", "var")]) {
    try {
      if (!(await NodeFSP.lstat(dir)).isDirectory())
        throw new HubError({ code: "unmapped_identity" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new HubError({ code: "unmapped_identity" });
    }
    if (found) throw new HubError({ code: "ambiguous_identity" });
    found = dir;
  }
  if (!found) throw new HubError({ code: "unmapped_identity" });
  return found;
}

/** A single authenticated hub generation. Re-open after restart; never silently rebind a session. */
export class X86SimDeviceHost implements DeviceOperations {
  static readonly id = hostId;
  readonly id = hostId;
  readonly #hub: X86SimDescriptor;
  #listed: readonly Simulator[] = [];
  readonly #lifetime = new AbortController();
  readonly disconnected = this.#lifetime.signal;

  private constructor(hub: X86SimDescriptor) {
    this.#hub = hub;
  }

  get origin() {
    return this.#hub.origin;
  }

  close() {
    this.#lifetime.abort();
    this.#listed = [];
  }

  static open(options: {
    readonly enabled: true;
  }): Effect.Effect<X86SimDeviceHost, DeviceHostUnavailableError>;
  static open(options: {
    readonly enabled: boolean;
  }): Effect.Effect<X86SimDeviceHost | null, DeviceHostUnavailableError>;
  static open({
    enabled,
  }: {
    readonly enabled: boolean;
  }): Effect.Effect<X86SimDeviceHost | null, DeviceHostUnavailableError> {
    if (!enabled) return Effect.succeed(null);
    return Effect.tryPromise({
      try: async (signal) => {
        const descriptor = await readX86SimDescriptor();
        if (!descriptor) throw new HubError({ code: "unavailable" });
        const host = new X86SimDeviceHost(descriptor);
        const me = await host.#json("/api/me", signal);
        if (!isOwner(me) || me.server.started !== descriptor.started) {
          throw new X86SimDescriptorError({ code: "stale_service" });
        }
        return host;
      },
      catch: (error) => new DeviceHostUnavailableError({ hostId, reason: failure(error) }),
    });
  }

  async #validate() {
    if (this.disconnected.aborted) throw new X86SimDescriptorError({ code: "credentials_expired" });
    const current = await readX86SimDescriptor().catch((error: unknown) => {
      this.close();
      throw error;
    });
    if (
      this.disconnected.aborted ||
      !current ||
      current.pid !== this.#hub.pid ||
      current.started !== this.#hub.started ||
      current.origin !== this.#hub.origin ||
      Redacted.value(current.token) !== Redacted.value(this.#hub.token)
    ) {
      this.close();
      throw new X86SimDescriptorError({ code: "stale_service" });
    }
  }

  // Direct literal-IP connection, no proxy, cookie jar, redirect handling or connection reuse.
  async #request(
    path: string,
    signal: AbortSignal,
    body?: Record<string, string>,
    screenshot = false,
  ) {
    if (path !== "/api/me") await this.#validate();
    const response = Promise.withResolvers<NodeHttp.IncomingMessage>();
    const req = NodeHttp.request(
      this.#hub.origin + path,
      {
        agent: false,
        method: body ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${Redacted.value(this.#hub.token)}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        signal: AbortSignal.any([
          signal,
          this.disconnected,
          AbortSignal.timeout(body ? 120_000 : 15_000),
        ]),
      },
      response.resolve,
    );
    req.on("error", response.reject);
    req.end(body ? JSON.stringify(body) : undefined);
    const res = await response.promise;
    try {
      if (res.statusCode === 401 || res.statusCode === 403) {
        this.close();
        throw new X86SimDescriptorError({ code: "credentials_expired" });
      }
      if (res.statusCode !== 200) throw new HubError({ code: "hub_rejected" });
      const limit = screenshot ? 32 * 1024 * 1024 : 1024 * 1024;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of res) {
        size += chunk.length;
        if (size > limit) throw new HubError({ code: "invalid_payload" });
        chunks.push(chunk);
      }
      const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size);
      if (
        screenshot &&
        (res.headers["content-type"] !== "image/png" ||
          !bytes.subarray(0, 8).equals(png) ||
          bytes.includes(Redacted.value(this.#hub.token)))
      )
        throw new HubError({ code: "invalid_payload" });
      return bytes;
    } finally {
      res.destroy();
    }
  }

  async #json(path: string, signal: AbortSignal, body?: Record<string, string>): Promise<unknown> {
    const bytes = await this.#request(path, signal, body);
    try {
      return JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new HubError({ code: "invalid_payload" });
    }
  }

  async #inventory(signal: AbortSignal): Promise<Simulator[]> {
    const list = await this.#json("/api/devices", signal);
    if (!isDeviceList(list)) throw new HubError({ code: "invalid_payload" });
    if (list.errors?.length) throw new HubError({ code: "hub_rejected" });
    const phones = await this.#json("/api/phones", signal);
    if (!isPhoneList(phones)) throw new HubError({ code: "invalid_payload" });
    if (!phones.phones.length && !list.simulators.length) return [];
    const root = await inventoryRoot();
    const folders = new Map<string, string>();
    const seen = new Set<string>();
    for (const { id: folder } of phones.phones) {
      if (seen.has(folder)) throw new HubError({ code: "ambiguous_identity" });
      seen.add(folder);
      const id = await simulatorId(root, folder).catch((error) => {
        throw isHubError(error) ? error : new HubError({ code: "unmapped_identity" });
      });
      if (folders.has(id)) throw new HubError({ code: "ambiguous_identity" });
      folders.set(id, folder);
    }
    seen.clear();
    const devices = list.simulators.map(({ id: udid, name, version, booted }) => {
      const id = udid.toLowerCase();
      if (seen.has(id)) throw new HubError({ code: "ambiguous_identity" });
      seen.add(id);
      const folder = folders.get(id);
      if (!folder || !uuid.test(udid)) throw new HubError({ code: "unmapped_identity" });
      const token = Redacted.value(this.#hub.token);
      if (!name.trim() || name.includes(token) || version.includes(token))
        throw new HubError({ code: "invalid_payload" });
      return {
        folder,
        udid,
        device: { id, name, version, booted, platform: "ios" as const, physical: false },
      };
    });
    if (devices.length !== folders.size) throw new HubError({ code: "unmapped_identity" });
    return devices;
  }

  #operation<A>(operation: string, run: (devices: Simulator[], signal: AbortSignal) => Promise<A>) {
    return Effect.tryPromise({
      try: async (signal) => {
        const devices = await this.#inventory(signal).catch((error: unknown) => {
          this.#listed = [];
          throw error;
        });
        if (this.disconnected.aborted)
          throw new X86SimDescriptorError({ code: "credentials_expired" });
        this.#listed = devices;
        return run(devices, signal);
      },
      catch: (error) => {
        const cause = failure(error);
        const reason =
          cause === "ambiguous_identity" ||
          cause === "unmapped_identity" ||
          cause === "invalid_payload"
            ? "invalid_payload"
            : cause === "hub_rejected" || cause === "credentials_expired"
              ? "hub_rejected"
              : "request_failed";
        return new DeviceOperationError({ operation, reason, cause });
      },
    });
  }

  readonly list = this.#operation("list", async (devices) => ({
    devices: devices.map(({ device }) => device),
    detail: undefined,
  }));

  /** Resolve only against this generation's authenticated inventory, never CLI arguments. */
  agentFolder(id: string) {
    if (this.disconnected.aborted) return;
    return this.#listed.find((entry) => entry.device.id === id)?.folder;
  }

  #select(
    devices: Simulator[],
    target: Pick<HostDevice, "id" | "platform"> & { readonly physical?: boolean },
  ) {
    const match = devices.find(({ device }) => device.id === target.id);
    if (!match || target.platform !== "ios" || target.physical) {
      throw new HubError({ code: "unmapped_identity" });
    }
    return match;
  }

  async #action(
    action: "boot" | "shutdown" | "attach",
    { udid, device }: Simulator,
    signal: AbortSignal,
  ) {
    const result =
      action === "attach"
        ? await this.#json(`${vendor}/grid/api/start`, signal, { udid })
        : await this.#json(`/api/devices/${action}`, signal, {
            platform: "ios",
            id: udid,
            name: device.name,
          });
    if (!isAction(result) || (result.id !== undefined && result.id.toLowerCase() !== device.id)) {
      throw new HubError({ code: "invalid_payload" });
    }
    if (!result.ok) throw new HubError({ code: "hub_rejected" });
  }

  readonly boot: DeviceOperations["boot"] = (device) =>
    this.#operation("boot", async (devices, signal) => {
      const target = this.#select(devices, device);
      await this.#action("boot", target, signal);
      await this.#action("attach", target, signal);
      return target.device.id;
    });

  readonly attach: DeviceOperations["attach"] = (device) =>
    this.#operation("attach", (devices, signal) =>
      this.#action("attach", this.#select(devices, device), signal),
    );

  readonly shutdown: DeviceOperations["shutdown"] = (device) =>
    this.#operation("shutdown", (devices, signal) =>
      this.#action("shutdown", this.#select(devices, device), signal),
    );

  readonly screenshot: DeviceOperations["screenshot"] = (device) =>
    this.#operation("screenshot", (devices, signal) => {
      const { folder } = this.#select(devices, device);
      return this.#request(`/api/phones/${folder}/screenshot.png`, signal, undefined, true);
    });

  // DeviceHubProxy replaces http with ws for upgrades. Rebuild only the three viewer
  // routes, never forwarding a browser's path, credentials or arbitrary query string.
  readonly upstream: NonNullable<DeviceHostReady["upstream"]> = (path, search) => {
    const input = path === `${vendor}/helper/ws` && search.size === 1;
    const stream =
      search.size === 0 &&
      /^\/vendor\/serve-sim\/helper\/([^/]+)\/(stream\.(?:avcc|mjpeg))$/.exec(path);
    const id = input ? search.get("device") : stream ? stream[1] : null;
    if (!id || !uuid.test(id)) return Effect.succeed(null);
    // Use the last verified inventory, not an HTTP preflight: the actual stream
    // must return the hub's 401/403 to the viewer rather than a proxy 404.
    return Effect.promise(async () => {
      const target = this.#listed.find(({ device }) => device.id === id);
      if (!target) return null;
      try {
        if ((await simulatorId(await inventoryRoot(), target.folder)) !== id) return null;
        await this.#validate();
      } catch {
        return null;
      }
      if (
        this.disconnected.aborted ||
        !this.#listed.some((entry) => entry.udid === target.udid && entry.folder === target.folder)
      ) {
        return null;
      }
      const route = stream ? `${target.udid}/${stream[2]}` : `ws?device=${target.udid}`;
      const headers: Record<string, string> = Object.create(privateHeaders);
      headers.authorization = `Bearer ${Redacted.value(this.#hub.token)}`;
      return { url: `${this.#hub.origin}${vendor}/helper/${route}`, headers, protocols: [] };
    });
  };
}

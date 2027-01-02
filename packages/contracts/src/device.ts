import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { ThreadId, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { SettingsSecretValue } from "./settingsSecretValue.ts";

export const DevicePlatform = Schema.Literals(["ios", "android"]);
export type DevicePlatform = typeof DevicePlatform.Type;

export const DeviceHostId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type DeviceHostId = typeof DeviceHostId.Type;

export const LOCAL_DEVICE_HOST_ID = "local" as DeviceHostId;
export const LOCAL_DEVICE_HOST_LABEL = "This machine";

const ConfiguredDeviceHostId = DeviceHostId.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
  Schema.makeFilter((id) => id !== "local" || "The local host id is reserved."),
);

export const SshDeviceHostConfig = Schema.Struct({
  // Older saved SSH hosts have no kind.
  kind: Schema.Literal("ssh").pipe(Schema.withDecodingDefaultKey(Effect.succeed("ssh" as const))),
  id: ConfiguredDeviceHostId,
  label: TrimmedNonEmptyString,
  target: TrimmedNonEmptyString.check(Schema.isPattern(/^[^\s-][^\s]*$/)),
  identityFile: Schema.optional(TrimmedNonEmptyString),
  port: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
});
export type SshDeviceHostConfig = typeof SshDeviceHostConfig.Type;

/**
 * Alpha: devices leased from a Simlock gateway (https://incubator.callstack.com/simlock).
 * T3 never installs Simlock; the gateway and its workers are the user's own.
 */
export const SimlockDeviceHostConfig = Schema.Struct({
  kind: Schema.Literal("simlock"),
  id: ConfiguredDeviceHostId,
  label: TrimmedNonEmptyString,
  /** The gateway's origin, such as https://gateway.example.ts.net:4700. */
  gatewayUrl: TrimmedNonEmptyString.check(Schema.isPattern(/^https?:\/\/[^\s/]+\/?$/)),
  /**
   * Leases, drives, watches, and takes input on its own leases. Kept in the secret store, or the
   * secret provider to read it from.
   */
  agentToken: SettingsSecretValue.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("")),
    Schema.annotateKey({ settingsSecret: true }),
  ),
  maxLeases: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(2)),
  ),
  /** A lease the Device panel keeps alive ends this long after it started. */
  maxLeaseMinutes: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 240 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(60)),
  ),
});
export type SimlockDeviceHostConfig = typeof SimlockDeviceHostConfig.Type;

export type DeviceHostConfig = SshDeviceHostConfig | SimlockDeviceHostConfig;

const uniqueHostIds = Schema.makeFilter(
  (hosts: ReadonlyArray<{ readonly id: string }>) =>
    new Set(hosts.map((host) => host.id)).size === hosts.length ||
    "Device host ids must be unique.",
);

export const SshDeviceHostConfigs = Schema.Array(SshDeviceHostConfig).check(uniqueHostIds);

/** Keep Simlock separate so older clients can decode the SSH host list. */
export const SimlockDeviceHostConfigs = Schema.Array(SimlockDeviceHostConfig).check(uniqueHostIds);

export const DeviceSimlockIdentityInput = Schema.Struct({
  /** Without one, the gateway this machine's agent-device points at. */
  gatewayUrl: Schema.optional(TrimmedString),
  /** A saved Simlock host whose stored token is checked when no new token is given. */
  hostId: Schema.optional(DeviceHostId),
  agentToken: Schema.optional(SettingsSecretValue),
});
export type DeviceSimlockIdentityInput = typeof DeviceSimlockIdentityInput.Type;

export const DeviceSimlockIdentity = Schema.Struct({
  gatewayUrl: Schema.String,
  /** The label the gateway gave the token. */
  signedInAs: Schema.String,
  /** `env`: this machine's AGENT_DEVICE_DAEMON_AUTH_TOKEN, used because it targets this gateway. */
  tokenSource: Schema.Literals(["entered", "settings", "env"]),
});
export type DeviceSimlockIdentity = typeof DeviceSimlockIdentity.Type;

export class DeviceSimlockIdentityError extends Schema.TaggedError<DeviceSimlockIdentityError>()(
  "DeviceSimlockIdentityError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export const DeviceId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
export type DeviceId = typeof DeviceId.Type;

export const DeviceSummary = Schema.Struct({
  hostId: DeviceHostId,
  id: DeviceId,
  platform: DevicePlatform,
  name: TrimmedNonEmptyString,
  version: Schema.String,
  booted: Schema.Boolean,
  physical: Schema.Boolean,
});
export type DeviceSummary = typeof DeviceSummary.Type;

export const DevicePlatformAvailability = Schema.Struct({
  platform: DevicePlatform,
  available: Schema.Boolean,
  reason: Schema.optional(Schema.String),
});
export type DevicePlatformAvailability = typeof DevicePlatformAvailability.Type;

export const DeviceToolVersion = Schema.Struct({
  requiredVersion: Schema.String,
  installedVersions: Schema.Array(Schema.String),
  runningVersion: Schema.NullOr(Schema.String),
});
export type DeviceToolVersion = typeof DeviceToolVersion.Type;

export const DeviceToolVersions = Schema.Struct({
  hub: DeviceToolVersion,
  agent: DeviceToolVersion,
});
export type DeviceToolVersions = typeof DeviceToolVersions.Type;

const deviceHostSummaryFields = {
  id: DeviceHostId,
  label: TrimmedNonEmptyString,
  platforms: Schema.Array(DevicePlatformAvailability),
  tools: Schema.optional(DeviceToolVersions),
  toolInspectionError: Schema.optional(Schema.String),
  hubInstalled: Schema.Boolean,
  agentDeviceInstalled: Schema.Boolean,
};
const MachineDeviceHostSummary = Schema.Struct({
  ...deviceHostSummaryFields,
  kind: Schema.Literals(["local", "ssh"]),
});
const SimlockDeviceHostSummary = Schema.Struct({
  ...deviceHostSummaryFields,
  kind: Schema.Literal("simlock"),
});
export const DeviceHostSummary = Schema.Union([MachineDeviceHostSummary, SimlockDeviceHostSummary]);
export type DeviceHostSummary = typeof DeviceHostSummary.Type;

export const DeviceHostStatus = Schema.Literals([
  "disabled",
  "idle",
  "installing",
  "starting",
  "ready",
  "failed",
]);
export type DeviceHostStatus = typeof DeviceHostStatus.Type;

export const DeviceSession = Schema.Struct({
  threadId: ThreadId,
  hostId: DeviceHostId,
  deviceId: DeviceId,
  platform: DevicePlatform,
  openedAt: Schema.String,
});
export type DeviceSession = typeof DeviceSession.Type;

export const DeviceHostStatuses = Schema.Record(
  DeviceHostId,
  Schema.Struct({
    status: DeviceHostStatus,
    detail: Schema.optional(Schema.String),
    androidDiscoveryIncomplete: Schema.optional(Schema.Boolean),
    incompletePlatforms: Schema.optional(Schema.Array(DevicePlatform)),
  }),
);

const deviceServiceStateFields = {
  supportsHostRetry: Schema.optional(Schema.Boolean),
  supportsToolUpdate: Schema.optional(Schema.Boolean),
  supportsToolInspection: Schema.optional(Schema.Boolean),
  /** Servers from before Simlock hosts ignore `simlockDeviceHosts`. */
  supportsSimlockHosts: Schema.optional(Schema.Boolean),
  hostStatus: DeviceHostStatus,
  hostStatusDetail: Schema.optional(Schema.String),
  hostStatuses: DeviceHostStatuses,
  devices: Schema.Array(DeviceSummary),
  sessions: Schema.Array(DeviceSession),
  bootingDevices: Schema.optional(
    Schema.Array(Schema.Struct({ ...DeviceSummary.fields, threadId: ThreadId })),
  ),
  onboardingCompleted: Schema.Boolean,
  agentAccessEnabled: Schema.Boolean,
  hubBasePath: Schema.String,
  revision: Schema.Int,
};

// Older clients only accept local and SSH hosts in the main list.
const DeviceServiceStateWire = Schema.Struct({
  ...deviceServiceStateFields,
  hosts: Schema.Array(MachineDeviceHostSummary),
  simlockHosts: Schema.optional(Schema.Array(SimlockDeviceHostSummary)),
});
const DeviceServiceStateDecoded = Schema.Struct({
  ...deviceServiceStateFields,
  hosts: Schema.Array(DeviceHostSummary),
});

export const DeviceServiceState = DeviceServiceStateWire.pipe(
  Schema.decodeTo(
    Schema.toType(DeviceServiceStateDecoded),
    SchemaTransformation.transform<
      typeof DeviceServiceStateDecoded.Type,
      typeof DeviceServiceStateWire.Type
    >({
      decode: ({ simlockHosts, ...state }) => ({
        ...state,
        hosts: [...state.hosts, ...(simlockHosts ?? [])],
      }),
      encode: (state) => ({
        ...state,
        hosts: state.hosts.filter(
          (host): host is typeof MachineDeviceHostSummary.Type =>
            host.kind === "local" || host.kind === "ssh",
        ),
        simlockHosts: state.hosts.filter(
          (host): host is typeof SimlockDeviceHostSummary.Type => host.kind === "simlock",
        ),
      }),
    }),
  ),
);
export type DeviceServiceState = typeof DeviceServiceState.Type;

export const DeviceListInput = Schema.Struct({
  updateTool: Schema.optional(Schema.Literals(["hub", "agent"])),
  inspectOnly: Schema.optional(Schema.Boolean),
  retryHostId: Schema.optional(DeviceHostId),
});
export type DeviceListInput = typeof DeviceListInput.Type;

export const DeviceConfigureInput = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  agentAccessEnabled: Schema.optional(Schema.Boolean),
  onboardingCompleted: Schema.optional(Schema.Boolean),
});
export type DeviceConfigureInput = typeof DeviceConfigureInput.Type;

export const DeviceOpenInput = Schema.Struct({
  threadId: ThreadId,
  hostId: Schema.optional(DeviceHostId),
  deviceId: DeviceId,
  platform: DevicePlatform,
  /** Boot the simulator or emulator when it is not running. Defaults to true. */
  boot: Schema.optional(Schema.Boolean),
});
export type DeviceOpenInput = typeof DeviceOpenInput.Type;

export const DeviceCloseInput = Schema.Struct({
  hostId: Schema.optional(DeviceHostId),
  threadId: ThreadId,
  /** Omit to close every device session for the thread. */
  deviceId: Schema.optional(DeviceId),
  /** Also shut the simulator or emulator down. Defaults to false. */
  shutdown: Schema.optional(Schema.Boolean),
});
export type DeviceCloseInput = typeof DeviceCloseInput.Type;

export const DeviceShutdownInput = Schema.Struct({
  hostId: Schema.optional(DeviceHostId),
  deviceId: DeviceId,
  platform: DevicePlatform,
});
export type DeviceShutdownInput = typeof DeviceShutdownInput.Type;

export const DeviceAppearance = Schema.Literals(["light", "dark"]);
export type DeviceAppearance = typeof DeviceAppearance.Type;

export const DeviceTextSize = Schema.Literals(["small", "default", "large", "extra-large"]);
export type DeviceTextSize = typeof DeviceTextSize.Type;

export const DeviceColorFilter = Schema.Literals([
  "none",
  "grayscale",
  "red-green",
  "green-red",
  "blue-yellow",
]);
export type DeviceColorFilter = typeof DeviceColorFilter.Type;

export const DeviceOrientation = Schema.Literals([
  "portrait",
  "landscape_left",
  "portrait_upside_down",
  "landscape_right",
]);
export type DeviceOrientation = typeof DeviceOrientation.Type;

export const DeviceSettings = Schema.Struct({
  appearance: Schema.optional(DeviceAppearance),
  textSize: Schema.optional(DeviceTextSize),
  reduceMotion: Schema.optional(Schema.Boolean),
  increaseContrast: Schema.optional(Schema.Boolean),
  reduceTransparency: Schema.optional(Schema.Boolean),
  showBorders: Schema.optional(Schema.Boolean),
  voiceOver: Schema.optional(Schema.Boolean),
  liquidGlass: Schema.optional(Schema.Literals(["clear", "tinted"])),
  colorFilter: Schema.optional(DeviceColorFilter),
  networkEnabled: Schema.optional(Schema.Boolean),
  location: Schema.optional(
    Schema.NullOr(Schema.Struct({ latitude: Schema.Number, longitude: Schema.Number })),
  ),
});
export type DeviceSettings = typeof DeviceSettings.Type;

export const DeviceForegroundApp = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
});
export type DeviceForegroundApp = typeof DeviceForegroundApp.Type;

export const DeviceDetail = Schema.Struct({
  hostId: DeviceHostId,
  deviceId: DeviceId,
  settings: DeviceSettings,
  foregroundApp: Schema.NullOr(DeviceForegroundApp),
  readAt: Schema.String,
});
export type DeviceDetail = typeof DeviceDetail.Type;

export const DevicePermission = Schema.Literals([
  "camera",
  "microphone",
  "photos",
  "contacts",
  "calendar",
  "reminders",
  "location",
  "notifications",
  "motion",
  "media-library",
  "faceid",
]);
export type DevicePermission = typeof DevicePermission.Type;

const DeviceTarget = {
  hostId: Schema.optional(DeviceHostId),
  deviceId: DeviceId,
};

export const DeviceActionInput = Schema.Union([
  Schema.Struct({
    ...DeviceTarget,
    type: Schema.Literal("setAppearance"),
    value: DeviceAppearance,
  }),
  Schema.Struct({ ...DeviceTarget, type: Schema.Literal("setTextSize"), value: DeviceTextSize }),
  Schema.Struct({
    ...DeviceTarget,
    type: Schema.Literal("setToggle"),
    setting: Schema.Literals([
      "reduceMotion",
      "increaseContrast",
      "reduceTransparency",
      "showBorders",
      "voiceOver",
      "networkEnabled",
    ]),
    value: Schema.Boolean,
  }),
  Schema.Struct({
    ...DeviceTarget,
    type: Schema.Literal("setLiquidGlass"),
    value: Schema.Literals(["clear", "tinted"]),
  }),
  Schema.Struct({
    ...DeviceTarget,
    type: Schema.Literal("setColorFilter"),
    value: DeviceColorFilter,
  }),
  Schema.Struct({
    ...DeviceTarget,
    type: Schema.Literal("setOrientation"),
    value: DeviceOrientation,
  }),
  Schema.Struct({
    ...DeviceTarget,
    type: Schema.Literal("setLocation"),
    latitude: Schema.Number.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
    longitude: Schema.Number.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  }),
  Schema.Struct({ ...DeviceTarget, type: Schema.Literal("clearLocation") }),
  Schema.Struct({
    ...DeviceTarget,
    type: Schema.Literal("setPermission"),
    appId: TrimmedNonEmptyString,
    permission: DevicePermission,
    decision: Schema.Literals(["grant", "revoke", "reset"]),
  }),
  Schema.Struct({ ...DeviceTarget, type: Schema.Literal("openUrl"), url: TrimmedNonEmptyString }),
  Schema.Struct({
    ...DeviceTarget,
    type: Schema.Literal("launchApp"),
    appId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    ...DeviceTarget,
    type: Schema.Literal("terminateApp"),
    appId: TrimmedNonEmptyString,
  }),
  Schema.Struct({ ...DeviceTarget, type: Schema.Literal("shake") }),
  Schema.Struct({
    ...DeviceTarget,
    type: Schema.Literal("sendPush"),
    appId: TrimmedNonEmptyString,
    payload: Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Unknown)]),
  }),
]);
export type DeviceActionInput = typeof DeviceActionInput.Type;
export type DeviceActionType = DeviceActionInput["type"];

export const DeviceDetailInput = Schema.Struct(DeviceTarget);
export type DeviceDetailInput = typeof DeviceDetailInput.Type;

export class DeviceHostUnavailableError extends Schema.TaggedError<DeviceHostUnavailableError>()(
  "DeviceHostUnavailableError",
  {
    hostId: DeviceHostId,
    /** The host's name in Settings, which the message shows instead of its id. */
    hostLabel: Schema.optional(Schema.String),
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.hostLabel ?? `Device host ${this.hostId}`} is unavailable: ${this.reason}`;
  }
}

export class DevicePlatformUnavailableError extends Schema.TaggedError<DevicePlatformUnavailableError>()(
  "DevicePlatformUnavailableError",
  {
    hostId: DeviceHostId,
    platform: DevicePlatform,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `${this.platform} devices are unavailable on host ${this.hostId}: ${this.reason}`;
  }
}

export class DeviceNotFoundError extends Schema.TaggedError<DeviceNotFoundError>()(
  "DeviceNotFoundError",
  {
    hostId: DeviceHostId,
    deviceId: DeviceId,
  },
) {
  override get message(): string {
    return `Device ${this.deviceId} was not found on host ${this.hostId}.`;
  }
}

export class DeviceBootError extends Schema.TaggedError<DeviceBootError>()("DeviceBootError", {
  hostId: DeviceHostId,
  deviceId: DeviceId,
  reason: Schema.Literals(["disk_space", "timeout", "launch_failed"]),
  diagnostics: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const explanation = {
      disk_space: "There is not enough free disk space on its device host.",
      timeout: "The device did not become ready in time.",
      launch_failed: "The simulator or emulator could not start.",
    }[this.reason];
    const summary = `Device ${this.deviceId} failed to boot: ${explanation}`;
    return this.diagnostics
      ? `${summary}\n\n${this.diagnostics}`
      : `${summary} The device host sent no details. Try again or open another device; if it keeps failing, check the device on that host.`;
  }
}

export class DeviceOperationError extends Schema.TaggedError<DeviceOperationError>()(
  "DeviceOperationError",
  {
    operation: Schema.String,
    reason: Schema.Literals([
      "command_failed",
      "request_failed",
      "invalid_payload",
      "settings_failed",
      "hub_rejected",
      "package_manager_missing",
    ]),
    exitCode: Schema.optional(Schema.Number),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const explanation = {
      command_failed: `The device command failed${this.exitCode === undefined ? "" : ` (exit code ${this.exitCode})`}.`,
      request_failed: "Could not communicate with device support. Try refreshing devices.",
      invalid_payload: "The device request could not be encoded.",
      settings_failed: "Could not read or save device settings.",
      hub_rejected: "The device hub could not complete the request.",
      package_manager_missing:
        "Device support needs npm, which is not on the T3 server's PATH. Install npm (it comes with Node.js from nodejs.org), restart T3 Code, then retry.",
    }[this.reason];
    return `Device ${this.operation} failed: ${explanation}`;
  }
}

export class DeviceActionUnavailableError extends Schema.TaggedError<DeviceActionUnavailableError>()(
  "DeviceActionUnavailableError",
  {
    operation: Schema.String,
    platform: DevicePlatform,
    reason: Schema.Literals(["unsupported", "helper_missing"]),
  },
) {
  override get message(): string {
    return this.reason === "helper_missing"
      ? `Device ${this.operation} requires a helper missing from this install. Set up device support again.`
      : `Device ${this.operation} is not supported on ${this.platform}.`;
  }
}

export const DeviceError = Schema.Union([
  DeviceHostUnavailableError,
  DevicePlatformUnavailableError,
  DeviceNotFoundError,
  DeviceBootError,
  DeviceOperationError,
  DeviceActionUnavailableError,
]);
export type DeviceError = typeof DeviceError.Type;

export const DeviceToolListResult = Schema.Struct({
  hostStatuses: DeviceHostStatuses,
  hosts: Schema.Array(DeviceHostSummary),
  devices: Schema.Array(DeviceSummary),
  open: Schema.Array(Schema.Struct({ hostId: DeviceHostId, deviceId: DeviceId })),
});
export type DeviceToolListResult = typeof DeviceToolListResult.Type;

const BootTimeoutSeconds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3600 }));
// MCP advertises the encoded side of decodeTo. Allow the same padding the decoder trims.
const SelectionText = Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/\S/u)).pipe(
  Schema.decodeTo(TrimmedNonEmptyString),
);
const udid = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/;
const SimulatorUdid = Schema.String.check(
  Schema.isPattern(new RegExp(`^\\s*${udid.source}\\s*$`, "u")),
).pipe(
  Schema.decodeTo(TrimmedNonEmptyString.check(Schema.isPattern(new RegExp(`^${udid.source}$`)))),
);
const isSimulatorUdid = Schema.is(SimulatorUdid);

// Fragpipe leaves only RFC 3986 unreserved bytes literal. Reject alternate spellings of a lease.
function isResourceComponent(value: string): boolean {
  if (!value.includes("%")) return /^[A-Za-z0-9._~-]+$/.test(value);
  try {
    const raw = decodeURIComponent(value);
    return (
      raw.trim() === raw &&
      encodeURIComponent(raw).replace(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ) === value
    );
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }
}

/** Explicit overrides for mobile-target v1. Fragpipe resolves mobile.toml and platform defaults. */
export const DeviceSelection = Schema.Struct({
  policy: Schema.Literal("fragpipe"),
  target: Schema.optionalKey(
    Schema.Literals(["auto", "physical", "emulator", "worker", "simulator"]),
  ),
  transport: Schema.optionalKey(
    Schema.Literals(["auto", "usb", "wifi", "emulator", "worker", "x86sim"]),
  ),
  serial: Schema.optionalKey(SelectionText),
  preferSerials: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(/^\S(?:[\s\S]*\S)?$/u))).check(
      Schema.makeFilter(
        (serials) => new Set(serials).size === serials.length || "Duplicate serial.",
        { toJsonSchema: () => ({ uniqueItems: true }) },
      ),
    ),
  ),
  model: Schema.optionalKey(SelectionText),
  avd: Schema.optionalKey(SelectionText),
  simulator: Schema.optionalKey(SimulatorUdid),
  bootTimeoutSeconds: Schema.optionalKey(BootTimeoutSeconds),
});
export type DeviceSelection = typeof DeviceSelection.Type;

/** Successful mobile-target result, before boot. resourceId is the lease key, not an adb serial. */
export const DeviceSelectionMeta = Schema.Struct({
  schema: Schema.Literal(1),
  action: Schema.Literals(["use", "boot"]),
  hostId: ConfiguredDeviceHostId,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  deviceId: DeviceId,
  resourceId: TrimmedNonEmptyString,
  bootTimeoutSeconds: BootTimeoutSeconds,
}).check(
  Schema.makeFilter(({ action, hostId, resourceId }) => {
    const [kind, owner, key, extra] = resourceId.split(":", 4);
    if (!key || extra !== undefined) return false;
    if (kind === "android") return owner === "hw" && action === "use" && isResourceComponent(key);
    if (owner !== hostId) return false;
    if (kind === "x86sim") return isSimulatorUdid(key);
    return (kind === "avd" || kind === "worker") && isResourceComponent(key);
  }),
);
export type DeviceSelectionMeta = typeof DeviceSelectionMeta.Type;

export const DeviceMobileCapability = Schema.Literals([
  "mobile.status",
  "mobile.logs",
  "mobile.debug-file",
]);
export type DeviceMobileCapability = typeof DeviceMobileCapability.Type;

// Bound the trimmed ID, not its padding. JSON Schema patterns count Unicode code points.
const openId = (max: number) =>
  Schema.String.check(
    Schema.isPattern(new RegExp(String.raw`^\s*\S[\s\S]{0,${max - 1}}\s*$`, "u")),
  ).pipe(Schema.decodeTo(TrimmedNonEmptyString.check(Schema.isMaxCodePoints(max))));

const DeviceToolOpenRequest = Schema.Struct({
  // optionalKey keeps the MCP JSON codec from treating an explicit null as omission.
  deviceId: Schema.optionalKey(openId(256)),
  selection: Schema.optionalKey(DeviceSelection),
  platform: Schema.optionalKey(DevicePlatform),
  hostId: Schema.optionalKey(openId(128)),
});

type DeviceToolOpenSelector =
  | { readonly deviceId: DeviceId; readonly selection?: undefined }
  | { readonly selection: DeviceSelection; readonly deviceId?: undefined };

export const DeviceToolOpenInput = DeviceToolOpenRequest.pipe(
  Schema.refine(
    (input): input is typeof DeviceToolOpenRequest.Type & DeviceToolOpenSelector =>
      (input.deviceId === undefined) !== (input.selection === undefined),
    {
      message: "Choose exactly one of deviceId or selection.",
      toJsonSchema: () => ({ oneOf: [{ required: ["deviceId"] }, { required: ["selection"] }] }),
    },
  ),
);
export type DeviceToolOpenInput = typeof DeviceToolOpenInput.Type;

export const DeviceToolOpenResult = Schema.Struct({
  device: DeviceSummary,
  agentDevice: Schema.Struct({
    command: Schema.String,
    targetArgs: Schema.Array(Schema.String),
    session: Schema.String,
  }),
  quickStart: Schema.String,
  selectionMeta: Schema.optional(DeviceSelectionMeta),
  /** Absent means no mobile extensions. Only Android sessions may advertise debug-file. */
  capabilities: Schema.optional(Schema.Array(DeviceMobileCapability)),
}).check(
  Schema.makeFilter(
    ({ device, capabilities }) =>
      device.platform === "android" ||
      !capabilities?.includes("mobile.debug-file") ||
      "The debug marker is Android-only.",
  ),
  Schema.makeFilter(({ device, selectionMeta }) => {
    if (!selectionMeta) return true;
    if (selectionMeta.deviceId !== device.id) return "Selection does not match the opened device.";
    const { resourceId } = selectionMeta;
    if (device.platform === "ios") return !device.physical && resourceId.startsWith("x86sim:");
    return device.physical
      ? resourceId.startsWith("android:hw:")
      : resourceId.startsWith("avd:") || resourceId.startsWith("worker:");
  }),
);
export type DeviceToolOpenResult = typeof DeviceToolOpenResult.Type;

/** Append argv to the returned agentDevice command and targetArgs, in the same session. */
export const DeviceMobileCommand = Schema.Union([
  Schema.Struct({
    platform: DevicePlatform,
    capability: Schema.Literal("mobile.status"),
    argv: Schema.Tuple([
      Schema.Literal("mobile"),
      Schema.Literal("status"),
      Schema.Literal("--json"),
    ]),
  }),
  Schema.Struct({
    platform: DevicePlatform,
    capability: Schema.Literal("mobile.logs"),
    argv: Schema.Tuple([
      Schema.Literal("mobile"),
      Schema.Literal("logs"),
      Schema.Literal("--launch-id"),
      TrimmedNonEmptyString,
    ]),
  }),
  Schema.Struct({
    platform: Schema.Literal("android"),
    capability: Schema.Literal("mobile.debug-file"),
    // Only the app's fixed diagnostic marker. Never accept arbitrary paths or contents.
    argv: Schema.Tuple([
      Schema.Literal("mobile"),
      Schema.Literal("debug-file"),
      Schema.Literals(["create", "remove"]),
      Schema.Literal("--app-id"),
      TrimmedNonEmptyString,
    ]),
  }),
]);
export type DeviceMobileCommand = typeof DeviceMobileCommand.Type;

/** Status of the session's most recent app launch. Null identifiers mean no observed launch. */
export const DeviceMobileStatus = Schema.Struct({
  schema: Schema.Literal(1),
  appId: Schema.NullOr(TrimmedNonEmptyString),
  launchId: Schema.NullOr(TrimmedNonEmptyString),
  pid: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  running: Schema.Boolean,
  foreground: Schema.Boolean,
});
export type DeviceMobileStatus = typeof DeviceMobileStatus.Type;

/** Only this session's requested launch, from launch through the read. */
export const DeviceMobileLogs = Schema.Struct({
  schema: Schema.Literal(1),
  launchId: TrimmedNonEmptyString,
  complete: Schema.Boolean,
  lines: Schema.Array(Schema.String),
});
export type DeviceMobileLogs = typeof DeviceMobileLogs.Type;

/** create reports present=true; remove reports present=false. */
export const DeviceMobileDebugFile = Schema.Struct({
  schema: Schema.Literal(1),
  appId: TrimmedNonEmptyString,
  present: Schema.Boolean,
});
export type DeviceMobileDebugFile = typeof DeviceMobileDebugFile.Type;

/** A retryable disconnect requires a new device_open, never reuse the old session. */
export const DeviceMobileError = Schema.Union([
  Schema.Struct({
    code: Schema.Literal("device_disconnected"),
    retryable: Schema.Boolean,
    sessionEnded: Schema.Literal(true),
  }),
  Schema.Struct({
    code: Schema.Literal("unsupported_capability"),
    capability: DeviceMobileCapability,
    retryable: Schema.Literal(false),
    sessionEnded: Schema.Literal(false),
  }),
  Schema.Struct({
    code: Schema.Literals([
      "device_locked",
      "device_busy",
      "target_not_found",
      "ambiguous_target",
      "identity_conflict",
      "inventory_incomplete",
      "unavailable",
      "offline",
      "unauthorized",
      "invalid_request",
      "invalid_config",
      "invalid_schema",
      "internal",
    ]),
    retryable: Schema.Boolean,
    sessionEnded: Schema.Boolean,
  }),
]);
export type DeviceMobileError = typeof DeviceMobileError.Type;

export const DeviceToolTargetInput = Schema.Struct({
  deviceId: Schema.optional(
    DeviceId.annotate({
      description: "Device. Default: the last one opened here.",
    }),
  ),
  hostId: Schema.optional(DeviceHostId),
});
export type DeviceToolTargetInput = typeof DeviceToolTargetInput.Type;

export const DeviceToolScreenshotResult = Schema.Struct({
  device: DeviceSummary,
  screenshot: Schema.Struct({
    mimeType: Schema.Literal("image/png"),
    data: Schema.String,
    width: Schema.Int,
    height: Schema.Int,
  }),
});
export type DeviceToolScreenshotResult = typeof DeviceToolScreenshotResult.Type;

export const DeviceToolCloseInput = Schema.Struct({
  deviceId: Schema.optional(
    DeviceId.annotate({
      description: "Device to close. None: close all here.",
    }),
  ),
  hostId: Schema.optional(DeviceHostId),
  shutdown: Schema.optional(
    Schema.Boolean.annotate({
      description: "Also turn it off. Default false.",
    }),
  ),
});
export type DeviceToolCloseInput = typeof DeviceToolCloseInput.Type;

export class DeviceToolUnavailableError extends Schema.TaggedError<DeviceToolUnavailableError>()(
  "DeviceToolUnavailableError",
  {
    reason: Schema.String,
    /** Structured policy or session failure; keep the existing tag and readable reason. */
    mobile: Schema.optional(DeviceMobileError),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export const DeviceToolError = Schema.Union([
  DeviceToolUnavailableError,
  DeviceHostUnavailableError,
  DevicePlatformUnavailableError,
  DeviceNotFoundError,
  DeviceBootError,
  DeviceOperationError,
  DeviceActionUnavailableError,
]);
export type DeviceToolError = typeof DeviceToolError.Type;

export function deviceToolInstallMessage(name: string, tool: DeviceToolVersion | undefined) {
  if (!tool) return `Installing ${name}…`;
  const previous =
    tool.runningVersion ??
    [...tool.installedVersions].sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
  return previous && !tool.installedVersions.includes(tool.requiredVersion)
    ? `Updating ${name} from ${previous} to ${tool.requiredVersion}…`
    : `Installing ${name} ${tool.requiredVersion}…`;
}

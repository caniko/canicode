// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect Crypto has no PEM key import or Ed25519 verification.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Keep admission and checkout checks usable without a platform layer.
import * as NodeFSP from "node:fs/promises";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Run,
  type OrchestrationV2PaperclipPolicy,
  PaperclipAdmissionRequestId,
  PaperclipAdmissionThreadId,
  PaperclipSandbox,
  PaperclipTaskSnapshot,
  ProjectId,
  type ProviderDriverKind,
  ProviderInstanceId,
  ProviderOptionSelections,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import route from "../../../../native/canicode-native/src/paperclip-routes.json" with { type: "json" };

// A ceiling, not evidence that the underlying adapter enforces read-only isolation.
export const runtimeMode = Schema.decodeUnknownSync(RuntimeMode)(route.runtimeMode);

export const admissionHeader = "canicode-paperclip-admission";
export const admittedLaunchTool = "t3_paperclip_thread_launch";
export const maxChildren = 6;

const admissionNamespace = "m3-paperclip-launch-v1";
const sha256Hex = (bytes: NodeCrypto.BinaryLike) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

// Keep launch IDs short enough to use in scratch folder names.
export const launchCommandId = (namespace: string, requestId: string) =>
  CommandId.make(`mcp:launch:${sha256Hex(JSON.stringify([namespace, requestId]))}`);

export const startAdmissionCommandId = (requestId: string) =>
  launchCommandId(admissionNamespace, requestId);

const admissionSendNamespace = encodeURIComponent(`${admissionNamespace}:`);
export const admissionSendCommandPrefix = `command:mcp:${admissionSendNamespace}`;

export const admissionSendIds = (threadId: ThreadId, requestId: string) => {
  const suffix = `${encodeURIComponent(threadId)}:thread-send:${encodeURIComponent(requestId)}`;
  return {
    commandId: CommandId.make(`${admissionSendCommandPrefix}${suffix}`),
    messageId: MessageId.make(`message:mcp:${admissionSendNamespace}${suffix}`),
  };
};

export const initialMessageCommandId = (commandId: CommandId) =>
  CommandId.make(`${commandId}:initial-message`);

export const originalRunForMessage = (
  runs: readonly OrchestrationV2Run[],
  messageId: MessageId,
) => {
  let original: OrchestrationV2Run | undefined;
  for (const run of runs) {
    if (
      run.userMessageId === messageId &&
      (original === undefined || run.ordinal < original.ordinal)
    ) {
      original = run;
    }
  }
  return original;
};

/** Server-only message authority, supplied after admission validation or by a trusted worker. */
export const AuthorizedMessageThread = Context.Reference<ThreadId | undefined>(
  "t3/orchestration-v2/PaperclipDispatchPolicy/AuthorizedMessageThread",
  { defaultValue: () => undefined },
);

/** Server-only authority to start a child of this authenticated MCP caller. */
export const AuthorizedDelegationParent = Context.Reference<ThreadId | undefined>(
  "t3/orchestration-v2/PaperclipDispatchPolicy/AuthorizedDelegationParent",
  { defaultValue: () => undefined },
);

const binding = Schema.Struct({
  environmentId: Schema.optional(EnvironmentId),
  projectId: ProjectId,
  projectUpdatedAt: Schema.String,
  workspaceRoot: Schema.String,
  primary: Schema.Struct({
    providerInstanceId: ProviderInstanceId,
    model: Schema.String,
    options: ProviderOptionSelections,
  }),
  requestId: PaperclipAdmissionRequestId,
  canDelegate: Schema.optional(Schema.Boolean),
  expiresAt: Schema.Int,
});
const Admission = Schema.Union([
  Schema.Struct({
    ...binding.fields,
    action: Schema.Literal("start"),
    taskSnapshot: Schema.optional(PaperclipTaskSnapshot),
    sandbox: Schema.optional(PaperclipSandbox),
  }),
  Schema.Struct({
    ...binding.fields,
    action: Schema.Literal("send"),
    taskSnapshot: Schema.optional(Schema.Never),
    sandbox: Schema.optional(Schema.Never),
    threadId: PaperclipAdmissionThreadId,
  }),
]);
export type Admission = typeof Admission.Type;
const decodeAdmission = Schema.decodeUnknownOption(Schema.fromJsonString(Admission));

export function verifyAdmission(
  token: string,
  key: NodeCrypto.KeyObject,
  now: number,
): Admission | undefined {
  const match = /^([\w-]{1,4096})\.([\w-]{86})$/.exec(token);
  if (match === null || key.asymmetricKeyType !== "ed25519" || key.type !== "public") {
    return undefined;
  }
  const [, payload, signature] = match;
  if (payload === undefined || signature === undefined) return undefined;
  const bytes = Buffer.from(signature, "base64url");
  const verifies = (purpose: string) =>
    NodeCrypto.verify(null, Buffer.from(`${purpose}.${payload}`), key, bytes);
  const sandboxed = verifies("canicode-paperclip-sandbox-v1");
  if (!sandboxed && !verifies("canicode-paperclip-launch-v1")) return undefined;
  const decoded = decodeAdmission(Buffer.from(payload, "base64url").toString("utf8"));
  if (decoded._tag === "None") return undefined;
  const admission = decoded.value;
  if (sandboxed !== (admission.sandbox !== undefined)) return undefined;
  return admission.expiresAt > now &&
    admission.expiresAt <= now + 300 &&
    allowedPrimary(admittedSelection(admission), undefined, admission)
    ? admission
    : undefined;
}

class InvalidAdmissionPublicKey extends Schema.TaggedError<
  InvalidAdmissionPublicKey,
  { readonly brand: unique symbol }
>()("InvalidAdmissionPublicKey", { message: Schema.String }) {}

const admissionEnvironment = ConfigProvider.fromEnv({ preserveEmptyStrings: true });

export const admissionPublicKeyFile = Effect.fn("PaperclipDispatchPolicy.admissionPublicKeyFile")(
  function* () {
    const config = yield* ConfigProvider.ConfigProvider;
    // The default environment provider drops literal empty strings.
    const provider = ConfigProvider.orElse(config, admissionEnvironment);
    const key = yield* provider.load(["CANICODE_PAPERCLIP_ADMISSION_PUBLIC_KEY_FILE"]).pipe(
      Effect.mapError(
        () =>
          new InvalidAdmissionPublicKey({
            message: "Could not read the Paperclip admission public key configuration.",
          }),
      ),
    );
    if (key === undefined) return undefined;
    const path = key.value;
    if (path === undefined || path.trim().length === 0) {
      return yield* new InvalidAdmissionPublicKey({
        message: "Expected a Paperclip admission public key path.",
      });
    }
    return path;
  },
);

const loadAdmissionPublicKey = Effect.fn("PaperclipDispatchPolicy.loadAdmissionPublicKey")(
  function* () {
    const invalid = () =>
      new InvalidAdmissionPublicKey({
        message: "The configured Paperclip admission public key is unreadable or invalid.",
      });
    const path = yield* admissionPublicKeyFile();
    if (path === undefined) return null;
    const pem = yield* Effect.tryPromise({
      try: () => NodeFSP.readFile(path, "utf8"),
      catch: invalid,
    });
    if (!pem.trimStart().startsWith("-----BEGIN PUBLIC KEY-----")) return yield* invalid();
    const key = yield* Effect.try({
      try: () => NodeCrypto.createPublicKey({ key: pem, format: "pem" }),
      catch: invalid,
    });
    if (key.asymmetricKeyType !== "ed25519") return yield* invalid();
    return key;
  },
);

export const getPaperclipAdmissionStatus = Effect.fn(
  "PaperclipDispatchPolicy.getPaperclipAdmissionStatus",
)(function* () {
  const key = yield* loadAdmissionPublicKey();
  return {
    admissionRequired: key !== null,
    publicKeyFingerprint:
      key === null ? null : sha256Hex(key.export({ type: "spki", format: "der" })),
  };
});

export const authenticateAdmission = Effect.fn("PaperclipDispatchPolicy.authenticateAdmission")(
  function* (token: string) {
    const key = yield* loadAdmissionPublicKey();
    if (key === null) return undefined;
    return verifyAdmission(token, key, Math.floor((yield* Clock.currentTimeMillis) / 1000));
  },
);

type CheckedDriver = { readonly driverKind: ProviderDriverKind | undefined };

function matchesRoute(
  selection: ModelSelection | undefined,
  effort: string,
  driver?: CheckedDriver,
): boolean {
  const option = selection?.options?.[0];
  return (
    selection?.instanceId === route.provider &&
    selection.model === route.model &&
    selection.options?.length === 1 &&
    option?.id === route.option &&
    option.value === effort &&
    (driver === undefined || driver.driverKind === route.driver)
  );
}

export function allowedChild(
  selection: ModelSelection | undefined,
  driver?: CheckedDriver,
): boolean {
  return matchesRoute(selection, route.effort, driver);
}

export function allowedPrimary(
  selection: ModelSelection | undefined,
  driver?: CheckedDriver,
  policy?: Pick<OrchestrationV2PaperclipPolicy, "taskSnapshot" | "canDelegate" | "sandbox">,
): boolean {
  if (policy?.sandbox !== undefined) {
    return (
      policy.taskSnapshot !== undefined &&
      policy.canDelegate !== true &&
      (allowedChild(selection, driver) ||
        route.sandboxEfforts.some((effort) => matchesRoute(selection, effort, driver)))
    );
  }
  return policy?.taskSnapshot === undefined
    ? allowedChild(selection, driver)
    : policy.canDelegate !== true && matchesRoute(selection, route.justifiedEffort, driver);
}

function admittedSelection(admission: Admission): ModelSelection {
  return {
    instanceId: admission.primary.providerInstanceId,
    model: admission.primary.model,
    options: admission.primary.options,
  };
}

export function matchesPrimary(
  admission: Admission,
  selection: ModelSelection | undefined,
  driver: CheckedDriver,
): selection is ModelSelection {
  return (
    selection !== undefined &&
    allowedPrimary(selection, driver, admission) &&
    modelSelectionsEqual(selection, admittedSelection(admission))
  );
}

export function allowedThreadSelection(
  thread: {
    readonly id: ThreadId;
    readonly paperclipPolicy?: OrchestrationV2PaperclipPolicy | undefined;
  },
  selection: ModelSelection,
  driver?: CheckedDriver,
): boolean {
  const policy = thread.paperclipPolicy;
  if (policy === undefined) return true;
  return (
    modelSelectionsEqual(policy.primary, selection) &&
    (thread.id === policy.rootThreadId
      ? allowedPrimary(selection, driver, policy)
      : policy.taskSnapshot === undefined &&
        policy.canDelegate === true &&
        allowedChild(selection, driver))
  );
}

export const matchesCheckout = Effect.fn("PaperclipDispatchPolicy.matchesCheckout")(
  (
    admission: Pick<Admission, "projectId" | "projectUpdatedAt" | "workspaceRoot">,
    project: { readonly id: ProjectId; readonly updatedAt: string; readonly workspaceRoot: string },
  ) =>
    admission.projectId !== project.id || admission.projectUpdatedAt !== project.updatedAt
      ? Effect.succeed(false)
      : Effect.promise(() =>
          NodeFSP.realpath(project.workspaceRoot).then(
            (path) => path === admission.workspaceRoot,
            () => false,
          ),
        ),
);

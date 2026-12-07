// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect Crypto has no PEM key import or Ed25519 verification.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Keep admission and checkout checks usable without a platform layer.
import * as NodeFSP from "node:fs/promises";
import {
  EnvironmentId,
  type ModelSelection,
  type OrchestrationV2PaperclipPolicy,
  ProjectId,
  type ProviderDriverKind,
  ProviderInstanceId,
  ProviderOptionSelections,
  ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const admissionHeader = "canicode-paperclip-admission";
export const admittedLaunchTool = "t3_paperclip_thread_launch";
export const admissionPublicKeyFile = Config.String(
  "CANICODE_PAPERCLIP_ADMISSION_PUBLIC_KEY_FILE",
).pipe(Effect.orElseSucceed(() => ""));
export const maxChildren = 6;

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
  requestId: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/)),
  expiresAt: Schema.Int,
});
const Admission = Schema.Union([
  Schema.Struct({ ...binding.fields, action: Schema.Literal("start") }),
  Schema.Struct({ ...binding.fields, action: Schema.Literal("send"), threadId: ThreadId }),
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
  if (
    !NodeCrypto.verify(
      null,
      Buffer.from(`canicode-paperclip-launch-v1.${payload}`),
      key,
      Buffer.from(signature, "base64url"),
    )
  ) {
    return undefined;
  }
  const decoded = decodeAdmission(Buffer.from(payload, "base64url").toString("utf8"));
  if (
    decoded._tag === "None" ||
    decoded.value.expiresAt <= now ||
    decoded.value.expiresAt > now + 300
  ) {
    return undefined;
  }
  return decoded.value;
}

export const authenticateAdmission = Effect.fn("PaperclipDispatchPolicy.authenticateAdmission")(
  function* (token: string) {
    const path = yield* admissionPublicKeyFile;
    if (path.length === 0) return undefined;
    const key = yield* Effect.promise(() =>
      NodeFSP.readFile(path, "utf8")
        .then((pem) =>
          pem.trimStart().startsWith("-----BEGIN PUBLIC KEY-----")
            ? NodeCrypto.createPublicKey({ key: pem, format: "pem" })
            : undefined,
        )
        .catch(() => undefined),
    );
    if (key === undefined) return undefined;
    return verifyAdmission(token, key, Math.floor((yield* Clock.currentTimeMillis) / 1000));
  },
);

type CheckedDriver = { readonly driverKind: ProviderDriverKind | undefined };

export function allowedChild(
  selection: ModelSelection | undefined,
  driver?: CheckedDriver,
): boolean {
  if (selection?.instanceId !== "ohmypi" || selection.options?.length !== 1) return false;
  const option = selection.options[0];
  if (option?.id !== "thinking") return false;
  const effort = option.value;
  return (
    ((selection.model === "openai-codex/gpt-6.2-sol" &&
      (effort === "low" || effort === "medium" || effort === "high")) ||
      (selection.model === "openai-codex/gpt-6.2-astra" && effort === "xhigh")) &&
    (driver === undefined || driver.driverKind === "ohmypi")
  );
}

export function allowedPrimary(
  selection: ModelSelection | undefined,
  driver?: CheckedDriver,
): boolean {
  return (
    allowedChild(selection, driver) ||
    (selection?.instanceId === "antigravity" &&
      selection.model === "gemini-4-neon" &&
      selection.options?.length === 1 &&
      selection.options[0]?.id === "thought_level" &&
      selection.options[0]?.value === "high" &&
      (driver === undefined || driver.driverKind === "antigravity"))
  );
}

export function matchesPrimary(
  admission: Admission,
  selection: ModelSelection | undefined,
  driver: CheckedDriver,
): selection is ModelSelection {
  return (
    selection !== undefined &&
    allowedPrimary(selection, driver) &&
    modelSelectionsEqual(selection, {
      instanceId: admission.primary.providerInstanceId,
      model: admission.primary.model,
      options: admission.primary.options,
    })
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
  return thread.id === policy.rootThreadId
    ? allowedPrimary(selection, driver) && modelSelectionsEqual(policy.primary, selection)
    : allowedChild(selection, driver);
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

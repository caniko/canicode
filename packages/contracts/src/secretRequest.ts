import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";
import { SecretReference } from "./secretReference.ts";
import { hasOnlyPairedSurrogates } from "./threadMetadataMcp.ts";

export const CanixSecretCategory = Schema.Literals([
  "signing",
  "ssh",
  "ai",
  "forge",
  "registry",
  "oauth",
  "cloud",
  "dns",
  "app",
  "system",
]);
export type CanixSecretCategory = typeof CanixSecretCategory.Type;

const CANIX_OWNER_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const CANIX_NAME_PATTERN = /^[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?$/;
const CANIX_ENV_VAR_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CANIX_EXPIRES_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ASCII_CONTROL_PATTERN = /[\u0000-\u001F\u007F]/;
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export function isValidCanixSecretExpires(value: string): boolean {
  if (value === "never") return true;
  const match = CANIX_EXPIRES_DATE_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && isLeapYear ? 29 : (DAYS_IN_MONTH[month] ?? 0);
  return day <= maxDay;
}

/** Canonical https:// URL for Bearer verification, or null when invalid. */
export function canonicalizeCanixVerifyUrl(value: string): string | null {
  if (
    value.length === 0 ||
    /\s/.test(value) ||
    ASCII_CONTROL_PATTERN.test(value) ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.length === 0 ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null;
  }
  const canonical = parsed.href;
  if (
    /\s/.test(canonical) ||
    ASCII_CONTROL_PATTERN.test(canonical) ||
    canonical.includes("?") ||
    canonical.includes("#")
  ) {
    return null;
  }
  return canonical;
}

const CanixMetadataLine = TrimmedNonEmptyString.check(
  Schema.isMaxLength(256),
  Schema.makeFilter((value) =>
    !ASCII_CONTROL_PATTERN.test(value) && hasOnlyPairedSurrogates(value)
      ? true
      : "Must be one non-empty line without control characters.",
  ),
);

export const CanixSecretTarget = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(128), Schema.isPattern(CANIX_NAME_PATTERN)),
  category: CanixSecretCategory,
  user: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(128), Schema.isPattern(CANIX_OWNER_PATTERN)),
  ),
  host: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(128), Schema.isPattern(CANIX_OWNER_PATTERN)),
  ),
  rootModule: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(128), Schema.isPattern(CANIX_NAME_PATTERN)),
  ),
  env: Schema.optional(
    Schema.Array(
      TrimmedNonEmptyString.check(Schema.isMaxLength(128), Schema.isPattern(CANIX_ENV_VAR_PATTERN)),
    )
      .check(Schema.isMinLength(1), Schema.isMaxLength(32))
      .check(
        Schema.makeFilter((values) =>
          new Set(values).size === values.length ? true : "env variable names must be distinct.",
        ),
      ),
  ),
  expires: Schema.optional(
    TrimmedNonEmptyString.check(
      Schema.makeFilter((value) =>
        isValidCanixSecretExpires(value)
          ? true
          : 'expires must be "never" or a valid YYYY-MM-DD date.',
      ),
    ),
  ),
  custodian: Schema.optional(CanixMetadataLine),
  project: Schema.optional(CanixMetadataLine),
  verifyUrl: Schema.optional(
    TrimmedNonEmptyString.check(
      Schema.isMaxLength(2048),
      Schema.makeFilter((value) =>
        canonicalizeCanixVerifyUrl(value) !== null
          ? true
          : "verifyUrl must be an https:// URL without credentials, query, fragment, whitespace, or backslashes.",
      ),
    ),
  ),
}).check(
  Schema.makeFilter((target) => {
    const ownerCount =
      (target.user !== undefined ? 1 : 0) +
      (target.host !== undefined ? 1 : 0) +
      (target.rootModule !== undefined ? 1 : 0);
    if (ownerCount !== 1) return "Specify exactly one of user, host, or rootModule.";
    if (target.env !== undefined && target.user === undefined) {
      return "env is only valid when user is set.";
    }
    return true;
  }),
);
export type CanixSecretTarget = typeof CanixSecretTarget.Type;

/** Repo-relative `.age` destination path for card preview and Canix receipt checks. */
export function canixSecretPath(target: CanixSecretTarget): string {
  const fileName = target.name.replaceAll("-", "_");
  if (target.user !== undefined) {
    return `age/secrets/home/${target.user}/${target.category}/${fileName}.age`;
  }
  if (target.host !== undefined) {
    return `age/secrets/root/hosts/${target.host}/${target.category}/${fileName}.age`;
  }
  return `age/secrets/root/modules/${target.category}/${fileName}.age`;
}

/** Validates a single-line Canix secret without trimming leading or trailing spaces. */
export function validateCanixSecretValue(
  value: string,
): "empty" | "multiline" | "surrogate" | null {
  if (value.trim().length === 0) return "empty";
  if (value.includes("\0") || value.includes("\r") || value.includes("\n")) return "multiline";
  if (!hasOnlyPairedSurrogates(value)) return "surrogate";
  return null;
}

export const CanixSecretVerifyStatus = Schema.Literals(["pass", "skipped"]);
export type CanixSecretVerifyStatus = typeof CanixSecretVerifyStatus.Type;

export const CanixSecretRekeyStatus = Schema.Literals(["queued", "pending"]);
export type CanixSecretRekeyStatus = typeof CanixSecretRekeyStatus.Type;

export const CanixSecretUncertainCode = Schema.Literals([
  "interrupted",
  "timed_out",
  "invalid_output",
]);
export type CanixSecretUncertainCode = typeof CanixSecretUncertainCode.Type;

/** Value-free durable outcome recorded on a `canix_secret_request` card. */
export const CanixSecretRegistrationReceipt = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("registered"),
    path: TrimmedNonEmptyString,
    committedSha: TrimmedNonEmptyString,
    verify: CanixSecretVerifyStatus,
    rekey: CanixSecretRekeyStatus,
    opsId: Schema.optional(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    outcome: Schema.Literal("commit_failed"),
    path: TrimmedNonEmptyString,
    code: Schema.Literal("commit_failed"),
    message: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    outcome: Schema.Literal("uncertain"),
    path: TrimmedNonEmptyString,
    code: CanixSecretUncertainCode,
    message: TrimmedNonEmptyString,
  }),
]);
export type CanixSecretRegistrationReceipt = typeof CanixSecretRegistrationReceipt.Type;

/** The http(s) page a secret card may open, or null for anything else. */
export function secretRequestPageUrl(value: string): URL | null {
  // React Native's URL has no `canParse`.
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.host !== "" ? url : null;
  } catch {
    return null;
  }
}

/** Server stores the value under a one-use SecretRef; the thread learns only status. */
export const SecretRequestAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Union([
    Schema.Struct({ type: Schema.Literal("save"), secret: TrimmedNonEmptyString }),
    /** A request with `fields`: one value per field name. */
    Schema.Struct({
      type: Schema.Literal("save"),
      values: Schema.Record(Schema.String, TrimmedNonEmptyString),
    }),
    Schema.Struct({ type: Schema.Literal("decline") }),
    /** Read once through a configured secret provider; only servers advertising `secretRequestReferences` accept it. */
    Schema.Struct({ type: Schema.Literal("reference"), reference: SecretReference }),
    /** Register directly into Canix + agenix for a `canix_secret_request` card; never stored in T3's secret store. */
    Schema.Struct({
      type: Schema.Literal("registerCanix"),
      secret: Schema.RedactedFromValue(Schema.String),
      confirmedVerifyUrl: Schema.optional(Schema.String),
    }),
  ]),
});
export type SecretRequestAnswerInput = typeof SecretRequestAnswerInput.Type;

/** What the agent reads when its card ends without a secret. */
export const SECRET_REQUEST_UNSAVED_NOTE = {
  declined:
    "The user declined. Don't ask for it in chat or another way; say what's blocked and go on without it.",
  cancelled:
    "The card closed with the run. Ask again with a new clientRequestId only if the secret is still needed.",
  timed_out:
    "No answer in time. Don't ask in chat; ask again with a new clientRequestId only if it is still needed.",
} as const;

const SECRET_REQUEST_FAILURE_MESSAGES = {
  load_failed: "Could not load the secret request.",
  not_found: "This secret request no longer exists.",
  already_answered: "This secret request was already answered.",
  fields_mismatch: "This request asks for different values. Update the app and try again.",
  agent_stopped: "The agent that asked has stopped, so this secret can't be used.",
  store_failed: "Could not store the secret.",
  reference_unreadable: "Could not read the secret from the secret provider.",
  record_failed: "Saved the secret, but could not update the request.",
  invalid_ref: "That secretRef is not valid.",
  read_failed: "Could not read the secret.",
  ref_unavailable:
    "That secretRef was already used or does not exist. Ask the user again with request_secret.",
  ref_expired: "That secretRef expired. Ask the user again with request_secret.",
  consume_failed: "Could not use that secretRef. Try again.",
  not_a_file_request:
    'The user did not save this secret for shell use. Ask again with request_secret and delivery: "file".',
  canix_not_configured: "Canix secret registration is not configured on this server.",
  canix_verify_consent_mismatch: "Confirm the verification URL before registering this secret.",
  invalid_secret_value: "Enter a non-empty single-line secret value.",
  canix_in_progress: "This secret registration is already in progress.",
  canix_exists: "That secret already exists in Canix; nothing was written.",
  canix_invalid: "Canix rejected the registration parameters; nothing was written.",
  canix_verify_failed:
    "Verification failed; nothing was written. Check the value and try again, or decline.",
  canix_eval_blocked:
    "Canix could not evaluate the secret encryptor right now; nothing was written.",
  canix_encrypt_failed: "Could not encrypt the secret in Canix; nothing was written.",
  canix_unavailable: "Could not run the Canix secret store on this server; nothing was written.",
} as const;

export const SecretRequestFailureReason = Schema.Literals(
  Object.keys(SECRET_REQUEST_FAILURE_MESSAGES) as Array<
    keyof typeof SECRET_REQUEST_FAILURE_MESSAGES
  >,
);
export type SecretRequestFailureReason = typeof SecretRequestFailureReason.Type;

export class SecretRequestError extends Schema.TaggedError<SecretRequestError>()(
  "SecretRequestError",
  {
    reason: SecretRequestFailureReason,
    /** The secret provider a `reference_unreadable` answer named. */
    provider: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason === "reference_unreadable" && this.provider !== undefined) {
      return `Could not read the secret from the secret provider "${this.provider}". Unlock it and try again, or enter the value.`;
    }
    return SECRET_REQUEST_FAILURE_MESSAGES[this.reason];
  }
}

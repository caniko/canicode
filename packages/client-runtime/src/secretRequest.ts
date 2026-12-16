import { errorDisplayMessage } from "./errors/translatable.ts";
import {
  canixSecretPath,
  SecretReference,
  secretRequestPageUrl,
  validateCanixSecretValue,
  type CanixSecretRegistrationReceipt,
  type OrchestrationV2TurnItem,
  type SecretProviderId,
  type SecretRequestAnswerInput,
  type ServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { builtInSecretProviderDefinitions } from "@t3tools/secret-provider-definitions/registry";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { mFallback, msg, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type SecretRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "secret_request" }
>;

export type CanixSecretRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "canix_secret_request" }
>;

export const canixSecretRequestPrivacyNote = (resolve: M = mFallback) =>
  resolve(
    msg(
      "Encrypts in Canix, commits encrypted files, and queues rekeying; never shown to the agent",
    ),
  );

export interface CanixSecretMetadataRow {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
}

export function canixSecretRequestMetadataRows(
  item: Pick<CanixSecretRequestItem, "canix" | "environmentLabel">,
  environmentLabel: string | undefined,
  resolve: M = mFallback,
): ReadonlyArray<CanixSecretMetadataRow> {
  const rows: Array<CanixSecretMetadataRow> = [];
  const resolvedEnv = environmentLabel?.trim() || item.environmentLabel?.trim();
  if (resolvedEnv) {
    rows.push({ id: "environment", label: resolve(msg("Environment")), value: resolvedEnv });
  }
  rows.push({
    id: "path",
    label: resolve(msg("Destination")),
    value: canixSecretPath(item.canix),
    mono: true,
  });
  if (item.canix.user !== undefined) {
    rows.push({
      id: "owner",
      label: resolve(msg("Home Manager user")),
      value: item.canix.user,
      mono: true,
    });
  } else if (item.canix.host !== undefined) {
    rows.push({
      id: "owner",
      label: resolve(msg("NixOS host")),
      value: item.canix.host,
      mono: true,
    });
  } else if (item.canix.rootModule !== undefined) {
    rows.push({
      id: "owner",
      label: resolve(msg("Root module")),
      value: item.canix.rootModule,
      mono: true,
    });
  }
  rows.push({
    id: "category",
    label: resolve(msg("Category")),
    value: item.canix.category,
    mono: true,
  });
  if (item.canix.env !== undefined && item.canix.env.length > 0) {
    rows.push({
      id: "env",
      label: resolve(msg("Environment exports")),
      value: item.canix.env.join(", "),
      mono: true,
    });
  }
  if (item.canix.expires !== undefined) {
    rows.push({
      id: "expires",
      label: resolve(msg("Expires")),
      value: item.canix.expires,
      mono: true,
    });
  }
  if (item.canix.custodian !== undefined) {
    rows.push({
      id: "custodian",
      label: resolve(msg("Custodian")),
      value: item.canix.custodian,
    });
  }
  if (item.canix.project !== undefined) {
    rows.push({
      id: "project",
      label: resolve(msg("Project")),
      value: item.canix.project,
    });
  }
  return rows;
}

export type CanixSecretRequestDisplay =
  | { readonly kind: "pending" }
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "answered";
      readonly outcome: "registered" | "commit_failed" | "uncertain" | "declined" | "cancelled";
      readonly label: string;
      readonly receipt?: CanixSecretRegistrationReceipt;
    };

const PENDING_CANIX_DISPLAY: CanixSecretRequestDisplay = { kind: "pending" };

export function canixSecretRequestDisplay(
  item: Pick<CanixSecretRequestItem, "canixStatus" | "receipt">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mFallback,
): CanixSecretRequestDisplay {
  if (item.canixStatus === "pending") {
    return visibility === "local"
      ? PENDING_CANIX_DISPLAY
      : {
          kind: "pending-elsewhere",
          label: resolve(msg("Waiting in the original thread")),
        };
  }
  if (item.canixStatus === "registered") {
    const rekeyPending = item.receipt?.outcome === "registered" && item.receipt.rekey === "pending";
    return {
      kind: "answered",
      outcome: "registered",
      label: rekeyPending
        ? resolve(msg("Registered in Canix (rekey pending)"))
        : resolve(msg("Registered in Canix")),
      ...(item.receipt === undefined ? {} : { receipt: item.receipt }),
    };
  }
  if (item.canixStatus === "failed") {
    if (item.receipt?.outcome === "commit_failed") {
      return {
        kind: "answered",
        outcome: "commit_failed",
        label: resolve(msg("Written in Canix, commit failed")),
        receipt: item.receipt,
      };
    }
    return {
      kind: "answered",
      outcome: "uncertain",
      label: resolve(msg("Registration interrupted. Inspect before retrying.")),
      ...(item.receipt === undefined ? {} : { receipt: item.receipt }),
    };
  }
  return {
    kind: "answered",
    outcome: item.canixStatus,
    label: item.canixStatus === "declined" ? resolve(msg("Declined")) : resolve(msg("Cancelled")),
  };
}

export type CanixSecretRequestReply =
  | {
      readonly type: "registerCanix";
      readonly secret: string;
      readonly confirmedVerifyUrl?: string;
    }
  | { readonly type: "decline" };

/** Preserves leading and trailing spaces in the secret; requires exact verifyUrl confirmation. */
export function canixSecretRequestAnswerInput(
  item: Pick<CanixSecretRequestItem, "id" | "threadId" | "canix">,
  reply: CanixSecretRequestReply,
): SecretRequestAnswerInput | null {
  const base = { threadId: item.threadId, turnItemId: item.id };
  if (reply.type === "decline") {
    return { ...base, answer: { type: "decline" } };
  }
  if (validateCanixSecretValue(reply.secret) !== null) return null;
  if (reply.confirmedVerifyUrl !== item.canix.verifyUrl) return null;
  return {
    ...base,
    answer: {
      type: "registerCanix",
      secret: Redacted.make(reply.secret),
      ...(reply.confirmedVerifyUrl === undefined
        ? {}
        : { confirmedVerifyUrl: reply.confirmedVerifyUrl }),
    },
  };
}

/** A `file` request lets the agent's commands read the value, so its card must not promise more. */
export const secretRequestPrivacyNote = (
  item: Pick<SecretRequestItem, "delivery" | "fields">,
  resolve: M = mFallback,
) =>
  item.delivery !== "file"
    ? resolve(msg("Stored securely, never shown to the agent"))
    : item.fields === undefined
      ? resolve(
          msg("Kept out of chat, in a private file this agent's commands can read for 24 hours"),
        )
      : resolve(
          msg("Kept out of chat, in private files this agent's commands can read for 24 hours"),
        );
const SECRET_REQUEST_DEFAULT_PLACEHOLDER = msg("Paste the secret");

export interface SecretRequestInput {
  /** Key in the card's values: the field name, or "" for a request without fields. */
  readonly key: string;
  readonly label: string;
  readonly placeholder: string;
  /** Masked, with a toggle to show it. */
  readonly secret: boolean;
}

export function secretRequestInputs(
  item: Pick<SecretRequestItem, "label" | "placeholder" | "fields">,
  resolve: M = mFallback,
): ReadonlyArray<SecretRequestInput> {
  if (item.fields === undefined) {
    return [
      {
        key: "",
        label: item.label,
        placeholder: item.placeholder ?? resolve(SECRET_REQUEST_DEFAULT_PLACEHOLDER),
        secret: true,
      },
    ];
  }
  return item.fields.map((field) => ({
    key: field.name,
    label: field.label,
    placeholder: field.placeholder ?? "",
    secret: field.secret !== false,
  }));
}

// Backticks, <angle brackets> and markdown link targets (balanced parentheses allowed) keep their
// exact text; a bare link drops trailing sentence punctuation.
const REASON_LINK =
  /`(https?:\/\/[^`\s]+)`|<(https?:\/\/[^>\s]+)>|\]\((https?:\/\/(?:[^()\s]|\([^()\s]*\))+)\)|(https?:\/\/(?:[^\s<>"'`[\]]|\[[^\s<>"'`[\]]*\])+)/giu;
/** Drops trailing sentence punctuation; a `)` stays when the link opened a matching `(`. */
function trimPunctuation(link: string): string {
  let end = link.length;
  while (end > 0 && ".,;:!?)".includes(link[end - 1]!)) {
    const kept = link.slice(0, end);
    if (link[end - 1] === ")" && kept.split("(").length > kept.split(")").length - 1) break;
    end -= 1;
  }
  return link.slice(0, end);
}

/** Drops a closing `*` or `_` run only when the same run opened emphasis before the link and is still open. */
function trimEmphasis(link: string, before: string) {
  const run = /(\*{1,3}|_{1,3})$/u.exec(link)?.[1];
  if (run === undefined) return link;
  const escaped = run.replaceAll("*", "\\*");
  // Nested emphasis (`**_url_**`) opens one run right after another.
  const opener = [...before.matchAll(new RegExp(`(?:^|[\\s(*_])${escaped}(?=\\S|$)`, "gu"))].at(-1);
  if (opener === undefined) return link;
  const closed = new RegExp(`\\S${escaped}(?:[\\s.,;:!?)]|$)`, "u").test(
    before.slice(opener.index + opener[0].length),
  );
  return closed ? link : trimPunctuation(link.slice(0, -run.length));
}

/** The one distinct http(s) link in `reason`, for agents that put it there instead of in `url`. */
function reasonLink(reason: string): string | undefined {
  const raw = Array.from(reason.matchAll(REASON_LINK), (match) => {
    const [, ticked, angled, target, bare] = match;
    if (bare === undefined) return ticked ?? angled ?? target ?? "";
    const before = reason.slice(0, match.index);
    let link = trimPunctuation(bare);
    for (let next = trimEmphasis(link, before); next !== link; next = trimEmphasis(link, before)) {
      link = next;
    }
    return link;
  });
  // Two spellings of one page (`https://a.dev` and `https://a.dev/`) count once.
  const links = new Set(raw.map((link) => secretRequestPageUrl(link)?.href ?? link));
  return links.size === 1 ? [...links][0] : undefined;
}

/** Only http(s), so an agent cannot make the card open another scheme. */
export function secretRequestLink(item: Pick<SecretRequestItem, "url" | "reason">) {
  const raw = item.url ?? reasonLink(item.reason);
  const url = raw === undefined ? null : secretRequestPageUrl(raw);
  return url === null ? null : { href: url.href, host: url.host };
}

export type SecretRequestDisplay =
  | { readonly kind: "pending" }
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "answered";
      readonly outcome: "saved" | "declined" | "ended";
      readonly label: string;
    };

const PENDING_DISPLAY: SecretRequestDisplay = { kind: "pending" };

/**
 * `visibility` is the projected row's: a request inherited from another
 * thread (a fork) can only be answered where it was asked.
 */
export function secretRequestDisplay(
  item: Pick<SecretRequestItem, "secretStatus">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mFallback,
): SecretRequestDisplay {
  switch (item.secretStatus) {
    case "pending":
      return visibility === "local"
        ? PENDING_DISPLAY
        : {
            kind: "pending-elsewhere",
            label: resolve(msg("Waiting for an answer in the original thread")),
          };
    case "saved":
      return {
        kind: "answered",
        outcome: "saved",
        label: resolve(msg("Saved securely and kept private")),
      };
    case "declined":
      return { kind: "answered", outcome: "declined", label: resolve(msg("Declined")) };
    case "cancelled":
      return { kind: "answered", outcome: "ended", label: resolve(msg("Request ended")) };
  }
}

/** A configured secret provider a pending card can read its answer from. */
export interface SecretRequestSource {
  readonly id: SecretProviderId;
  readonly label: string;
  readonly isReference: (reference: string) => boolean;
  readonly referencePlaceholder: string;
  readonly invalidReferenceMessage: string;
}

const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];

// Secret provider packages author this text in English; the same English, translatable here.
const INVALID_REFERENCE_MESSAGES: ReadonlyMap<string, string | Msg> = new Map([
  [
    "Use a 1Password reference like op://vault/item/field.",
    msg`Use a 1Password reference like ${{ example: "op://vault/item/field" }}.`,
  ],
]);

/** A secret provider's `invalidReferenceMessage` in the UI language when it is a known one. */
export function invalidSecretReferenceText(message: string, resolve: M = mFallback): string {
  const translated = INVALID_REFERENCE_MESSAGES.get(message);
  return translated === undefined ? message : resolve(translated);
}
const decodeConfigByKind = new Map(
  builtInSecretProviderDefinitions.definitions.map((definition) => [
    definition.kind,
    Schema.decodeUnknownOption(definition.configSchema),
  ]),
);

/** Empty unless the server accepts reference answers; providers this build cannot read are left out. */
export function secretRequestSources(
  config: Pick<ServerConfig, "secretRequestReferences"> | null | undefined,
  providers: ServerSettings["secretProviders"],
  resolve: M = mFallback,
): ReadonlyArray<SecretRequestSource> {
  if (config?.secretRequestReferences !== true) return NO_SOURCES;
  return configuredSecretSources(providers, resolve);
}

export function configuredSecretSources(
  providers: ServerSettings["secretProviders"],
  resolve: M = mFallback,
): ReadonlyArray<SecretRequestSource> {
  return (Object.keys(providers) as Array<SecretProviderId>).flatMap((id) => {
    const provider = providers[id];
    const definition =
      provider === undefined ? undefined : builtInSecretProviderDefinitions.find(provider.kind);
    if (
      provider === undefined ||
      definition === undefined ||
      decodeConfigByKind.get(definition.kind)?.(provider.config)._tag !== "Some"
    ) {
      return [];
    }
    return [
      {
        id,
        label: provider.label,
        isReference: definition.isReference,
        referencePlaceholder: definition.referencePlaceholder,
        invalidReferenceMessage: invalidSecretReferenceText(
          definition.invalidReferenceMessage,
          resolve,
        ),
      },
    ];
  });
}

const decodeSecretReference = Schema.decodeUnknownOption(SecretReference);

/** The reference `text` names, or undefined when it is not `source`'s syntax. */
export function secretRequestReference(
  source: SecretRequestSource,
  text: string,
): SecretReference | undefined {
  const decoded = decodeSecretReference({ provider: source.id, reference: text.trim() });
  return Option.isSome(decoded) && source.isReference(decoded.value.reference)
    ? decoded.value
    : undefined;
}

/** A card value by input key. Own keys only: a field may be named `constructor`. */
export const secretRequestValue = (values: Readonly<Record<string, string>>, key: string) =>
  Object.hasOwn(values, key) ? (values[key] ?? "") : "";

export type SecretRequestReply =
  /** Keyed by `SecretRequestInput.key`. */
  | { readonly type: "save"; readonly values: Readonly<Record<string, string>> }
  /** Single-value cards only: the server reads it through `source`. */
  | { readonly type: "reference"; readonly source: SecretRequestSource; readonly reference: string }
  | { readonly type: "decline" };

/** Null until every input has a value, or while a reference is not `source`'s syntax. */
export function secretRequestAnswerInput(
  item: Pick<SecretRequestItem, "id" | "threadId" | "label" | "placeholder" | "fields">,
  answer: SecretRequestReply,
): SecretRequestAnswerInput | null {
  const base = { threadId: item.threadId, turnItemId: item.id };
  if (answer.type === "decline") return { ...base, answer: { type: "decline" } };
  if (answer.type === "reference") {
    const reference =
      item.fields === undefined
        ? secretRequestReference(answer.source, answer.reference)
        : undefined;
    return reference === undefined ? null : { ...base, answer: { type: "reference", reference } };
  }
  const entries = secretRequestInputs(item).map(
    (input) => [input.key, secretRequestValue(answer.values, input.key).trim()] as const,
  );
  if (entries.some(([, value]) => value.length === 0)) return null;
  if (item.fields === undefined) {
    return { ...base, answer: { type: "save", secret: entries[0]?.[1] ?? "" } };
  }

  return { ...base, answer: { type: "save", values: Object.fromEntries(entries) } };
}

const USER_FACING_FAILURE_TAGS = new Set(["SecretRequestError", "EnvironmentAuthorizationError"]);

/**
 * Only known server errors pass their message through: anything else (transport or encoding
 * failures) gets the generic copy, so the typed value can never surface in the UI.
 */
export function secretRequestFailureMessage(failure: unknown, resolve: M = mFallback): string {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    typeof failure._tag === "string" &&
    USER_FACING_FAILURE_TAGS.has(failure._tag) &&
    "message" in failure &&
    typeof failure.message === "string" &&
    failure.message.trim().length > 0
  ) {
    return errorDisplayMessage(failure, resolve) ?? failure.message;
  }
  return resolve(msg("Could not answer the request. Try again."));
}

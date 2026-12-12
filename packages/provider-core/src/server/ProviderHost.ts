import type {
  BackgroundScope,
  ChatAttachment,
  ChatImageAttachment,
  RuntimeMode,
  ServerSettings,
  ServerSettingsError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { ProviderCompatibilityLookup } from "./compatibility.ts";
import type { ProviderCredentialError } from "./errors.ts";

export interface ProviderHostPaths {
  readonly cwd: string;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly providerStatusCacheDir: string;
  /** Where chat attachments are stored; agents that sandbox file reads must be granted it. */
  readonly attachmentsDir: string;
}

export interface ProviderCredentials {
  /** Instances whose bindings are equal share these credentials. */
  readonly binding: { readonly owner: "t3"; readonly key: string };
  readonly get: Effect.Effect<Option.Option<Uint8Array>, ProviderCredentialError>;
  readonly set: (credentials: Uint8Array) => Effect.Effect<void, ProviderCredentialError>;
  readonly remove: Effect.Effect<void, ProviderCredentialError>;
}

export interface AcpWireSession {
  readonly baseUrl: string;
  readonly token: string;
  readonly version: string;
  readonly config: string;
  readonly turn: (action: "begin" | "finish" | "finish_cancelled" | "cancel") => Effect.Effect<
    {
      readonly failure: string | null;
      readonly effectiveEffort: string | null;
      readonly visualHeuristic?: string | null;
      readonly usage: {
        readonly inputTokens: number | null;
        readonly outputTokens: number | null;
        readonly cachedReadTokens: number | null;
        readonly cachedWriteTokens: number | null;
        readonly thoughtTokens: number | null;
      } | null;
    },
    Error
  >;
}

export class ProviderHost extends Context.Service<
  ProviderHost,
  {
    readonly paths: ProviderHostPaths;
    readonly openAcpWire?: (input: {
      instanceId: string;
      binary: string;
      runtimeMode: RuntimeMode;
      threadId: string;
      effort?: string;
      model?: string;
    }) => Effect.Effect<AcpWireSession, Error, Scope.Scope>;
    readonly settings: {
      readonly get: Effect.Effect<ServerSettings, ServerSettingsError>;
      /** Runs `use` on a settings snapshot that no settings write can change until it finishes. */
      readonly withSnapshot: <A, E, R>(
        use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
      ) => Effect.Effect<A, E | ServerSettingsError, R>;
      readonly changes: Stream.Stream<ServerSettings>;
      /** Changes buffered from the moment the scoped subscription is acquired. */
      readonly subscribe: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
      /** Set when managed enterprise policy caps the runtime mode and locks provider environments. */
      readonly managedRuntimeModeCeiling?: RuntimeMode | undefined;
    };
    readonly shouldRunBackgroundWork: (scope: BackgroundScope) => Effect.Effect<boolean>;
    /** Completes once server startup finishes; first provider checks wait for it. */
    readonly awaitServerReady?: Effect.Effect<void>;
    /** Absolute attachment path, or null if the ID does not resolve inside attachmentsDir. */
    readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
    readonly resolveExtractedTextPath?: (path: string) => Effect.Effect<string | undefined>;
    /** Writes an agent-produced image into attachmentsDir; null when invalid, oversized or unwritable. */
    readonly persistImageAttachment?: (input: {
      readonly threadId: string;
      readonly messageId: string;
      readonly index: number;
      readonly mimeType: string;
      readonly base64: string;
    }) => Effect.Effect<ChatImageAttachment | null>;
    /**
     * Counts a running agent for local server discovery, so listeners carrying its
     * T3CODE_THREAD_ID show under its thread. Call the returned function when it stops.
     */
    readonly trackAgent?: () => () => void;
    readonly credentials: (
      namespace: string,
      bindingId: string,
    ) => Effect.Effect<ProviderCredentials>;
    /** A driver declares its minimum version in the policy and asks here, not in a constant. */
    readonly compatibility: ProviderCompatibilityLookup;
  }
>()("@t3tools/provider-core/server/ProviderHost") {}

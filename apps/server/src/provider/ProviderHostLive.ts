import {
  ChatAttachmentId,
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { ProviderCredentialError } from "@t3tools/provider-core/server/errors";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import {
  chatAttachmentStableKey,
  createDeterministicAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import { CanicodeNativeClient, NativeError } from "../native/CanicodeNativeClient.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerLifecycleEvents from "../serverLifecycleEvents.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DocumentText from "./DocumentText.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderCredentialStore from "./ProviderCredentialStore.ts";

const IMAGE_EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export const layer = Layer.effect(
  ProviderHost.ProviderHost,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const digest = yield* Digest.Digest;
    const fileSystem = yield* FileSystem.FileSystem;
    const native = Option.getOrUndefined(yield* Effect.serviceOption(CanicodeNativeClient));
    const sink = Option.getOrUndefined(yield* Effect.serviceOption(EventSinkV2));
    const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
    // Optional so standalone provider layers in tests probe at once.
    const lifecycleEvents = yield* Effect.serviceOption(
      ServerLifecycleEvents.ServerLifecycleEvents,
    );
    // Optional so hosts built without the preview layer still construct.
    const portDiscovery = yield* Effect.serviceOption(PortScanner.PortDiscovery);
    // Optional like the services above; without it the bundled policy still applies.
    const manifest = yield* Effect.serviceOption(ModelManifest.ModelManifest);
    const currentManifest = Option.match(manifest, {
      onNone: () => Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      onSome: (service) => service.current,
    });
    return ProviderHost.ProviderHost.of({
      ...(native === undefined
        ? {}
        : {
            openAcpWire: (input) =>
              Effect.acquireRelease(
                Effect.gen(function* () {
                  const { threadId, instanceId: _, ...wire } = input;
                  if (!threadId) return yield* native.openWire(wire);
                  if (!sql || !sink)
                    return yield* new NativeError({
                      op: "policy.admission",
                      reason: "unavailable",
                    });
                  const [task] = yield* sql<{
                    role: string;
                    payload_json: string | null;
                    active: number;
                  }>`
              SELECT t.role, e.payload_json, (w.active_task_id=t.task_id AND w.lease_epoch=t.lease_epoch
                AND t.state IN ('running','launching','reserved','checkpointed')) AS active FROM core_task t
              JOIN core_work_item w USING(work_item_id)
              LEFT JOIN core_event e ON e.event_id='prediction:' || t.task_id
              WHERE t.task_id=${threadId}`;
                  if (task && (!task.active || (task.role !== "main" && !task.payload_json)))
                    return yield* new NativeError({ op: "policy.admission", reason: "protocol" });
                  return yield* native.openWire({
                    ...wire,
                    ...(task?.payload_json ? { admission: task.payload_json } : {}),
                  });
                }),
                ({ sessionId }) =>
                  native.wireTurn({ sessionId, action: "close" }).pipe(Effect.ignore),
              ).pipe(
                Effect.map((endpoint) => ({
                  ...endpoint,
                  turn: (action: Parameters<ProviderHost.AcpWireSession["turn"]>[0]) =>
                    native.wireTurn({ sessionId: endpoint.sessionId, action }).pipe(
                      Effect.tap(({ requests }) => {
                        if (!input.threadId || !sink || !requests.length) return Effect.void;
                        const thread = input.threadId;
                        return sink.core.pipe(
                          Effect.flatMap((core) =>
                            core.recordUsage(thread, input.instanceId, requests),
                          ),
                        );
                      }),
                    ),
                })),
              ),
          }),
      compatibility: Effect.fn("ProviderHost.compatibility")(function* (driver, version) {
        return ModelManifest.providerCompatibility(yield* currentManifest, driver, version);
      }),
      paths: {
        cwd: config.cwd,
        baseDir: config.baseDir,
        stateDir: config.stateDir,
        providerStatusCacheDir: config.providerStatusCacheDir,
        attachmentsDir: config.attachmentsDir,
      },
      settings: {
        get: serverSettings.getSettings,
        withSnapshot: serverSettings.withSettingsSnapshot,
        changes: serverSettings.streamChanges,
        subscribe: serverSettings.subscribeChanges,
        ...(serverSettings.managedPolicy?.limits?.maxRuntimeMode === undefined
          ? {}
          : { managedRuntimeModeCeiling: serverSettings.managedPolicy.limits.maxRuntimeMode }),
      },
      shouldRunBackgroundWork: backgroundPolicy.shouldRunScopeWork,
      ...Option.match(lifecycleEvents, {
        onNone: () => ({}),
        onSome: (events) => ({ awaitServerReady: events.awaitReady }),
      }),
      ...Option.match(portDiscovery, {
        onNone: () => ({}),
        onSome: (discovery) => ({ trackAgent: discovery.trackAgent }),
      }),
      resolveAttachmentPath: (attachment) =>
        resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment }),
      persistImageAttachment: Effect.fn("ProviderHost.persistImageAttachment")(
        function* (input) {
          if (!isProviderSendTurnSupportedImageMimeType(input.mimeType)) return null;
          const bytes = yield* Effect.fromResult(Base64.decode(input.base64));
          if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) return null;
          const rawId = createDeterministicAttachmentId(
            input.threadId,
            chatAttachmentStableKey(input.messageId, input.index, bytes),
          );
          if (rawId === null) return null;
          const persisted = {
            type: "image" as const,
            id: ChatAttachmentId.make(rawId),
            name: `image-${input.index + 1}.${IMAGE_EXTENSION_BY_MIME[input.mimeType.toLowerCase()] ?? "png"}`,
            mimeType: input.mimeType.toLowerCase(),
            sizeBytes: bytes.byteLength,
          };
          const filePath = resolveAttachmentPath({
            attachmentsDir: config.attachmentsDir,
            attachment: persisted,
          });
          if (filePath === null) return null;
          yield* fileSystem.writeFile(filePath, bytes);
          return persisted;
        },
        (effect, input) =>
          effect.pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not persist agent-produced image", {
                threadId: input.threadId,
                cause,
              }).pipe(Effect.as(null)),
            ),
          ),
      ),
      // DocumentText owns the path-resolution span.
      resolveExtractedTextPath: Effect.fnUntraced(
        function* (path) {
          return yield* DocumentText.resolveExtractedTextPath(path);
        },
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      ),
      credentials: Effect.fn("ProviderHost.credentials")(function (namespace, bindingId) {
        return ProviderCredentialStore.make(namespace, bindingId).pipe(
          Effect.map((store) => ({
            binding: store.binding,
            get: store.get.pipe(
              Effect.mapError((cause) => new ProviderCredentialError({ operation: "get", cause })),
            ),
            set: (credentials: Uint8Array) =>
              store
                .set(credentials)
                .pipe(
                  Effect.mapError(
                    (cause) => new ProviderCredentialError({ operation: "set", cause }),
                  ),
                ),
            remove: store.remove.pipe(
              Effect.mapError(
                (cause) => new ProviderCredentialError({ operation: "remove", cause }),
              ),
            ),
          })),
          Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
          Effect.provideService(Digest.Digest, digest),
        );
      }),
    });
  }),
);

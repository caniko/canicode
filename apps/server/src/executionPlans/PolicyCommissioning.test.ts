import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  PolicyCommissioningReport,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import * as Acp from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Sessions from "@t3tools/provider-core/server/McpProviderSessions";
import { OhMyPiSettings } from "@t3tools/provider-ohmypi/settings";
import { makeOhMyPiAdapterV2 } from "@t3tools/provider-ohmypi/testing";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import capabilities from "../../../../config/canicode/policy-packs/openai-astra-sol/capabilities.json" with { type: "json" };
import manifest from "../../../../config/canicode/policy-packs/openai-astra-sol/manifest.json" with { type: "json" };
import policy from "../../../../config/canicode/policy-packs/openai-astra-sol/policy.json" with { type: "json" };
import * as Native from "../native/CanicodeNativeClient.ts";
import * as Adapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Registry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Commissioning from "./PolicyCommissioning.ts";

const decodeOmpSettings = Schema.decodeEffect(OhMyPiSettings);
const decodeProvider = Schema.decodeEffect(ServerProvider);
const isReport = Schema.is(PolicyCommissioningReport);
const astra = "openai-codex/gpt-6.3-astra";
const sol = "openai-codex/gpt-6.2-sol";
const neon = "antigravity/gemini-4-neon";
const instanceId = ProviderInstanceId.make("ohmypi");
const projectId = ProjectId.make("diagnostics");
const timestamp = "2026-01-01T00:00:00.000Z";
const platform = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  Sessions.layer,
);
const template = new URL(
  "../../../../config/canicode/policy-packs/openai-astra-sol/",
  import.meta.url,
);

const report = Effect.fn("test.report")(function* (
  options: {
    readonly pack?: string | null;
    readonly models?: readonly string[];
    readonly socketMode?: number;
    readonly projectEnabled?: boolean;
    readonly snapshot?: string;
    readonly nativeModels?: readonly string[];
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const pack = options.pack === undefined ? yield* path.fromFileUrl(template) : options.pack;
  const environment = pack === null ? {} : { CANICODE_POLICY_PACK: pack };
  const launcher = `/nix/store/${"a".repeat(32)}-omp-read-only/bin/omp-read-only`;
  const scoped = `/nix/store/${"b".repeat(32)}-omp-scoped/bin/omp-scoped`;
  const socket = "/run/user/45678/fleetix-agent-proxy/";
  const info = yield* fs.stat(root);
  const adapter = yield* makeOhMyPiAdapterV2({
    instanceId,
    settings: yield* decodeOmpSettings({}),
    selfInvocation: { command: "t3", entrypoint: undefined },
    environment,
    hostEnvironment: {
      ...environment,
      HOME: root,
      CANICODE_OMP_READ_ONLY_LAUNCHER: launcher,
      CANICODE_OMP_READ_ONLY_ROOT: root,
      CANICODE_OMP_SCOPED_LAUNCHER: scoped,
      CANICODE_OMP_SCOPED_ROOT: root,
    },
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.UserId, 45678),
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      realPath: (file) =>
        file === launcher || file === scoped || file.startsWith(socket)
          ? Effect.succeed(file)
          : fs.realPath(file),
      stat: (file) => {
        if (file === launcher || file === scoped) {
          return Effect.succeed({ ...info, type: "File" as const, mode: 0o555 });
        }
        if (file === `${socket}worker-google.sock` || file === `${socket}paperclip-omp.sock`) {
          return Effect.succeed({
            ...info,
            type: "Socket" as const,
            uid: Option.some(45678),
            mode: options.socketMode ?? 0o600,
          });
        }
        return fs.stat(file);
      },
    }),
    Effect.provide(Layer.merge(Layer.mock(Acp.AcpRegistryCatalog)({}), TestProviderHost.layer())),
  );
  const provider = yield* decodeProvider({
    instanceId,
    driver: ProviderDriverKind.make("ohmypi"),
    installed: true,
    enabled: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: timestamp,
    models: (options.models ?? [astra, sol, neon]).map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
  });
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: root,
    scripts: [],
    defaultModelSelection: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    deletedAt: null,
  };
  const { snapshot } = options;
  const result = yield* Effect.gen(function* () {
    return yield* (yield* Commissioning.PolicyCommissioning).getReport(projectId);
  }).pipe(
    Effect.provide(Commissioning.layer),
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(Projects.ProjectService)({ getById: () => Effect.succeedSome(project) }),
        ServerSettings.layerTest({
          providerInstances: { [instanceId]: { driver: provider.driver, enabled: true } },
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [instanceId]: { enabled: options.projectEnabled ?? true } },
            },
          },
        }),
        Layer.mock(Registry.ProviderRegistry)({
          getProviders: Effect.succeed([
            provider,
            {
              ...provider,
              instanceId: ProviderInstanceId.make("other"),
              models: [{ slug: sol, name: sol, isCustom: false, capabilities: null }],
            },
          ]),
        }),
        Adapters.layerSingle(adapter),
        snapshot === undefined
          ? Native.CanicodeNativeClient.layerDisabled
          : Layer.mock(Native.CanicodeNativeClient)({
              hasTransport: true,
              allowedCidrs: undefined,
              evaluatePolicy: ({ operation }) => {
                if (operation !== "check_commissioning")
                  return Effect.die("Unexpected policy action");
                return Effect.succeed({
                  pack: manifest.packId,
                  version: manifest.packVersion,
                  snapshot,
                  result: {
                    enabled: true,
                    routingMode: "enabled",
                    models: options.nativeModels ?? [astra, sol],
                    primaryModel: astra,
                  },
                });
              },
            }),
      ),
    ),
  );
  expect(isReport(result)).toBe(true);
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain(root);
  expect(serialized).not.toMatch(/\/nix\/store|\/run\/user|45678|\.sock|fleetix-agent-proxy/);
  return result;
});

it.effect("keeps the shipped pack disabled even with both exact slugs available", () =>
  Effect.gen(function* () {
    const result = yield* report();
    expect(result).toMatchObject({
      policyPackId: "openai-astra-sol",
      enabled: false,
      commissioned: false,
      routingMode: "observation_only",
      modelSlugMismatches: [],
      readOnlyProfile: { available: false },
      scopedProfile: { available: false },
    });
    expect(policy.settings.commissioning_required).toBe(true);
    for (const route of capabilities.routes) {
      expect(route.provider).toBe("openai-codex");
      expect(route.account_available).toBe("unknown");
      expect(route.exact_input_count).toBe("unknown");
    }
  }).pipe(Effect.provide(platform)),
);

it.effect("does not borrow a slug from a different OMP instance or accept a prefix alias", () =>
  Effect.gen(function* () {
    const result = yield* report({ models: ["openai/gpt-6.3-astra"] });
    expect(result.modelSlugMismatches).toEqual([astra, sol]);
    expect((yield* report({ models: [astra] })).modelSlugMismatches).toEqual([sol]);
    expect((yield* report({ projectEnabled: false })).modelSlugMismatches).toEqual([astra, sol]);
  }).pipe(Effect.provide(platform)),
);

it.effect("reports only validated Nix isolation models and efforts, never host details", () =>
  Effect.gen(function* () {
    const result = yield* report({ pack: null });
    expect(result.policyPackId).toBeNull();
    expect(result.commissioned).toBe(false);
    expect(result.readOnlyProfile).toEqual({
      available: true,
      model: neon,
      efforts: ["low", "high"],
      reason: null,
    });
    expect(result.scopedProfile).toEqual({
      available: true,
      model: astra,
      efforts: ["medium", "high", "xhigh"],
      reason: null,
    });
    const invalid = yield* report({ pack: null, socketMode: 0o660 });
    for (const profile of [invalid.readOnlyProfile, invalid.scopedProfile]) {
      expect(profile).toEqual({
        available: false,
        model: null,
        efforts: [],
        reason: expect.any(String),
      });
    }
    const missing = yield* report({ pack: null, models: [astra] });
    expect(missing.readOnlyProfile.available).toBe(false);
    expect(missing.scopedProfile.available).toBe(true);
  }).pipe(Effect.provide(platform)),
);

it.effect("fails closed without leaking a missing pack path or an unsafe display ID", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const pack = yield* fs.makeTempDirectoryScoped();
    const missing = yield* report({ pack: path.join(pack, "private") });
    expect(missing.policyPackId).toBeNull();
    expect(missing.commissioned).toBe(false);
    expect(JSON.stringify(missing)).not.toContain(pack);
    yield* fs.writeFileString(path.join(pack, "manifest.json"), JSON.stringify(manifest));
    yield* fs.writeFileString(path.join(pack, "policy.json"), JSON.stringify(policy));
    yield* fs.writeFileString(
      path.join(pack, "capabilities.json"),
      JSON.stringify({
        ...capabilities,
        routes: capabilities.routes.map((route) => ({
          ...route,
          display_model_id:
            route.route_id === "primary"
              ? `${pack}/private.sock`
              : "openai-codex/gpt-45678-worker-google.sock",
        })),
      }),
    );
    const invalid = yield* report({ pack });
    expect(invalid.modelSlugMismatches).toEqual([
      "Invalid display model ID",
      "Invalid display model ID",
    ]);
    expect(JSON.stringify(invalid)).not.toContain(pack);
  }).pipe(Effect.provide(platform)),
);

it.effect("uses pinned routes after the active pack is replaced or removed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const empty = yield* fs.makeTempDirectoryScoped();
    for (const pack of [yield* (yield* Path.Path).fromFileUrl(template), empty]) {
      const result = yield* report({
        pack,
        snapshot: "pinned-before-replacement",
        nativeModels: [astra, "openai-codex/gpt-45678-worker-google.sock"],
        models: [sol],
      });
      expect(result).toMatchObject({
        policyPackId: manifest.packId,
        enabled: true,
        commissioned: false,
        routingMode: "enabled",
        modelSlugMismatches: [astra, "Invalid display model ID"],
      });
    }
  }).pipe(Effect.provide(platform)),
);

it.effect(
  "requires supported observations and a native decision for the same pinned snapshot",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const pack = yield* fs.makeTempDirectoryScoped();
      const pin = Effect.fnUntraced(function* (file: string, value: unknown) {
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        yield* fs.writeFile(path.join(pack, file), bytes);
        return yield* digest.digestHex(Digest.sha256, bytes);
      });
      const policyHash = yield* pin("policy.json", {
        ...policy,
        settings: {
          ...policy.settings,
          enabled: true,
          routing: { ...policy.settings.routing, mode: "enabled" },
          objective_budget_usd_micros: "50000",
        },
      });
      for (const [available, exact] of [
        ["supported", "supported"],
        ["unknown", "supported"],
        ["supported", "unknown"],
      ] as const) {
        const capsHash = yield* pin("capabilities.json", {
          ...capabilities,
          account_verified: true,
          production_ready: true,
          observed_at: timestamp,
          canicode_commit: "test",
          adapter_version: "test",
          routes: capabilities.routes.map((route) => ({
            ...route,
            account_available: route.route_id === "budget" ? available : "supported",
            exact_input_count: route.route_id === "budget" ? exact : "supported",
          })),
        });
        const snapshot = yield* pin("manifest.json", {
          ...manifest,
          fileDigests: {
            ...manifest.fileDigests,
            "policy.json": policyHash,
            "capabilities.json": capsHash,
          },
        });
        const result = yield* report({ pack, snapshot });
        expect(result.enabled).toBe(true);
        if (available === "unknown" || exact === "unknown") {
          expect(result.commissioned).toBe(false);
          continue;
        }
        expect(result.commissioned).toBe(true);
        expect((yield* report({ pack, snapshot, nativeModels: [astra] })).commissioned).toBe(false);
        expect((yield* report({ pack })).commissioned).toBe(false);
        expect((yield* report({ pack, snapshot: "stale" })).commissioned).toBe(false);
        expect((yield* report({ pack, snapshot, models: [astra] })).commissioned).toBe(false);
        yield* fs.writeFileString(path.join(pack, "capabilities.json"), "\n", { flag: "a" });
        expect((yield* report({ pack, snapshot })).commissioned).toBe(false);
      }
    }).pipe(Effect.provide(platform)),
);

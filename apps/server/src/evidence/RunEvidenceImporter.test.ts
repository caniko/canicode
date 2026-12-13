// @effect-diagnostics nodeBuiltinImport:off - Compute fixture checksums independently of the importer.
import * as NodeCrypto from "node:crypto";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ImportedRunEvidence,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";
import { ASSET_ROUTE_PREFIX, resolveAsset } from "../assets/AssetAccess.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import { readMediaFileHeader } from "../assets/MediaFile.ts";
import * as NativeAppIconResolver from "../assets/NativeAppIconResolver.ts";
import * as WorkspacePreviewRevisions from "../assets/WorkspacePreviewRevisions.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as EvidenceHandlers from "../mcp/toolkits/evidence/handlers.ts";
import { EvidenceToolkit } from "../mcp/toolkits/evidence/tools.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as RunEvidenceImporter from "./RunEvidenceImporter.ts";
import * as RunEvidenceStore from "./RunEvidenceStore.ts";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "run-evidence-" });
  const write = Effect.fn("RunEvidenceTest.write")(function* (
    name: string,
    value: string | Uint8Array,
  ) {
    const file = path.join(root, name);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* typeof value === "string" ? fs.writeFileString(file, value) : fs.writeFile(file, value);
  });
  const importer = yield* RunEvidenceImporter.RunEvidenceImporter;
  return { fs, path, root, write, importer };
});
const layerImporter = RunEvidenceImporter.layer.pipe(Layer.provideMerge(NodeServices.layer));
const gitSha = "1234567890123456789012345678901234567890";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
const sha = (bytes: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const fragpipe = { run: 1, status: "Pass", label: "MATCH_COMPLETE", duration_secs: 15 };
const serial = "private-device-42";
const target = `target=Device\npackage=com.acme.game\nactivity=.MainActivity\nadb_serial=Some("${serial}")\n`;

it.effect("imports a Fragpipe LAN report and its peer logs", () =>
  Effect.gen(function* () {
    const { root, write, importer } = yield* fixture;
    yield* write("report.json", JSON.stringify(fragpipe));
    yield* write("listener.log", "listener ready\n");
    yield* write("remote.log", "match complete\n");
    const run = yield* importer.inspect({ root, reportPath: "report.json" });
    expect(run).toMatchObject({
      producer: "fragpipe",
      command: "fragpipe direct-1v1",
      target: { kind: "lan" },
      runnerOutcome: "pass",
      evidenceCompleteness: "complete",
    });
    expect(run.artifacts.map((artifact) => artifact.relativePath)).toEqual([
      "report.json",
      "listener.log",
      "remote.log",
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerImporter)),
);

it.effect("imports every numbered tournament peer log without guessing the expected count", () =>
  Effect.gen(function* () {
    const { root, write, importer } = yield* fixture;
    const input = { root, reportPath: "run-01/report.json" };
    yield* write(input.reportPath, JSON.stringify(fragpipe));
    for (const peer of [1, 2, 3]) yield* write(`run-01/peer-${peer}.log`, `peer ${peer}\n`);
    const ambiguous = yield* importer.inspect(input);
    expect(ambiguous).toMatchObject({
      command: "fragpipe tournament",
      evidenceCompleteness: "incomplete",
      missingArtifacts: ["fragpipe:peer-count"],
    });
    expect(ambiguous.artifacts.map((artifact) => artifact.relativePath)).toEqual([
      input.reportPath,
      "run-01/peer-1.log",
      "run-01/peer-2.log",
      "run-01/peer-3.log",
    ]);
    yield* write(input.reportPath, JSON.stringify({ ...fragpipe, peer_count: 4 }));
    expect(yield* importer.inspect(input)).toMatchObject({
      evidenceCompleteness: "incomplete",
      missingArtifacts: ["run-01/peer-0.log"],
    });
    yield* write("run-01/peer-0.log", "host\n");
    yield* write(input.reportPath, JSON.stringify(fragpipe));
    expect(yield* importer.inspect(input)).toMatchObject({
      evidenceCompleteness: "incomplete",
      missingArtifacts: ["fragpipe:peer-count"],
    });
    expect(yield* importer.inspect({ ...input, expectedPeerCount: 3 })).toMatchObject({
      evidenceCompleteness: "incomplete",
      missingArtifacts: ["fragpipe:peer-count"],
    });
    expect(yield* importer.inspect({ ...input, expectedPeerCount: 4 })).toMatchObject({
      evidenceCompleteness: "complete",
      missingArtifacts: [],
    });
    yield* write(input.reportPath, JSON.stringify({ ...fragpipe, peer_count: 4 }));
    expect(yield* Effect.flip(importer.inspect({ ...input, expectedPeerCount: 3 }))).toMatchObject({
      reason: "invalid_report",
    });
    yield* write("run-01/peer-4.log", "unexpected peer\n");
    expect(yield* importer.inspect(input)).toMatchObject({
      evidenceCompleteness: "incomplete",
      missingArtifacts: ["fragpipe:peer-count"],
    });
  }).pipe(Effect.scoped, Effect.provide(layerImporter)),
);

it.effect(
  "keeps a passing Android run incomplete without its screenshot and redacts its serial",
  () =>
    Effect.gen(function* () {
      const { root, write, importer } = yield* fixture;
      const runDir = "logs/fragpipe/1796650000_android-ui/run-1/";
      yield* write(
        `${runDir}report.json`,
        JSON.stringify({ ...fragpipe, label: `LANDSCAPE_SCREENSHOT:${serial}` }),
      );
      yield* write(`${runDir}target.txt`, target);
      yield* write(`${runDir}android-logcat.log`, "12-07 10:00:00.000 I Fragpipe : ready\n");
      const run = yield* importer.inspect({ root, reportPath: `${runDir}report.json` });
      expect(run).toMatchObject({
        runnerOutcome: "pass",
        evidenceCompleteness: "incomplete",
        missingArtifacts: [`${runDir}screenshot.png`],
        target: { kind: "device", appId: "com.acme.game", activity: ".MainActivity" },
      });
      expect(JSON.stringify(run)).not.toContain(serial);
      expect(run.artifacts).toContainEqual(
        expect.objectContaining({ relativePath: `${runDir}target.txt`, sha256: sha(target) }),
      );
      yield* write(`${runDir}screenshot.png`, png);
      expect(
        (yield* importer.inspect({ root, reportPath: `${runDir}report.json` }))
          .evidenceCompleteness,
      ).toBe("complete");
    }).pipe(Effect.scoped, Effect.provide(layerImporter)),
);

const regicide = (imagePath: string, imageSha = sha(png)) => ({
  schema_version: 3,
  target: "regicide/game",
  revision: gitSha,
  dirty: true,
  environment: {
    platform: "linux-x86_64",
    renderer: "bevy-wgpu",
    capture_backend: "bevy-offscreen",
  },
  declared_cells: 1,
  captures: [
    {
      id: "menu/desktop",
      state: "menu",
      viewport: { width: 1440, height: 900, dpr: 1 },
      theme: "default",
      locale: "en-US",
      metadata: {},
      presets: [],
      image: { path: imagePath, bytes: png.length, sha256: imageSha },
    },
  ],
});
const regicideReport = {
  schema_version: 3,
  run_id: "visual-run-1",
  git: { sha: gitSha, branch: "main", dirty: true },
  summary: { total_cells: 2, passed_cells: 1, failed_cells: 1, worker_timeout: 0 },
  cells: [
    {
      scenario: "menu",
      viewport_label: "desktop",
      capture_required: true,
      outcome: { kind: "pass", ssim: 1 },
    },
    {
      scenario: "battle",
      viewport_label: "desktop",
      capture_required: true,
      outcome: { kind: "setup_failed", message: "adapter unavailable" },
    },
  ],
};

it.effect(
  "binds Regicide's project-relative captures and reports failed cells with no capture",
  () =>
    Effect.gen(function* () {
      const { root, write, importer } = yield* fixture;
      const dir = "target/visual";
      const file = `${dir}/menu.png`;
      yield* write(file, png);
      const coverage = "{}\n";
      const contract = `${dir}/coverage_contract.json`;
      const report = `${dir}/coverage_report.json`;
      for (const artifact of [contract, report]) yield* write(artifact, coverage);
      yield* write(
        `${dir}/capture_manifest.json`,
        JSON.stringify({
          ...regicide(file),
          coverage_contract: { path: contract, sha256: sha(coverage), bytes: coverage.length },
          coverage_report: { path: report, sha256: sha(coverage), bytes: coverage.length },
        }),
      );
      yield* write(`${dir}/run_report.json`, JSON.stringify(regicideReport));
      const run = yield* importer.inspect({ root, reportPath: `${dir}/capture_manifest.json` });
      expect(run).toMatchObject({
        producer: "regicide-visual",
        gitRevision: gitSha,
        dirty: true,
        runnerOutcome: "fail",
        evidenceCompleteness: "incomplete",
        missingArtifacts: ["capture:battle/desktop"],
      });
      expect(run.artifacts).toContainEqual(
        expect.objectContaining({ relativePath: file, sha256: sha(png) }),
      );
      yield* write(file, Buffer.alloc(png.length, 1));
      expect(
        yield* Effect.flip(importer.inspect({ root, reportPath: `${dir}/capture_manifest.json` })),
      ).toMatchObject({ _tag: "RunEvidenceImportError", reason: "checksum_mismatch" });
    }).pipe(Effect.scoped, Effect.provide(layerImporter)),
);

it.effect("requires Regicide v3 coverage artifacts but accepts v2 without them", () =>
  Effect.gen(function* () {
    const { root, write, importer } = yield* fixture;
    const input = { root, reportPath: "capture_manifest.json" };
    const capture = regicide("menu.png");
    yield* write("menu.png", png);
    yield* write(
      "run_report.json",
      JSON.stringify({
        ...regicideReport,
        cells: regicideReport.cells.slice(0, 1),
        summary: { total_cells: 1, passed_cells: 1, failed_cells: 0, worker_timeout: 0 },
      }),
    );
    yield* write(input.reportPath, JSON.stringify({ ...capture, coverage_report: null }));
    expect(yield* importer.inspect(input)).toMatchObject({
      evidenceCompleteness: "incomplete",
      missingArtifacts: ["regicide:coverage_contract", "regicide:coverage_report"],
    });
    yield* write(input.reportPath, JSON.stringify({ ...capture, schema_version: 2 }));
    expect(yield* importer.inspect(input)).toMatchObject({
      evidenceCompleteness: "complete",
      missingArtifacts: [],
    });
  }).pipe(Effect.scoped, Effect.provide(layerImporter)),
);

it.effect(
  "rejects relative traversal, absolute manifest paths, and escaping directory symlinks",
  () =>
    Effect.gen(function* () {
      const { root, write, importer, fs, path } = yield* fixture;
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "outside-evidence-" });
      const file = path.join(outside, "menu.png");
      yield* fs.writeFile(file, png);
      const options = { root, reportPath: "capture_manifest.json" };
      yield* write("run_report.json", JSON.stringify(regicideReport));
      const paths = ["../menu.png", file];
      if (symlinksSupported) {
        yield* fs.symlink(outside, path.join(root, "escape"));
        paths.push("escape/menu.png", "escape/missing.png");
      }
      for (const unsafePath of paths) {
        yield* write("capture_manifest.json", JSON.stringify(regicide(unsafePath)));
        expect(yield* Effect.flip(importer.inspect(options))).toMatchObject({
          reason: "unsafe_path",
        });
      }
      expect(
        yield* Effect.flip(importer.inspect({ root, reportPath: "../report.json" })),
      ).toMatchObject({ reason: "unsafe_path" });
    }).pipe(Effect.scoped, Effect.provide(layerImporter)),
);

it.effect(
  "imports Veyr renderer-only evidence with adapter, texture provenance, and pixel proof",
  () =>
    Effect.gen(function* () {
      const { root, write, importer } = yield* fixture;
      const frame = {
        fixture: "X1-assist",
        png: "X1-assist.png",
        sha256: sha(png),
        fixture_mode: "domain_b_port_fixture",
        dimensions: [540, 960],
        adapter: {
          name: "AMD Radeon RX 7900 XTX",
          backend: "Vulkan",
          driver: "radv",
          vendor: 4098,
        },
        prepared_pages: [{ page: "ice", sha256: sha("ice"), dimensions: [512, 512], mips: 10 }],
        provenance: { pack_sha256: sha("pack") },
        render_phase: "fixed",
        proof: { sky_pixels: 1800 },
      };
      const manifest = {
        head: gitSha,
        cargo_lock_sha256: sha("lock"),
        pack_manifest_sha256: sha("pack"),
        gate: "renderer-only: Domain B reference fixtures, not live A+B input receipts",
        fixture_mode: frame.fixture_mode,
        pixel_checks: { image_delta: 0.02 },
        frames: [frame],
        derived: [{ png: "sky-motion/thumb-overlay.png", source: frame.png, sha256: sha(png) }],
      };
      yield* write("manifest.json", JSON.stringify(manifest));
      yield* write(frame.png, png);
      yield* write("X1-assist.json", JSON.stringify(frame));
      yield* write("sky-motion/thumb-overlay.png", png);
      const run = yield* importer.inspect({ root, reportPath: "manifest.json" });
      expect(run).toMatchObject({
        producer: "veyr-visual-capture",
        rendererOnly: true,
        runnerOutcome: "pass",
        evidenceCompleteness: "complete",
        visualCapture: {
          pixelChecks: manifest.pixel_checks,
          frames: [
            {
              adapter: frame.adapter,
              renderPhase: "fixed",
              preparedPages: frame.prepared_pages,
              provenance: frame.provenance,
              pixelProof: frame.proof,
            },
          ],
        },
      });
      yield* write("X1-assist.json", JSON.stringify({ ...frame, sha256: sha("wrong") }));
      expect(
        yield* Effect.flip(importer.inspect({ root, reportPath: "manifest.json" })),
      ).toMatchObject({ reason: "checksum_mismatch" });
    }).pipe(Effect.scoped, Effect.provide(layerImporter)),
);

it.effect.each([
  { layout: "flat", bundle: "", output: "", recorder: "aarch64", w1: false },
  {
    layout: "split",
    bundle: "bundles/v2-composite-assist/",
    output: "v2-composite-assist/",
    recorder: "aarch64",
    w1: false,
  },
  {
    layout: "local-only split",
    bundle: "bundles/w1-compat-assist/",
    output: "w1-compat-assist/",
    recorder: "local-recorder",
    w1: true,
  },
])("verifies Veyr comparison outputs in the $layout layout", ({ bundle, output, recorder, w1 }) =>
  Effect.gen(function* () {
    const { fs, path, root, write, importer } = yield* fixture;
    const inputs = {
      "scenario.postcard": "scenario",
      "members.postcard": "members",
      "catalog_or_pin.bin": "pin",
      "frame.vyrg": "frame",
    };
    const genesis = Buffer.alloc(w1 ? 120 : 121, 1);
    const ticks = "1 0123456789abcdef\n";
    const trace = w1 ? ticks : `genesis_raw_121 ${genesis.toString("hex")}\n${ticks}`;
    const state = "01".repeat(32);
    const action = "23".repeat(32);
    const commitment = "45".repeat(32);
    const checkpoints = `128 344 ${state} ${action} ${commitment}\n`;
    const replay = {
      format: "veyr-r1-01d-phase1-evidence-v1",
      case: w1 ? "w1-compat-assist" : "v2-composite-assist",
      source_sha: gitSha,
      frozen_source_sha: gitSha,
      inputs_sha256: Object.fromEntries(
        Object.entries(inputs).map(([name, value]) => [name, sha(value)]),
      ),
      genesis_sha256: sha(genesis),
      trace_sha256: sha(trace),
      checkpoints_sha256: sha(Buffer.from(`018001d802${state}${action}${commitment}`, "hex")),
      route_cleared: true,
      total_ticks: 344,
      checkpoint_ticks: [0, 344],
    };
    for (const [name, bytes] of Object.entries(inputs)) yield* write(`${bundle}${name}`, bytes);
    const input = { root, reportPath: `${bundle}manifest.json` };
    if (bundle === "") {
      for (const inputs_sha256 of [{}, { "frame.vyrg": sha(inputs["frame.vyrg"]) }]) {
        yield* write(input.reportPath, JSON.stringify({ ...replay, inputs_sha256 }));
        expect(yield* Effect.flip(importer.inspect(input))).toMatchObject({
          reason: "invalid_report",
        });
      }
    }
    const manifest = JSON.stringify(replay);
    yield* write(input.reportPath, manifest);
    const receiptSuffixes = bundle === "" ? [] : ["sha256", "manifest.sha256"];
    const writeReceipts = (manifestText: string) =>
      Effect.gen(function* () {
        for (const role of ["x86_64", recorder]) {
          yield* write(`${output}${role}.sha256`, `${sha(inputs["frame.vyrg"])}\n`);
          yield* write(`${output}${role}.manifest.sha256`, `${sha(manifestText)}\n`);
        }
      });
    expect(yield* importer.inspect(input)).toMatchObject({
      evidenceCompleteness: "incomplete",
      missingArtifacts: [
        "x86_64.trace",
        "x86_64.checkpoints",
        ...(w1 ? ["x86_64.genesis_raw_120"] : []),
        ...receiptSuffixes.map((suffix) => `x86_64.${suffix}`),
        "aarch64.trace",
        "aarch64.checkpoints",
        ...(w1 ? ["aarch64.genesis_raw_120"] : []),
        ...receiptSuffixes.map((suffix) => `aarch64.${suffix}`),
      ].map((name) => `${output}${name}`),
    });
    if (w1) {
      yield* write(`${output}${recorder}.genesis_raw_120`, `${"00".repeat(120)}\n`);
      expect(yield* Effect.flip(importer.inspect(input))).toMatchObject({
        reason: "checksum_mismatch",
      });
      yield* fs.remove(path.join(root, `${output}${recorder}.genesis_raw_120`));
    }
    if (bundle === "") {
      yield* write("trace", trace);
      yield* write("checkpoints", checkpoints);
      const single = yield* importer.inspect(input);
      expect(single.evidenceCompleteness).toBe("incomplete");
      expect(single.artifacts.map((artifact) => artifact.relativePath)).toContain("trace");
    }
    const comparison = [
      `${output}x86_64.trace`,
      `${output}x86_64.checkpoints`,
      `${output}${recorder}.trace`,
      `${output}${recorder}.checkpoints`,
    ];
    for (const name of comparison)
      yield* write(name, name.endsWith(".trace") ? trace : checkpoints);
    if (w1) {
      expect(yield* importer.inspect(input)).toMatchObject({
        evidenceCompleteness: "incomplete",
        missingArtifacts: [
          `${output}x86_64.genesis_raw_120`,
          ...receiptSuffixes.map((suffix) => `${output}x86_64.${suffix}`),
          `${output}${recorder}.genesis_raw_120`,
          ...receiptSuffixes.map((suffix) => `${output}${recorder}.${suffix}`),
        ],
      });
      for (const role of ["x86_64", recorder])
        yield* write(`${output}${role}.genesis_raw_120`, `${genesis.toString("hex")}\n`);
    }
    if (bundle !== "") {
      const receipts = ["x86_64", recorder].flatMap((role) =>
        receiptSuffixes.map((suffix) => `${output}${role}.${suffix}`),
      );
      expect(yield* importer.inspect(input)).toMatchObject({
        evidenceCompleteness: "incomplete",
        missingArtifacts: receipts,
      });
      yield* writeReceipts(manifest);
      for (const receipt of receipts) {
        yield* write(receipt, `${sha("wrong")}\n`);
        expect(yield* Effect.flip(importer.inspect(input))).toMatchObject({
          reason: "checksum_mismatch",
        });
        yield* write(
          receipt,
          `${sha(receipt.endsWith(".manifest.sha256") ? manifest : inputs["frame.vyrg"])}\n`,
        );
      }
      comparison.push(...receipts);
    }
    const run = yield* importer.inspect(input);
    expect(run).toMatchObject({
      producer: "veyr-cross-arch-replay",
      runnerOutcome: "not_evaluated",
      evidenceCompleteness: "complete",
      replayDigests: {
        genesisSha256: replay.genesis_sha256,
        traceSha256: replay.trace_sha256,
        checkpointsSha256: replay.checkpoints_sha256,
        firstDivergentTick: null,
      },
    });
    expect(run.artifacts.map((artifact) => artifact.relativePath)).toEqual(
      expect.arrayContaining(comparison),
    );
    const divergent = JSON.stringify({ ...replay, first_divergent_tick: 178 });
    yield* write(input.reportPath, divergent);
    if (bundle !== "") yield* writeReceipts(divergent);
    expect(yield* importer.inspect({ ...input, producer: "veyr-cross-arch-replay" })).toMatchObject(
      { runnerOutcome: "fail", replayDigests: { firstDivergentTick: 178 } },
    );
    const recorderCheckpoints = `${output}${recorder}.checkpoints`;
    yield* write(recorderCheckpoints, checkpoints.replace("344", "345"));
    expect(yield* Effect.flip(importer.inspect(input))).toMatchObject({
      reason: "checksum_mismatch",
    });
    yield* write(recorderCheckpoints, checkpoints);
    yield* write(`${output}x86_64.trace`, "edited trace\n");
    expect(yield* Effect.flip(importer.inspect(input))).toMatchObject({
      reason: "checksum_mismatch",
    });
  }).pipe(Effect.scoped, Effect.provide(layerImporter)),
);

const layerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "run-evidence-state-",
});
const layerSigning = AssetSigner.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provideMerge(layerConfig),
);
const layerStore = RunEvidenceStore.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerSigning,
      WorkspacePaths.layer,
      WorkspacePreviewRevisions.layer,
      Layer.mock(NativeAppIconResolver.NativeAppIconResolver)({}),
      Layer.mock(Orchestrator.OrchestratorV2)({}),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
);
const layerMcp = McpHttpServer.toolkitRegistration(EvidenceToolkit, EvidenceHandlers.layer).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provideMerge(layerStore),
);
const decodeImportedRun = Schema.decodeUnknownEffect(ImportedRunEvidence);

it.effect(
  "persists only verified snapshots to the calling thread and serves them by expiring signed URL",
  () =>
    Effect.gen(function* () {
      const { fs, root, write } = yield* fixture;
      const store = yield* RunEvidenceStore.RunEvidenceStore;
      const first = ThreadId.make("thread-one");
      const second = ThreadId.make("thread-two");
      yield* write("report.json", JSON.stringify(fragpipe));
      yield* write("target.txt", target);
      yield* write("screenshot.png", png);
      const mcp = yield* McpServer.McpServer;
      const invocation = {
        environmentId: EnvironmentId.make("evidence-test"),
        requestNamespace: "evidence-test",
        capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
        issuedAt: 0,
        thread: {
          threadId: first,
          providerSessionId: "evidence-provider",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
      };
      const profile = {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "evidence-test", version: "1" },
      } as const;
      const client = McpSchema.McpServerClient.of({
        ...profile,
        clientId: 1,
        clientCapabilities: {},
        initializePayload: profile,
        getClient: Effect.die("unused"),
      });
      const call = (scope: McpInvocationContext.McpInvocationScope, name: string, args: object) =>
        mcp
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          );
      const input = { root, reportPath: "report.json" };
      for (const [name, args] of [
        ["evidence_import", input],
        ["evidence_list", {}],
      ] as const) {
        expect(
          yield* Effect.flip(call({ ...invocation, thread: undefined }, name, args)),
        ).toMatchObject({ _tag: "InvalidParams", message: `Tool '${name}' not found` });
      }
      expect(
        (yield* call({ ...invocation, runtimeModeCeiling: "auto" }, "evidence_import", input))
          .isError,
      ).toBe(true);
      const imported = yield* call(invocation, "evidence_import", input);
      expect(imported.isError).toBe(false);
      const run = yield* decodeImportedRun(imported.structuredContent);
      yield* write("target.txt", "modified after import");
      const { runs } = yield* store.list(first);
      expect(runs.map(({ id }) => id)).toEqual([run.id]);
      expect((yield* store.list(second)).runs).toEqual([]);
      expect((yield* call(invocation, "evidence_list", {})).structuredContent).toMatchObject({
        runs: [{ id: run.id }],
      });
      const url = runs[0]?.artifacts.find(
        ({ relativePath }) => relativePath === "target.txt",
      )?.assetUrl;
      expect(url).toBeDefined();
      const [token, filename] = url?.slice(ASSET_ROUTE_PREFIX.length + 1).split("/") ?? [];
      if (!token || !filename) throw new Error("Missing signed artifact link");
      expect(Buffer.from(token.split(".")[0] ?? "", "base64url").toString()).not.toContain(root);
      expect(yield* resolveAsset(token, "screenshot.png")).toBeNull();
      expect(
        yield* resolveAsset(`${token.slice(0, token.indexOf("."))}.forged`, filename),
      ).toBeNull();
      const asset = yield* resolveAsset(token, filename);
      if (asset?.kind !== "file" || !("file" in asset) || !asset.file || !("download" in asset))
        throw new Error("Expected a signed file snapshot");
      expect(asset.download).toBe(true);
      expect(
        new TextDecoder().decode(yield* readMediaFileHeader(asset.path, asset.file, target.length)),
      ).toBe(target);
      yield* TestClock.adjust("61 minutes");
      expect(yield* resolveAsset(token, filename)).toBeNull();
      const refreshed = (yield* store.list(first)).runs[0]?.artifacts.find(
        ({ relativePath }) => relativePath === "target.txt",
      )?.assetUrl;
      expect(refreshed).not.toBe(url);
      const [freshToken, freshFilename] =
        refreshed?.slice(ASSET_ROUTE_PREFIX.length + 1).split("/") ?? [];
      if (!freshToken || !freshFilename) throw new Error("Missing refreshed artifact link");
      expect(yield* resolveAsset(freshToken, freshFilename)).not.toBeNull();
      yield* fs.rename(asset.path, `${asset.path}.original`);
      yield* fs.writeFileString(asset.path, "replacement snapshot");
      expect(yield* resolveAsset(freshToken, freshFilename)).toBeNull();
      const afterReplace = (yield* store.list(first)).runs[0]?.artifacts.find(
        ({ relativePath }) => relativePath === "target.txt",
      )?.assetUrl;
      const [replacedToken, replacedFilename] =
        afterReplace?.slice(ASSET_ROUTE_PREFIX.length + 1).split("/") ?? [];
      if (!replacedToken || !replacedFilename) throw new Error("Missing re-listed artifact link");
      expect(yield* resolveAsset(replacedToken, replacedFilename)).toBeNull();
      yield* fs.remove(asset.path);
      const afterDelete = (yield* store.list(first)).runs[0]?.artifacts.find(
        ({ relativePath }) => relativePath === "target.txt",
      )?.assetUrl;
      const [deletedToken, deletedFilename] =
        afterDelete?.slice(ASSET_ROUTE_PREFIX.length + 1).split("/") ?? [];
      if (!deletedToken || !deletedFilename) throw new Error("Missing deleted artifact link");
      expect(yield* resolveAsset(deletedToken, deletedFilename)).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerMcp, layerImporter))),
);

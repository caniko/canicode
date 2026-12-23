// @effect-diagnostics nodeBuiltinImport:off -- Exercises wave-preflight against real temporary Git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import {
  AUTO_EXCLUSION_RULES,
  SUBSYSTEM_PACKET_META,
  assignSubsystemPacket,
  classifyExclusion,
  compareContractShapes,
  evaluateAuthDpopSecretsEgress,
  evaluateCrossCompanyGates,
  evaluateEffectCatalogDiff,
  evaluateMobileContract,
  evaluatePackagingPins,
  evaluateSqliteMigrations,
  partitionChangedFiles,
  renderWavePreflightMarkdown,
  runCli,
  runWavePreflight,
  type ChangedFile,
} from "../wave-preflight.ts";
import { isWavePreflightReport } from "../wave-preflight-contract.ts";

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
};

function git(cwd: string, ...args: string[]): string {
  const res = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: GIT_ENV,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

function writeFiles(root: string, files: Record<string, string | null>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = NodePath.join(root, relPath);
    if (content === null) {
      NodeFS.rmSync(abs, { force: true });
    } else {
      NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
      NodeFS.writeFileSync(abs, content, "utf8");
    }
  }
}

function commitAll(cwd: string, message: string, files: Record<string, string | null>): string {
  writeFiles(cwd, files);
  git(cwd, "add", "-A");
  git(cwd, "commit", "--allow-empty", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

function createTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

describe("wave-preflight exclusion precedence and partitioning", () => {
  it("applies auto-exclusion rules in deterministic precedence order including hidden dotfiles and iOS tag", () => {
    const cases: Array<[string, string | null, string | undefined]> = [
      [".repos/alchemy-effect/.agents/skills/SKILL.md", "vendored-repos", undefined],
      [".repos/effect/packages/effect/src/Effect.ts", "vendored-repos", undefined],
      ["apps/watch/Sources/App.swift", "apple-watch", undefined],
      ["apps/server/src/auth/WatchAuth.ts", "apple-watch", undefined],
      ["apps/mobile-nitro/.gitignore", "mobile-nitro", undefined],
      ["apps/mobile-nitro/Modules/T3UIKit/ios/ToastView.swift", "mobile-nitro", undefined],
      ["infra/relay/src/auth/token.ts", "hosted-relay", undefined],
      ["apps/marketing/src/pages/index.tsx", "marketing-site", undefined],
      ["apps/desktop/electron-builder.yml", "electron-packaging", undefined],
      ["apps/desktop/src/main/autoUpdater.ts", "electron-packaging", undefined],
      ["apps/desktop/src/electron/ElectronUpdater.ts", "electron-packaging", undefined],
      ["apps/desktop/src/updates/DesktopUpdates.ts", "electron-packaging", undefined],
      ["apps/server/src/inference/gateway.ts", "m3-local-inference-gateway", undefined],
      ["packages/contracts/src/inference.ts", "m3-local-inference-gateway", undefined],
      ["ios/App/Info.plist", "ios-only", "deferred: awaiting an iOS maintainer"],
      ["apps/mobile/ios/Podfile.lock", "ios-only", "deferred: awaiting an iOS maintainer"],
      [
        "apps/mobile/modules/t3-terminal/ios/T3TerminalView.swift",
        "ios-only",
        "deferred: awaiting an iOS maintainer",
      ],
      [
        "apps/mobile/src/native/T3ComposerEditor.ios.tsx",
        "ios-only",
        "deferred: awaiting an iOS maintainer",
      ],
      ["foo/Bar.xcodeproj/project.pbxproj", "ios-only", "deferred: awaiting an iOS maintainer"],
      ["foo/Widget.podspec", "ios-only", "deferred: awaiting an iOS maintainer"],
      // Web Safari-on-iOS browser test must NOT be auto-excluded as native iOS.
      ["apps/web/src/components/ComposerPromptEditorTiptap.ios.browser.test.tsx", null, undefined],
      ["apps/mobile/android/app/src/main/MainActivity.kt", null, undefined],
      ["apps/desktop/src-tauri/src/main.rs", null, undefined],
    ];

    for (const [filePath, expectedRule, expectedTag] of cases) {
      const match = classifyExclusion(filePath);
      assert.strictEqual(match?.ruleId ?? null, expectedRule, `unexpected rule for ${filePath}`);
      assert.strictEqual(match?.tag, expectedTag, `unexpected tag for ${filePath}`);
    }
  });

  it("partitions 100% of active files across all 6 packets with zero dropped files", () => {
    const sample: ChangedFile[] = [
      { path: ".repos/effect/.claude/notes.md", status: "M" },
      { path: "apps/watch/WatchApp.swift", status: "A" },
      { path: "apps/mobile-nitro/src/App.tsx", status: "M" },
      { path: "infra/relay/src/index.ts", status: "M" },
      { path: "apps/marketing/src/index.tsx", status: "M" },
      { path: "apps/desktop/src/main/autoUpdater.ts", status: "M" },
      { path: "apps/server/src/inference/router.ts", status: "A" },
      { path: "apps/mobile/ios/Canicode.xcodeproj/project.pbxproj", status: "M" },
      // Active files covering every packet + unclassified catch-all
      { path: "apps/server/src/orchestration-v2/Orchestrator.ts", status: "M" },
      { path: "apps/server/src/persistence/Migrations/131_Foo.ts", status: "A" },
      { path: "apps/server/src/provider/acp/AcpRuntime.ts", status: "M" },
      { path: "apps/server/src/orchestration-v2/Adapters/OmpAdapter.ts", status: "M" },
      { path: "packages/provider-opencode/src/index.ts", status: "M" },
      { path: "packages/effect-acp/src/client.ts", status: "M" },
      { path: "apps/web/src/components/Sidebar.tsx", status: "M" },
      { path: "apps/mobile/src/features/home/HomeScreen.tsx", status: "M" },
      { path: "apps/desktop/src/ipc/bridge.ts", status: "M" },
      { path: "native/resource-monitor/src/main.rs", status: "M" },
      { path: "packages/contracts/src/rpc.ts", status: "M" },
      { path: "pnpm-workspace.yaml", status: "M" },
      { path: "unclassified/top-level-new-dir/README.md", status: "A" },
    ];

    const result = partitionChangedFiles(sample);
    const excludedCount = [...result.excludedByRule.values()].reduce(
      (sum, list) => sum + list.length,
      0,
    );
    const packetSum = [...result.packetFiles.values()].reduce((sum, list) => sum + list.length, 0);

    assert.strictEqual(excludedCount, 8);
    assert.strictEqual(result.activeFiles.length, 13);
    assert.strictEqual(excludedCount + result.activeFiles.length, sample.length);
    assert.strictEqual(packetSum, result.activeFiles.length);
    assert.strictEqual(result.packetFiles.size, SUBSYSTEM_PACKET_META.length);
    assert.strictEqual(result.excludedByRule.size, AUTO_EXCLUSION_RULES.length);

    assert.strictEqual(
      assignSubsystemPacket("apps/server/src/provider/acp/AcpRuntime.ts"),
      "providers/acp/omp",
    );
    assert.strictEqual(
      assignSubsystemPacket("apps/server/src/orchestration-v2/Adapters/OmpAdapter.ts"),
      "providers/acp/omp",
    );
    assert.strictEqual(
      assignSubsystemPacket("apps/server/src/orchestration-v2/Orchestrator.ts"),
      "server/orchestration",
    );
    assert.strictEqual(assignSubsystemPacket("apps/web/src/components/Sidebar.tsx"), "web/ui");
    assert.strictEqual(
      assignSubsystemPacket("apps/mobile/src/features/home/HomeScreen.tsx"),
      "mobile/android",
    );
    assert.strictEqual(assignSubsystemPacket("apps/desktop/src/ipc/bridge.ts"), "desktop/tauri");
    assert.strictEqual(
      assignSubsystemPacket("native/resource-monitor/src/main.rs"),
      "desktop/tauri",
    );
    assert.strictEqual(assignSubsystemPacket("packages/contracts/src/rpc.ts"), "shared/tests");
    assert.strictEqual(
      assignSubsystemPacket("unclassified/top-level-new-dir/README.md"),
      "shared/tests",
    );
  });
});

describe("wave-preflight guardrails", () => {
  it("flags core Effect 4.2.0 drift as fail and tooling-only bumps as warn", () => {
    const baseYaml = `catalog:\n  effect: 4.2.0\n  "@effect/platform-node": 4.2.0\noverrides:\n  effect: "catalog:"\n`;
    const driftYaml = `catalog:\n  effect: 4.3.0\n  "@effect/platform-node": 4.3.0\noverrides:\n  effect: "catalog:"\n`;

    const failReport = evaluateEffectCatalogDiff({
      pinnedEffectVersion: "4.2.0",
      baseWorkspaceYaml: baseYaml,
      targetWorkspaceYaml: driftYaml,
      canicodeWorkspaceYaml: baseYaml,
      packageJsonDiffs: [],
    });
    assert.strictEqual(failReport.status, "fail");
    assert.strictEqual(failReport.coreVersionDrift, true);
    assert.strictEqual(failReport.targetEffectVersion, "4.3.0");
    assert.isTrue(failReport.catalogChanges.some((c) => c.name === "effect" && c.breaksPin));

    const warnReport = evaluateEffectCatalogDiff({
      pinnedEffectVersion: "4.2.0",
      baseWorkspaceYaml: baseYaml,
      targetWorkspaceYaml: baseYaml,
      canicodeWorkspaceYaml: baseYaml,
      packageJsonDiffs: [
        {
          path: "package.json",
          baseJson: JSON.stringify({ devDependencies: { "@effect/tsgo": "0.67.1" } }),
          targetJson: JSON.stringify({ devDependencies: { "@effect/tsgo": "0.76.2" } }),
          canicodeJson: JSON.stringify({ devDependencies: { "@effect/tsgo": "0.67.1" } }),
        },
      ],
    });
    assert.strictEqual(warnReport.status, "warn");
    assert.strictEqual(warnReport.coreVersionDrift, false);
    assert.deepStrictEqual(warnReport.changedPackageJsonFiles, ["package.json"]);

    const passReport = evaluateEffectCatalogDiff({
      pinnedEffectVersion: "4.2.0",
      baseWorkspaceYaml: baseYaml,
      targetWorkspaceYaml: baseYaml,
      canicodeWorkspaceYaml: baseYaml,
      packageJsonDiffs: [],
    });
    assert.strictEqual(passReport.status, "pass");
    assert.strictEqual(passReport.coreVersionDrift, false);
  });

  it("fails Effect guardrail when core catalog pin is removed or pnpm-lock.yaml importer drifts", () => {
    const baseYaml = `catalog:\n  effect: 4.2.0\noverrides:\n  effect: "catalog:"\n`;
    const removedYaml = `catalog:\n  react: 19.3.0\noverrides:\n  effect: "catalog:"\n`;

    const removed = evaluateEffectCatalogDiff({
      pinnedEffectVersion: "4.2.0",
      baseWorkspaceYaml: baseYaml,
      targetWorkspaceYaml: removedYaml,
      canicodeWorkspaceYaml: baseYaml,
      packageJsonDiffs: [],
    });
    assert.strictEqual(removed.status, "fail");
    assert.strictEqual(removed.coreVersionDrift, true);
    assert.isNull(removed.targetEffectVersion);
    assert.include(removed.summary, "missing");

    const lockBase = `importers:\n  apps/server:\n    dependencies:\n      effect:\n        specifier: catalog:\n        version: 4.2.0\n`;
    const lockDrifted = `importers:\n  apps/server:\n    dependencies:\n      effect:\n        specifier: catalog:\n        version: 4.3.0\n`;
    const lockFail = evaluateEffectCatalogDiff({
      pinnedEffectVersion: "4.2.0",
      baseWorkspaceYaml: baseYaml,
      targetWorkspaceYaml: baseYaml,
      canicodeWorkspaceYaml: baseYaml,
      baseLockYaml: lockBase,
      targetLockYaml: lockDrifted,
      canicodeLockYaml: lockBase,
      packageJsonDiffs: [],
    });
    assert.strictEqual(lockFail.status, "fail");
    assert.strictEqual(lockFail.coreVersionDrift, true);
    assert.isTrue(lockFail.catalogChanges.some((c) => c.section === "lockfile" && c.breaksPin));
  });

  it("distinguishes breaking RPC/export removals from additive contract changes", () => {
    const baseRpc = `export const WS_METHODS = {\n  serverGetConfig: "server.getConfig",\n  terminalOpen: "terminal.open",\n} as const;\nexport const KeepMe = 1;\n`;
    const additiveRpc = `export const WS_METHODS = {\n  serverGetConfig: "server.getConfig",\n  terminalOpen: "terminal.open",\n  threadGroupList: "threadGroup.list",\n} as const;\nexport const KeepMe = 1;\nexport const AddedSchema = 2;\n`;
    const breakingRpc = `export const WS_METHODS = {\n  serverGetConfig: "server.getConfigV2",\n} as const;\n`;

    const additive = evaluateMobileContract({
      baselineTag: "v0.1.14",
      changedFiles: [{ path: "packages/contracts/src/rpc.ts", status: "M" }],
      snapshotJson: null,
      readBaseFile: () => baseRpc,
      readTargetFile: () => additiveRpc,
    });
    assert.strictEqual(additive.status, "warn");
    assert.strictEqual(additive.breakingSignals.length, 0);
    assert.strictEqual(additive.additiveSignals.length, 2);

    const breaking = evaluateMobileContract({
      baselineTag: "v0.1.14",
      changedFiles: [
        { path: "packages/contracts/src/rpc.ts", status: "M" },
        { path: "packages/contracts/src/legacy.ts", status: "D" },
      ],
      snapshotJson: null,
      readBaseFile: (p) => (p === "packages/contracts/src/rpc.ts" ? baseRpc : null),
      readTargetFile: (p) => (p === "packages/contracts/src/rpc.ts" ? breakingRpc : null),
    });
    assert.strictEqual(breaking.status, "fail");
    assert.isTrue(breaking.breakingSignals.some((s) => s.kind === "deleted_file"));
    assert.isTrue(breaking.breakingSignals.some((s) => s.kind === "removed_rpc_method"));
    assert.isTrue(breaking.breakingSignals.some((s) => s.kind === "removed_export"));
  });

  it("detects removed contract re-exports and real v0.1.14 snapshot failures for missing ws.ts or drifted lockfile", () => {
    const baseIndex = `export * from "./rpc.ts";\nexport { Foo, Bar as Baz } from "./foo.ts";\n`;
    const brokenIndex = `export { Foo } from "./foo.ts";\n`;
    const reexportBreak = evaluateMobileContract({
      baselineTag: "v0.1.14",
      changedFiles: [{ path: "packages/contracts/src/index.ts", status: "M" }],
      snapshotJson: null,
      readBaseFile: () => baseIndex,
      readTargetFile: () => brokenIndex,
    });
    assert.strictEqual(reexportBreak.status, "fail");
    assert.isTrue(
      reexportBreak.breakingSignals.some(
        (s) => s.kind === "removed_export" && s.detail.includes('export * from "./rpc.ts"'),
      ),
    );
    assert.isTrue(
      reexportBreak.breakingSignals.some(
        (s) => s.kind === "removed_export" && s.detail.includes("Baz"),
      ),
    );

    const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
    const snapshotPath = NodePath.join(
      repoRoot,
      "packages/contracts/contract-snapshot.v0.1.14.json",
    );
    const snapshotJson = NodeFS.readFileSync(snapshotPath, "utf8");
    const readFromRepo = (filePath: string): string | null => {
      const full = NodePath.join(repoRoot, filePath);
      return NodeFS.existsSync(full) ? NodeFS.readFileSync(full, "utf8") : null;
    };

    const baselinePass = evaluateMobileContract({
      baselineTag: "v0.1.14",
      changedFiles: [],
      snapshotJson,
      readBaseFile: readFromRepo,
      readTargetFile: readFromRepo,
    });
    assert.strictEqual(baselinePass.snapshotChecked, true);
    assert.strictEqual(baselinePass.snapshotCompatible, true);
    assert.strictEqual(baselinePass.status, "pass");

    const missingWs = evaluateMobileContract({
      baselineTag: "v0.1.14",
      changedFiles: [{ path: "apps/server/src/ws.ts", status: "D" }],
      snapshotJson,
      readBaseFile: readFromRepo,
      readTargetFile: (filePath) =>
        filePath === "apps/server/src/ws.ts" ? null : readFromRepo(filePath),
    });
    assert.strictEqual(missingWs.snapshotChecked, true);
    assert.strictEqual(missingWs.snapshotCompatible, false);
    assert.strictEqual(missingWs.status, "fail");
    assert.isTrue(missingWs.snapshotFailures.some((f) => f.includes("apps/server/src/ws.ts")));

    const driftedLock = evaluateMobileContract({
      baselineTag: "v0.1.14",
      changedFiles: [{ path: "pnpm-lock.yaml", status: "M" }],
      snapshotJson,
      readBaseFile: readFromRepo,
      readTargetFile: (filePath) => {
        if (filePath === "pnpm-lock.yaml") {
          return `importers:\n  apps/server:\n    dependencies:\n      effect:\n        specifier: catalog:\n        version: 4.3.0\n`;
        }
        return readFromRepo(filePath);
      },
    });
    assert.strictEqual(driftedLock.snapshotChecked, true);
    assert.strictEqual(driftedLock.snapshotCompatible, false);
    assert.strictEqual(driftedLock.status, "fail");
    assert.isTrue(driftedLock.snapshotFailures.some((f) => f.includes("pnpm-lock.yaml")));
  });

  it("detects SQLite migration ID collisions and retention overlay touches", () => {
    const report = evaluateSqliteMigrations({
      activeFiles: [
        {
          path: "apps/server/src/persistence/Migrations/131_WorkflowRunResultPreviews.ts",
          status: "A",
        },
        { path: "apps/server/src/persistence/Migrations/138_ActiveShellIndex.ts", status: "A" },
        { path: "apps/server/src/persistence/Migrations/064_Fix.test.ts", status: "M" },
        { path: "apps/server/src/persistence/Migrations.ts", status: "M" },
        { path: "apps/server/src/persistence/ThreadRetention.ts", status: "M" },
      ],
      canicodeMigrationFiles: [
        "apps/server/src/persistence/Migrations/131_WebPushSubscriptions.ts",
        "apps/server/src/persistence/Migrations/132_DeletedThreadResources.ts",
      ],
      canicodeModifiedFiles: new Set(["apps/server/src/persistence/Migrations.ts"]),
    });

    assert.strictEqual(report.status, "fail");
    assert.strictEqual(report.addedMigrations.length, 2);
    assert.strictEqual(report.modifiedMigrations.length, 1);
    assert.strictEqual(report.migrationIdCollisions.length, 1);
    assert.strictEqual(report.migrationIdCollisions[0]?.id, 131);
    assert.strictEqual(
      report.migrationIdCollisions[0]?.canicodePath,
      "apps/server/src/persistence/Migrations/131_WebPushSubscriptions.ts",
    );
    assert.include(
      report.retentionOverlayTouchedFiles,
      "apps/server/src/persistence/Migrations.ts",
    );
    assert.include(
      report.retentionOverlayTouchedFiles,
      "apps/server/src/persistence/ThreadRetention.ts",
    );
  });

  it("flags same-path divergent migrations as collisions and keeps modified/deleted summaries accurate", () => {
    const samePathConflict = evaluateSqliteMigrations({
      activeFiles: [
        {
          path: "apps/server/src/persistence/Migrations/131_WebPushSubscriptions.ts",
          status: "A",
        },
      ],
      canicodeMigrationFiles: [
        "apps/server/src/persistence/Migrations/131_WebPushSubscriptions.ts",
      ],
      canicodeModifiedFiles: new Set(),
      targetMigrationFingerprint: () => "sha-upstream",
      canicodeMigrationFingerprint: () => "sha-canicode",
    });
    assert.strictEqual(samePathConflict.status, "fail");
    assert.strictEqual(samePathConflict.migrationIdCollisions.length, 1);

    const samePathIdentical = evaluateSqliteMigrations({
      activeFiles: [
        {
          path: "apps/server/src/persistence/Migrations/131_WebPushSubscriptions.ts",
          status: "A",
        },
      ],
      canicodeMigrationFiles: [
        "apps/server/src/persistence/Migrations/131_WebPushSubscriptions.ts",
      ],
      canicodeModifiedFiles: new Set(),
      targetMigrationFingerprint: () => "sha-same",
      canicodeMigrationFingerprint: () => "sha-same",
    });
    assert.strictEqual(samePathIdentical.status, "warn");
    assert.strictEqual(samePathIdentical.migrationIdCollisions.length, 0);

    const modifiedOnly = evaluateSqliteMigrations({
      activeFiles: [{ path: "apps/server/src/persistence/Migrations/064_Fix.ts", status: "M" }],
      canicodeMigrationFiles: [],
      canicodeModifiedFiles: new Set(),
    });
    assert.strictEqual(modifiedOnly.status, "warn");
    assert.notInclude(modifiedOnly.summary, "No SQLite migrations");
    assert.include(modifiedOnly.summary, "1 migration files modified");

    const deletedOnly = evaluateSqliteMigrations({
      activeFiles: [{ path: "apps/server/src/persistence/Migrations/064_Fix.ts", status: "D" }],
      canicodeMigrationFiles: [],
      canicodeModifiedFiles: new Set(),
    });
    assert.strictEqual(deletedOnly.status, "fail");
    assert.notInclude(deletedOnly.summary, "No SQLite migrations");
    assert.include(deletedOnly.summary, "1 deleted");
  });

  it("evaluates zero-egress, packaging pins, and cross-company merge-gate globs", () => {
    const files: ChangedFile[] = [
      { path: "apps/server/src/auth/DpopVerifier.ts", status: "M" },
      { path: "apps/server/src/feedback/AgentFeedback.ts", status: "A" },
      { path: "apps/server/src/speech/VoiceCallRoute.ts", status: "A" },
      { path: "apps/desktop/src/ipc/bridge.ts", status: "M" },
      { path: "packages/provider-ohmypi/src/adapter.ts", status: "M" },
      { path: "pnpm-workspace.yaml", status: "M" },
    ];

    const egress = evaluateAuthDpopSecretsEgress(files);
    assert.strictEqual(egress.status, "warn");
    assert.strictEqual(egress.categories.authAndDpop.count, 1);
    assert.strictEqual(egress.categories.agentFeedback.count, 1);
    assert.strictEqual(egress.categories.voiceAndSpeech.count, 1);

    const packaging = evaluatePackagingPins(files);
    assert.strictEqual(packaging.status, "warn");
    assert.strictEqual(packaging.categories.tauriDesktop.count, 1);
    assert.strictEqual(packaging.categories.ompAcpOverlays.count, 1);
    assert.strictEqual(packaging.categories.harborSimitNix.count, 1);

    const gates = evaluateCrossCompanyGates(files, {
      securityMandatoryPathGlobs: ["**/auth/**", "**/*[dD][pP][oO][pP]*"],
      platformCoordinationPathGlobs: ["pnpm-workspace.yaml", "flake.nix"],
      policySource: "fixture",
    });
    assert.strictEqual(gates.securityReviewRequired, true);
    assert.strictEqual(gates.platformReviewRequired, true);
    assert.strictEqual(gates.securityTicketTeam, "SEC");
    assert.strictEqual(gates.platformTicketTeam, "CAN");
    assert.strictEqual(gates.securityMatchedCount, 1);
    assert.strictEqual(gates.platformMatchedCount, 1);
  });

  it("flags lowercase auth.ts and server.ts composition root under zero-egress guardrail", () => {
    const cliAuth = evaluateAuthDpopSecretsEgress([
      { path: "apps/server/src/cli/auth.ts", status: "M" },
    ]);
    assert.strictEqual(cliAuth.status, "warn");
    assert.strictEqual(cliAuth.categories.authAndDpop.count, 1);

    const serverRoot = evaluateAuthDpopSecretsEgress([
      { path: "apps/server/src/server.ts", status: "M" },
    ]);
    assert.strictEqual(serverRoot.status, "warn");
    assert.strictEqual(serverRoot.categories.hostedRelayAndCloud.count, 1);
    assert.strictEqual(serverRoot.categories.telemetryAndTracing.count, 1);
  });
});

describe("wave-preflight end-to-end Git integration", () => {
  it("generates deterministic JSON and Markdown work orders with hotspots and s2code/m3code hints", () => {
    const dir = createTempDir("canicode-wave-preflight-");
    try {
      const repoDir = NodePath.join(dir, "repo");
      NodeFS.mkdirSync(repoDir, { recursive: true });
      git(repoDir, "init", "-b", "main");
      git(repoDir, "config", "user.name", "Test User");
      git(repoDir, "config", "user.email", "test@example.invalid");
      git(repoDir, "config", "commit.gpgsign", "false");
      git(repoDir, "config", "tag.gpgsign", "false");
      git(repoDir, "config", "core.hooksPath", NodePath.join(dir, "no-hooks"));

      // Base commit v0.1.14
      const baseSha = commitAll(repoDir, "chore: base v0.1.14", {
        "pnpm-workspace.yaml": `catalog:\n  effect: 4.2.0\noverrides:\n  effect: "catalog:"\n`,
        "package.json": JSON.stringify({
          name: "fixture",
          devDependencies: { "@effect/tsgo": "0.67.1" },
        }),
        "docs/internals/upstream-watch.json": JSON.stringify({
          canicodeBaseline: { upstreamTag: "v0.1.14", effectVersion: "4.2.0" },
          classificationRules: {
            securityMandatoryPathGlobs: [
              "**/auth/**",
              "packages/contracts/**",
              "apps/server/src/persistence/Migrations/**",
            ],
            platformCoordinationPathGlobs: ["pnpm-workspace.yaml", "nix/**"],
          },
        }),
        "apps/server/src/auth/RpcAuthorization.ts": "export const auth = 1;\n",
        "apps/server/src/persistence/Migrations.ts": "export const migrations = [130];\n",
        "apps/web/src/App.tsx": "export const App = () => null;\n",
        "packages/contracts/src/rpc.ts": `export const WS_METHODS = {\n  serverGetConfig: "server.getConfig",\n} as const;\n`,
      });
      git(repoDir, "tag", "v0.1.14", baseSha);

      // Upstream target v0.1.17 branch
      git(repoDir, "checkout", "-b", "upstream-wave", "v0.1.14");
      const targetSha = commitAll(repoDir, "feat: upstream wave v0.1.17", {
        "pnpm-workspace.yaml": `catalog:\n  effect: 4.2.0\noverrides:\n  effect: "catalog:"\n`,
        "package.json": JSON.stringify({
          name: "fixture",
          devDependencies: { "@effect/tsgo": "0.76.2" },
        }),
        ".repos/effect/.agents/guide.md": "vendored\n",
        "apps/mobile-nitro/src/Nitro.tsx": "nitro\n",
        "apps/mobile/ios/App.swift": "import UIKit\n",
        "apps/desktop/src/main/autoUpdater.ts": "electron\n",
        "apps/server/src/auth/RpcAuthorization.ts": "export const auth = 2;\n",
        "apps/server/src/persistence/Migrations/131_UpstreamIndex.ts":
          "export const m131 = true;\n",
        "apps/server/src/provider/acp/AcpClient.ts": "export const acp = true;\n",
        "apps/web/src/App.tsx": "export const App = () => 'v0.1.17';\n",
        "apps/mobile/src/HomeScreen.tsx": "export const Home = () => null;\n",
        "apps/desktop/src/ipc/bridge.ts": "export const bridge = 1;\n",
        "packages/contracts/src/rpc.ts": `export const WS_METHODS = {\n  serverGetConfig: "server.getConfig",\n  threadGroupList: "threadGroup.list",\n} as const;\n`,
      });
      git(repoDir, "tag", "v0.1.17", targetSha);

      // s2code branch already covering v0.1.17 with fork resolution in RpcAuthorization.ts
      git(repoDir, "checkout", "-b", "s2code-main", targetSha);
      const s2Sha = commitAll(repoDir, "fix(auth): keep non-hosted fork guard", {
        "apps/server/src/auth/RpcAuthorization.ts": "export const auth = 's2-resolved';\n",
      });
      git(repoDir, "update-ref", "refs/canicode-watch/s2code/main", s2Sha);

      // m3code branch from v0.1.14 touching mobile HomeScreen
      git(repoDir, "checkout", "-b", "m3code-main", baseSha);
      const m3Sha = commitAll(repoDir, "feat(mobile): android home tweaks", {
        "apps/mobile/src/HomeScreen.tsx": "export const Home = () => 'm3';\n",
      });
      git(repoDir, "update-ref", "refs/canicode-watch/m3code/main", m3Sha);

      // Canicode main branch with divergence hotspot + migration ID 131 collision
      git(repoDir, "checkout", "main");
      const canicodeSha = commitAll(
        repoDir,
        "feat(canicode): custom auth & web push migration 131",
        {
          "apps/server/src/auth/RpcAuthorization.ts": "export const auth = 'canicode';\n",
          "apps/server/src/persistence/Migrations/131_WebPushSubscriptions.ts":
            "export const wp = true;\n",
        },
      );
      git(repoDir, "update-ref", "refs/remotes/origin/main", canicodeSha);

      const jsonOut1 = NodePath.join(dir, "out1", "report.json");
      const mdOut1 = NodePath.join(dir, "out1", "report.md");
      const jsonOut2 = NodePath.join(dir, "out2", "report.json");
      const mdOut2 = NodePath.join(dir, "out2", "report.md");
      const fixedTime = "2026-12-22T20:00:00.000Z";

      const args1 = [
        "--base-tag",
        "v0.1.14",
        "--target-tag",
        "v0.1.17",
        "--repo-dir",
        repoDir,
        "--canicode-ref",
        "origin/main",
        "--s2code-ref",
        "refs/canicode-watch/s2code/main",
        "--m3code-ref",
        "refs/canicode-watch/m3code/main",
        "--generated-at",
        fixedTime,
        "--json-out",
        jsonOut1,
        "--md-out",
        mdOut1,
      ];
      runCli(args1);
      runCli([...args1.slice(0, -4), "--json-out", jsonOut2, "--md-out", mdOut2]);

      const rawJson1 = NodeFS.readFileSync(jsonOut1, "utf8");
      const rawJson2 = NodeFS.readFileSync(jsonOut2, "utf8");
      const rawMd1 = NodeFS.readFileSync(mdOut1, "utf8");
      const rawMd2 = NodeFS.readFileSync(mdOut2, "utf8");
      assert.strictEqual(rawJson1, rawJson2);
      assert.strictEqual(rawMd1, rawMd2);

      const report = runWavePreflight({
        baseTag: "v0.1.14",
        targetTag: "v0.1.17",
        repoDir,
        canicodeRef: "origin/main",
        s2codeRef: "refs/canicode-watch/s2code/main",
        m3codeRef: "refs/canicode-watch/m3code/main",
        generatedAt: fixedTime,
      });

      assert.strictEqual(report.schemaVersion, 1);
      assert.strictEqual(report.baseTag, "v0.1.14");
      assert.strictEqual(report.baseCommit, baseSha);
      assert.strictEqual(report.targetTag, "v0.1.17");
      assert.strictEqual(report.targetCommit, targetSha);
      assert.strictEqual(report.canicodeHead, canicodeSha);
      assert.strictEqual(
        report.totals.excludedFiles + report.totals.activeFiles,
        report.totals.changedFiles,
      );
      assert.strictEqual(
        report.subsystemPackets.reduce((sum, p) => sum + p.fileCount, 0),
        report.totals.activeFiles,
      );
      assert.strictEqual(report.totals.excludedFiles, 4);
      assert.strictEqual(report.totals.activeFiles, 8);
      assert.strictEqual(report.guardrails.securityReviewRequired, true);
      assert.strictEqual(report.guardrails.platformReviewRequired, false);
      assert.strictEqual(report.guardrails.sqliteMigrations.status, "fail");
      assert.strictEqual(report.guardrails.sqliteMigrations.migrationIdCollisions.length, 1);
      assert.strictEqual(report.guardrails.effectCatalog.status, "warn");
      assert.strictEqual(report.guardrails.mobileContract.status, "warn");

      const serverPacket = report.subsystemPackets.find((p) => p.id === "server/orchestration")!;
      assert.strictEqual(serverPacket.hotspotCount, 1);
      assert.strictEqual(
        serverPacket.hotspots[0]?.path,
        "apps/server/src/auth/RpcAuthorization.ts",
      );
      assert.strictEqual(serverPacket.hotspots[0]?.s2codeResolved, true);
      assert.strictEqual(serverPacket.forkHints.s2code.available, true);
      assert.strictEqual(serverPacket.forkHints.s2code.coversTargetTag, true);
      assert.strictEqual(serverPacket.forkHints.s2code.overlappingFileCount, 1);

      const mobilePacket = report.subsystemPackets.find((p) => p.id === "mobile/android")!;
      assert.strictEqual(mobilePacket.forkHints.m3code.available, true);
      assert.strictEqual(mobilePacket.forkHints.m3code.coversTargetTag, false);
      assert.strictEqual(mobilePacket.forkHints.m3code.overlappingFileCount, 1);

      const md = renderWavePreflightMarkdown(report);
      assert.include(md, "Milestone Wave Preflight: `v0.1.14` -> `v0.1.17`");
      assert.include(md, "deferred: awaiting an iOS maintainer");
      assert.include(md, "131_WebPushSubscriptions.ts");
      assert.include(md, "Stage 4 Last Advantage (`s2code`");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces directional mobile snapshot compatibility rules and resolves bare watch mirror refs", () => {
    assert.deepStrictEqual(
      compareContractShapes(
        { fields: { a: { presence: "optionalKey", schema: "Schema.String" } } },
        {
          fields: {
            a: { presence: "optional", schema: "Schema.String" },
            b: { presence: "required", schema: "Schema.Number" },
          },
        },
        "contract.schemas.ServerConfig",
      ),
      [],
    );
    assert.isAbove(
      compareContractShapes(
        { fields: { cwd: { presence: "required", schema: "TrimmedNonEmptyStringSchema" } } },
        {
          fields: {
            cwd: { presence: "required", schema: "TrimmedNonEmptyStringSchema" },
            extra: { presence: "required", schema: "Schema.String" },
          },
        },
        "contract.schemas.TerminalOpenInput",
      ).length,
      0,
    );
    assert.isAbove(
      compareContractShapes(
        { Union: ["ServerConfigStreamSnapshotEvent"] },
        { Union: ["ServerConfigStreamSnapshotEvent", "ServerConfigStreamSettingsPatchedEvent"] },
        "contract.schemas.ServerConfigStreamEvent",
      ).length,
      0,
    );

    const dir = createTempDir("canicode-wave-mirror-");
    try {
      const src = NodePath.join(dir, "src");
      const bare = NodePath.join(dir, "mirror.git");
      NodeFS.mkdirSync(src, { recursive: true });
      git(src, "init", "-b", "main");
      git(src, "config", "user.name", "Test User");
      git(src, "config", "user.email", "test@example.invalid");
      git(src, "config", "commit.gpgsign", "false");
      git(src, "config", "tag.gpgsign", "false");
      git(src, "config", "core.hooksPath", NodePath.join(dir, "no-hooks"));

      const baseSha = commitAll(src, "base", { "apps/web/src/a.ts": "export const a = 1;\n" });
      const targetSha = commitAll(src, "target", { "apps/web/src/a.ts": "export const a = 2;\n" });
      git(dir, "clone", "--bare", src, bare);
      git(bare, "update-ref", "refs/watch/pingdotgg/t3code/tags/v0.1.14", baseSha);
      git(bare, "update-ref", "refs/watch/pingdotgg/t3code/tags/v0.1.17", targetSha);
      git(bare, "update-ref", "refs/heads/main", baseSha);

      const report = runWavePreflight({
        baseTag: "v0.1.14",
        targetTag: "v0.1.17",
        repoDir: bare,
        canicodeRef: "refs/heads/main",
        generatedAt: "2026-12-22T20:00:00.000Z",
      });
      assert.strictEqual(report.baseCommit, baseSha);
      assert.strictEqual(report.targetCommit, targetSha);
      assert.strictEqual(report.totals.activeFiles, 1);
      assert.strictEqual(report.totals.excludedFiles, 0);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps fork hints scoped to the selected ref and skips identical D/D deletions as hotspots", () => {
    const dir = createTempDir("canicode-wave-isolation-");
    try {
      const repoDir = NodePath.join(dir, "repo");
      NodeFS.mkdirSync(repoDir, { recursive: true });
      git(repoDir, "init", "-b", "main");
      git(repoDir, "config", "user.name", "Test User");
      git(repoDir, "config", "user.email", "test@example.invalid");
      git(repoDir, "config", "commit.gpgsign", "false");
      git(repoDir, "config", "tag.gpgsign", "false");
      git(repoDir, "config", "core.hooksPath", NodePath.join(dir, "no-hooks"));

      const baseSha = commitAll(repoDir, "base", {
        "apps/server/src/keep.ts": "export const k = 1;\n",
        "apps/server/src/dropBoth.ts": "export const d = 1;\n",
      });
      git(repoDir, "tag", "v0.1.14", baseSha);

      git(repoDir, "checkout", "-b", "upstream-wave", baseSha);
      const targetSha = commitAll(repoDir, "target", {
        "apps/server/src/keep.ts": "export const k = 2;\n",
        "apps/server/src/dropBoth.ts": null,
      });
      git(repoDir, "tag", "v0.1.17", targetSha);

      // Point s2code/main exactly at targetSha (zero fork diff on main), but create an unmerged fix branch.
      git(repoDir, "update-ref", "refs/canicode-watch/s2code/main", targetSha);
      git(repoDir, "checkout", "-b", "s2-unmerged", targetSha);
      const unmergedSha = commitAll(repoDir, "fix: unmerged branch only", {
        "apps/server/src/keep.ts": "export const k = 'unmerged';\n",
      });
      git(repoDir, "update-ref", "refs/canicode-watch/s2code/fix/unmerged", unmergedSha);

      git(repoDir, "checkout", "main");
      const canicodeSha = commitAll(repoDir, "canicode: modify keep and also delete dropBoth", {
        "apps/server/src/keep.ts": "export const k = 'canicode';\n",
        "apps/server/src/dropBoth.ts": null,
      });
      git(repoDir, "update-ref", "refs/remotes/origin/main", canicodeSha);

      const report = runWavePreflight({
        baseTag: "v0.1.14",
        targetTag: "v0.1.17",
        repoDir,
        canicodeRef: "origin/main",
        s2codeRef: "refs/canicode-watch/s2code/main",
        generatedAt: "2026-12-22T20:00:00.000Z",
      });
      const serverPacket = report.subsystemPackets.find((p) => p.id === "server/orchestration")!;
      assert.strictEqual(serverPacket.hotspotCount, 1);
      assert.strictEqual(serverPacket.hotspots[0]?.path, "apps/server/src/keep.ts");
      assert.strictEqual(serverPacket.hotspots[0]?.s2codeResolved, false);
      assert.strictEqual(serverPacket.forkHints.s2code.overlappingFileCount, 0);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves verified watch tag refs before conflicting local tags and enforces full 6-packet partition validation", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wave-preflight-audit-"));
    try {
      const repoDir = NodePath.join(dir, "repo");
      NodeFS.mkdirSync(repoDir);
      git(repoDir, "init", "-b", "main");
      git(repoDir, "config", "user.name", "Test User");
      git(repoDir, "config", "user.email", "test@example.invalid");
      git(repoDir, "config", "commit.gpgsign", "false");
      git(repoDir, "config", "tag.gpgsign", "false");
      git(repoDir, "config", "core.hooksPath", NodePath.join(dir, "no-hooks"));
      const baseSha = commitAll(repoDir, "base", {
        "apps/server/src/server.ts": "export const s = 1;\n",
        "apps/web/src/App.tsx": "export const a = 1;\n",
      });
      const realTargetSha = commitAll(repoDir, "real target", {
        "apps/server/src/server.ts": "export const s = 2;\n",
        "apps/web/src/App.tsx": "export const a = 2;\n",
      });
      git(repoDir, "checkout", "-b", "conflicting-local", baseSha);
      const wrongLocalTargetSha = commitAll(repoDir, "wrong local tag", {
        "apps/server/src/server.ts": "export const s = 999;\n",
      });
      git(repoDir, "tag", "v0.1.14", baseSha);
      git(repoDir, "tag", "v0.1.17", wrongLocalTargetSha);
      git(repoDir, "update-ref", "refs/canicode-watch/t3code/tags/v0.1.14", baseSha);
      git(repoDir, "update-ref", "refs/canicode-watch/t3code/tags/v0.1.17", realTargetSha);
      git(repoDir, "update-ref", "refs/remotes/origin/main", baseSha);

      const report = runWavePreflight({
        baseTag: "v0.1.14",
        targetTag: "v0.1.17",
        repoDir,
        canicodeRef: "origin/main",
        generatedAt: "2026-12-23T11:00:00.000Z",
      });
      assert.strictEqual(report.targetCommit, realTargetSha);
      assert.isTrue(isWavePreflightReport(report));

      git(repoDir, "checkout", "-b", "typechange-target", realTargetSha);
      NodeFS.rmSync(NodePath.join(repoDir, "apps/web/src/App.tsx"));
      NodeFS.symlinkSync("server.ts", NodePath.join(repoDir, "apps/web/src/App.tsx"));
      git(repoDir, "add", "apps/web/src/App.tsx");
      git(repoDir, "commit", "-m", "replace file with symlink");
      const typeChangeSha = git(repoDir, "rev-parse", "HEAD");
      git(repoDir, "update-ref", "refs/canicode-watch/t3code/tags/v0.1.18", typeChangeSha);
      const typeChangeReport = runWavePreflight({
        baseTag: "v0.1.14",
        targetTag: "v0.1.18",
        repoDir,
        canicodeRef: "origin/main",
        generatedAt: "2026-12-23T11:05:00.000Z",
      });
      assert.isTrue(isWavePreflightReport(typeChangeReport));
      const dupId = structuredClone(report);
      dupId.subsystemPackets[0]!.activePaths = [];
      dupId.subsystemPackets[1]!.id = dupId.subsystemPackets[0]!.id;
      assert.isFalse(isWavePreflightReport(dupId));

      const clearedPaths = structuredClone(report);
      clearedPaths.subsystemPackets[0]!.activePaths = [];
      assert.isFalse(isWavePreflightReport(clearedPaths));

      const dupPathAcrossPackets = structuredClone(report);
      const moved = dupPathAcrossPackets.subsystemPackets[0]!.activePaths[0]!;
      dupPathAcrossPackets.subsystemPackets[2]!.activePaths = [moved];
      dupPathAcrossPackets.subsystemPackets[2]!.samplePaths = [moved];
      dupPathAcrossPackets.subsystemPackets[2]!.fileCount = 1;
      dupPathAcrossPackets.subsystemPackets[2]!.modifiedCount = 1;
      dupPathAcrossPackets.totals.activeFiles += 1;
      dupPathAcrossPackets.totals.changedFiles += 1;
      assert.isFalse(isWavePreflightReport(dupPathAcrossPackets));

      const missingPacket = structuredClone(report);
      missingPacket.subsystemPackets.pop();
      assert.isFalse(isWavePreflightReport(missingPacket));
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

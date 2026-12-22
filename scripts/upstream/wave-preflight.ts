#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off extendsNativeError:off -- Standalone preflight CLI runnable without workspace deps.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

export type FileChangeStatus = "A" | "M" | "D" | "T" | "U";

export interface ChangedFile {
  path: string;
  status: FileChangeStatus;
}

export type AutoExclusionRuleId =
  | "vendored-repos"
  | "apple-watch"
  | "mobile-nitro"
  | "hosted-relay"
  | "marketing-site"
  | "electron-packaging"
  | "m3-local-inference-gateway"
  | "ios-only";

export interface AutoExclusionRuleDefinition {
  id: AutoExclusionRuleId;
  reason: string;
  tag?: string;
  patterns: readonly string[];
}

export interface AutoExclusionMatch {
  ruleId: AutoExclusionRuleId;
  reason: string;
  tag?: string;
}

export interface AutoExclusionRuleSummary {
  id: AutoExclusionRuleId;
  reason: string;
  tag?: string;
  patterns: readonly string[];
  fileCount: number;
  samplePaths: string[];
}

export type SubsystemPacketId =
  | "server/orchestration"
  | "providers/acp/omp"
  | "web/ui"
  | "mobile/android"
  | "desktop/tauri"
  | "shared/tests";

export type GuardrailStatus = "pass" | "warn" | "fail";

export interface MobileContractSignal {
  path: string;
  kind:
    | "deleted_file"
    | "removed_export"
    | "removed_rpc_method"
    | "snapshot_incompatible"
    | "added_file"
    | "added_export"
    | "added_rpc_method";
  detail: string;
}

export interface MobileContractGuardrail {
  status: GuardrailStatus;
  baselineTag: string;
  snapshotChecked: boolean;
  snapshotCompatible: boolean | null;
  snapshotFailures: string[];
  changedContractFiles: string[];
  deletedContractFiles: string[];
  breakingSignals: MobileContractSignal[];
  additiveSignals: MobileContractSignal[];
  summary: string;
}

export interface EffectCatalogPinChange {
  name: string;
  section: "catalog" | "overrides" | "patchedDependencies" | "packageJson" | "lockfile";
  file: string;
  baseVersion: string | null;
  targetVersion: string | null;
  canicodeVersion: string | null;
  isCoreEffect: boolean;
  breaksPin: boolean;
}

export interface EffectCatalogGuardrail {
  status: GuardrailStatus;
  pinnedEffectVersion: string;
  baseEffectVersion: string | null;
  targetEffectVersion: string | null;
  canicodeEffectVersion: string | null;
  coreVersionDrift: boolean;
  catalogChanges: EffectCatalogPinChange[];
  changedPackageJsonFiles: string[];
  summary: string;
}

export interface MigrationEntry {
  id: number | null;
  path: string;
}

export interface MigrationCollision {
  id: number;
  upstreamPath: string;
  canicodePath: string;
}

export interface SqliteMigrationsGuardrail {
  status: GuardrailStatus;
  addedMigrations: MigrationEntry[];
  modifiedMigrations: MigrationEntry[];
  deletedMigrations: MigrationEntry[];
  migrationIdCollisions: MigrationCollision[];
  retentionOverlayTouchedFiles: string[];
  allPersistenceFiles: string[];
  summary: string;
}

export interface FlaggedCategorySummary {
  count: number;
  samplePaths: string[];
}

export interface AuthDpopSecretsEgressGuardrail {
  status: GuardrailStatus;
  totalFlaggedFiles: number;
  categories: {
    authAndDpop: FlaggedCategorySummary;
    secrets: FlaggedCategorySummary;
    telemetryAndTracing: FlaggedCategorySummary;
    hostedRelayAndCloud: FlaggedCategorySummary;
    agentFeedback: FlaggedCategorySummary;
    voiceAndSpeech: FlaggedCategorySummary;
  };
  summary: string;
}

export interface PackagingPinsGuardrail {
  status: GuardrailStatus;
  totalFlaggedFiles: number;
  categories: {
    tauriDesktop: FlaggedCategorySummary;
    rustPiyingSidecar: FlaggedCategorySummary;
    harborSimitNix: FlaggedCategorySummary;
    webPush: FlaggedCategorySummary;
    ompAcpOverlays: FlaggedCategorySummary;
  };
  summary: string;
}

export interface CrossCompanyGatesPreview {
  securityReviewRequired: boolean;
  platformReviewRequired: boolean;
  securityTicketTeam: "SEC" | null;
  platformTicketTeam: "CAN" | null;
  securityMatchedCount: number;
  securityMatchedGlobs: string[];
  securitySamplePaths: string[];
  platformMatchedCount: number;
  platformMatchedGlobs: string[];
  platformSamplePaths: string[];
  policySource: string;
}

export interface HotspotFile {
  path: string;
  upstreamStatus: FileChangeStatus;
  canicodeStatus: FileChangeStatus;
  canicodeCommitCount: number;
  risk: "critical" | "high" | "medium";
  reasons: string[];
  s2codeResolved: boolean;
  m3codeResolved: boolean;
}

export interface ForkPacketHint {
  available: boolean;
  ref: string | null;
  commit: string | null;
  coversTargetTag: boolean;
  extraRefs: string[];
  overlappingFileCount: number;
  overlappingHotspotCount: number;
  samplePaths: string[];
  recentCommits: string[];
}

export interface SubsystemPacket {
  id: SubsystemPacketId;
  title: string;
  description: string;
  fileCount: number;
  addedCount: number;
  modifiedCount: number;
  deletedCount: number;
  hotspotCount: number;
  hotspots: HotspotFile[];
  samplePaths: string[];
  activePaths: string[];
  guardrailFlags: string[];
  forkHints: {
    s2code: ForkPacketHint;
    m3code: ForkPacketHint;
  };
}

export interface WavePreflightReport {
  schemaVersion: 1;
  baseTag: string;
  baseCommit: string;
  targetTag: string;
  targetCommit: string;
  canicodeRef: string;
  canicodeHead: string;
  generatedAt: string;
  totals: {
    commitCount: number;
    changedFiles: number;
    excludedFiles: number;
    activeFiles: number;
    addedFiles: number;
    modifiedFiles: number;
    deletedFiles: number;
    canicodeDivergenceCommits: number;
    canicodeHotspotFiles: number;
  };
  autoExcluded: {
    totalExcludedFiles: number;
    rules: AutoExclusionRuleSummary[];
  };
  guardrails: {
    mobileContract: MobileContractGuardrail;
    effectCatalog: EffectCatalogGuardrail;
    sqliteMigrations: SqliteMigrationsGuardrail;
    authDpopSecretsEgress: AuthDpopSecretsEgressGuardrail;
    packagingPins: PackagingPinsGuardrail;
    securityReviewRequired: boolean;
    platformReviewRequired: boolean;
    crossCompanyGates: CrossCompanyGatesPreview;
  };
  subsystemPackets: SubsystemPacket[];
}

export interface WavePreflightOptions {
  baseTag: string;
  targetTag: string;
  repoDir?: string;
  canicodeRef?: string;
  s2codeRef?: string;
  m3codeRef?: string;
  policyPath?: string;
  generatedAt?: string;
}

interface WatchPolicyShape {
  canicodeBaseline?: {
    upstreamTag?: string;
    upstreamCommit?: string;
    effectVersion?: string;
  };
  classificationRules?: {
    securityMandatoryPathGlobs?: string[];
    platformCoordinationPathGlobs?: string[];
  };
}

const DEFAULT_CANICODE_REF = "origin/main";
const DEFAULT_S2CODE_REF = "refs/canicode-watch/s2code/main";
const DEFAULT_M3CODE_REF = "refs/canicode-watch/m3code/main";
const DEFAULT_EFFECT_VERSION = "4.2.0";
const DEFAULT_BASELINE_TAG = "v0.1.14";
const SNAPSHOT_PATH = "packages/contracts/contract-snapshot.v0.1.14.json";
const SNAPSHOT_BASELINE_DIGEST = "c989e8b345ce216285fb64d2ff61e5801ff25446fc3d3153b190cc8b37454fbb";
const SAMPLE_LIMIT = 15;
const HOTSPOT_DISPLAY_LIMIT = 50;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
};

const DEFAULT_SECURITY_GLOBS = [
  "**/auth/**",
  "**/*Auth*",
  "**/*[dD][pP][oO][pP]*",
  "**/[sS]ecrets/**",
  "**/*[sS]ecret*",
  "**/*[iI]ngress*",
  "**/[iI]ngress/**",
  "packages/contracts/**",
  "apps/server/src/persistence/Migrations/**",
  "**/*CloudflareAccess*",
  "**/*[eE]gress*",
  "**/[eE]gress/**",
  "scripts/guardrails/**",
];

const DEFAULT_PLATFORM_GLOBS = [
  "flake.nix",
  "flake.lock",
  "simit.toml",
  "Cargo.lock",
  "nix/**",
  "pnpm-workspace.yaml",
];

// Precedence-ordered rules evaluated before subsystem partitioning; first match wins.
export const AUTO_EXCLUSION_RULES: readonly AutoExclusionRuleDefinition[] = [
  {
    id: "vendored-repos",
    reason: "Vendored upstream reference trees are never ported directly.",
    patterns: [".repos/**"],
  },
  {
    id: "apple-watch",
    reason: "Apple Watch companion app and server pairing surfaces are excluded.",
    patterns: [
      "apps/watch/**",
      "apps/server/src/watch/**",
      "apps/server/src/auth/WatchAuth*",
      "apps/server/src/auth/WatchHttp*",
      "apps/server/src/auth/WatchPairingStore*",
      "apps/server/src/orchestration-v2/WatchAdmission*",
      "apps/mobile/src/features/settings/watch-pairing*",
      "apps/mobile/src/native/watchPairing*",
      "packages/contracts/src/watch*.ts",
    ],
  },
  {
    id: "mobile-nitro",
    reason: "Nitro UI mobile client is excluded in Canicode.",
    patterns: ["apps/mobile-nitro/**"],
  },
  {
    id: "hosted-relay",
    reason: "Hosted relay infrastructure is disabled by zero-egress policy.",
    patterns: ["infra/relay/**"],
  },
  {
    id: "marketing-site",
    reason: "Upstream marketing site is excluded.",
    patterns: ["apps/marketing/**"],
  },
  {
    id: "electron-packaging",
    reason: "Canicode uses Tauri rather than Electron packaging and autoUpdater.",
    patterns: [
      "apps/desktop/electron-builder*",
      "apps/desktop/src/main/autoUpdater*",
      "apps/desktop/src/electron/**",
      "apps/desktop/src/updates/**",
      "apps/desktop/src/app/DesktopEarlyElectronStartup*",
      "apps/desktop/scripts/electron-launcher*",
      "apps/desktop/scripts/dev-electron*",
    ],
  },
  {
    id: "m3-local-inference-gateway",
    reason: "M3 local-inference gateway is excluded by Canicode merge inventory.",
    patterns: [
      "apps/server/src/inference/**",
      "apps/server/src/persistence/InferenceRequests*",
      "apps/server/src/persistence/Migrations/081_InferenceRequests.ts",
      "packages/contracts/src/inference.ts",
      "packages/provider-core/src/server/inferenceGateway.ts",
      "**/codexGateway*",
      "**/gatewayExtensionSource.ts",
    ],
  },
  {
    id: "ios-only",
    reason: "iOS native/Xcode/Swift/Podspec surfaces are deferred until an iOS maintainer joins.",
    tag: "deferred: awaiting an iOS maintainer",
    patterns: [
      "ios/**",
      "apps/mobile/ios/**",
      "apps/mobile/**/ios/**",
      "apps/mobile/**/*.ios.*",
      "**/*.swift",
      "**/*.podspec",
      "**/*.xcodeproj/**",
      "**/*.xcworkspace/**",
      "**/*.pbxproj",
      "**/*.xcconfig",
      "**/*.storyboard",
      "**/*.xib",
      "**/Podfile",
      "**/Podfile.lock",
    ],
  },
];

export const SUBSYSTEM_PACKET_META: readonly {
  id: SubsystemPacketId;
  title: string;
  description: string;
}[] = [
  {
    id: "server/orchestration",
    title: "Server & Orchestration",
    description:
      "apps/server/** excluding provider-only files (orchestration, persistence, VCS, MCP, CLI, auth).",
  },
  {
    id: "providers/acp/omp",
    title: "Providers (ACP / OMP / Model Adapters)",
    description:
      "ACP, OMP, Codex, Claude, OpenCode, Antigravity, Pi, Cursor, Kiro, Muse, and Fx provider adapters and packages.",
  },
  {
    id: "web/ui",
    title: "Web UI",
    description: "apps/web/** views, composer, sidebar, hooks, and web i18n assets.",
  },
  {
    id: "mobile/android",
    title: "Mobile (Android / Shared RN)",
    description: "apps/mobile/** non-iOS Android and shared React Native / Kotlin surfaces.",
  },
  {
    id: "desktop/tauri",
    title: "Desktop & Tauri Integration",
    description: "apps/desktop/** non-Electron surfaces and native/** Tauri/sidecar bridges.",
  },
  {
    id: "shared/tests",
    title: "Shared Packages, Config & Tests",
    description:
      "packages/** (contracts, client-runtime, shared, SCM, SSH, Tailscale), workspace configs, scripts, docs, and unclassified fallback.",
  },
];

const PROVIDER_PACKET_PATTERNS: readonly string[] = [
  "packages/provider-*/**",
  "packages/effect-acp/**",
  "packages/effect-codex-app-server/**",
  "apps/server/src/provider/**",
  "apps/server/src/orchestration-v2/Adapters/**",
  "apps/server/stories/Provider*",
  "apps/server/testkit/Provider*",
  "apps/server/testkit/fixtures/provider_*/**",
  "apps/server/testkit/story/Provider*",
  "packages/contracts/src/provider*.ts",
  "packages/contracts/src/acp*.ts",
  "packages/contracts/src/omp*.ts",
];

const AUTH_DPOP_PATTERNS: readonly string[] = [
  "**/auth/**",
  "**/*[aA]uth*",
  "**/*[dD][pP][oO][pP]*",
  "**/*CloudflareAccess*",
  "**/oauth/**",
  "**/*[oO][aA]uth*",
];

const SECRETS_PATTERNS: readonly string[] = [
  "**/[sS]ecrets/**",
  "**/*[sS]ecret*",
  "packages/secret-provider-*/**",
];

const TELEMETRY_PATTERNS: readonly string[] = [
  "**/telemetry/**",
  "**/*[tT]elemetry*",
  "**/analytics/**",
  "**/*[aA]nalytics*",
  "**/observability/**",
  "**/*[tT]racing*",
  "**/*[pP]ost[hH]og*",
  "**/*[aA]xiom*",
  "apps/server/src/server.ts",
];

const HOSTED_RELAY_PATTERNS: readonly string[] = [
  "apps/server/src/relay/**",
  "apps/server/src/cloud/**",
  "apps/server/src/server.ts",
  "apps/web/src/cloud/**",
  "packages/client-runtime/src/relay/**",
  "packages/contracts/src/relay.ts",
  "**/*CloudLink*",
  "**/*[eE]gress*",
  "**/[eE]gress/**",
  "**/*[iI]ngress*",
  "**/[iI]ngress/**",
  "apps/server/vite.config.ts",
  "apps/web/src/branding.ts",
  "scripts/guardrails/**",
];

const AGENT_FEEDBACK_PATTERNS: readonly string[] = [
  "apps/server/src/feedback/**",
  "**/*[fF]eedback*",
];

const VOICE_SPEECH_PATTERNS: readonly string[] = [
  "apps/server/src/speech/**",
  "apps/web/src/speech/**",
  "packages/client-runtime/src/voice-input/**",
  "**/*[vV]oice*",
  "**/*[sS]peech*",
];

const TAURI_DESKTOP_PATTERNS: readonly string[] = ["apps/desktop/**"];

const RUST_PIYING_SIDECAR_PATTERNS: readonly string[] = [
  "native/**",
  "Cargo.toml",
  "Cargo.lock",
  "**/Cargo.toml",
  "**/Cargo.lock",
  "apps/server/src/peer/**",
  "packages/tailscale/**",
  "packages/ssh/**",
  "**/*[pP]iying*",
  "**/*[wW]ire[gG]uard*",
  "**/*[sS]idecar*",
];

const HARBOR_SIMIT_NIX_PATTERNS: readonly string[] = [
  "flake.nix",
  "flake.lock",
  "simit.toml",
  "nix/**",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  ".github/workflows/**",
  "packages/cli/**",
  "packages/shared/src/cliRelease*",
  "packages/shared/src/productHome*",
  "packages/shared/src/productIdentity*",
  "scripts/build-cli-archive*",
  "scripts/build-npm-launcher*",
];

const WEB_PUSH_PATTERNS: readonly string[] = [
  "**/*[wW]eb[pP]ush*",
  "**/*[pP]ush[sS]ubscription*",
  "**/*[pP]ush[nN]otif*",
  "apps/server/src/server.ts",
];

const OMP_ACP_OVERLAY_PATTERNS: readonly string[] = [
  "packages/provider-ohmypi/**",
  "packages/provider-acp/**",
  "packages/provider-acp-registry/**",
  "packages/effect-acp/**",
  "apps/server/src/provider/acp/**",
  "apps/server/src/orchestration-v2/Adapters/Omp*",
  "apps/server/src/orchestration-v2/Adapters/Acp*",
  "**/*[oO]hmypi*",
  "**/*Omp*",
];

const SQLITE_RETENTION_PATTERNS: readonly string[] = [
  "apps/server/src/persistence/Migrations.ts",
  "apps/server/src/persistence/Migrations.test.ts",
  "apps/server/src/persistence/Sqlite.ts",
  "apps/server/src/persistence/Sqlite.test.ts",
  "apps/server/src/persistence/DatabaseMaintenance*",
  "apps/server/src/persistence/DatabaseStorage*",
  "apps/server/src/persistence/ThreadRetention*",
  "apps/server/src/persistence/reclaimSqlitePages*",
  "apps/server/src/persistence/reconcileWebPushMigration*",
  "apps/server/src/persistence/Services/SqliteMaintService*",
  "apps/server/src/persistence/Services/hard-delete-thread.json",
  "apps/server/src/persistence/OrchestrationEventStore*",
  "apps/server/src/persistence/databaseMigrationHead*",
  "apps/server/src/persistence/initializeV2Database*",
  "apps/server/src/persistence/WebPushSubscriptions*",
];

const globCache = new Map<string, RegExp>();

// Custom glob compiler so `**` matches hidden dot-segments (e.g. `.repos/**/.agents/**`),
// which NodePath.matchesGlob skips by default.
export function compileGlob(pattern: string): RegExp {
  const cached = globCache.get(pattern);
  if (cached) return cached;
  let re = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          re += "(?:[^/]+/)*";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close > i + 1) {
        const body = pattern.slice(i + 1, close);
        re += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
        i = close + 1;
      } else {
        re += "\\[";
        i += 1;
      }
    } else if ("\\^$.|+(){}".includes(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += "$";
  const compiled = new RegExp(re);
  globCache.set(pattern, compiled);
  return compiled;
}

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function matchesAny(filePath: string, patterns: readonly string[]): boolean {
  const normalized = normalizePath(filePath);
  return patterns.some((pattern) => compileGlob(pattern).test(normalized));
}

function matchingGlobs(filePath: string, patterns: readonly string[]): string[] {
  const normalized = normalizePath(filePath);
  return patterns.filter((pattern) => compileGlob(pattern).test(normalized));
}

export function classifyExclusion(filePath: string): AutoExclusionMatch | null {
  const normalized = normalizePath(filePath);
  for (const rule of AUTO_EXCLUSION_RULES) {
    if (matchesAny(normalized, rule.patterns)) {
      return rule.tag !== undefined
        ? { ruleId: rule.id, reason: rule.reason, tag: rule.tag }
        : { ruleId: rule.id, reason: rule.reason };
    }
  }
  return null;
}

export function assignSubsystemPacket(filePath: string): SubsystemPacketId {
  const normalized = normalizePath(filePath);
  if (matchesAny(normalized, PROVIDER_PACKET_PATTERNS)) {
    return "providers/acp/omp";
  }
  if (normalized.startsWith("apps/server/")) {
    return "server/orchestration";
  }
  if (normalized.startsWith("apps/web/")) {
    return "web/ui";
  }
  if (normalized.startsWith("apps/mobile/")) {
    return "mobile/android";
  }
  if (normalized.startsWith("apps/desktop/") || normalized.startsWith("native/")) {
    return "desktop/tauri";
  }
  return "shared/tests";
}

export interface PartitionResult {
  excludedByRule: Map<AutoExclusionRuleId, ChangedFile[]>;
  activeFiles: ChangedFile[];
  packetFiles: Map<SubsystemPacketId, ChangedFile[]>;
}

export function partitionChangedFiles(files: readonly ChangedFile[]): PartitionResult {
  const excludedByRule = new Map<AutoExclusionRuleId, ChangedFile[]>();
  for (const rule of AUTO_EXCLUSION_RULES) {
    excludedByRule.set(rule.id, []);
  }
  const packetFiles = new Map<SubsystemPacketId, ChangedFile[]>();
  for (const meta of SUBSYSTEM_PACKET_META) {
    packetFiles.set(meta.id, []);
  }
  const activeFiles: ChangedFile[] = [];

  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  for (const file of sorted) {
    const excluded = classifyExclusion(file.path);
    if (excluded) {
      excludedByRule.get(excluded.ruleId)!.push(file);
      continue;
    }
    activeFiles.push(file);
    const packetId = assignSubsystemPacket(file.path);
    packetFiles.get(packetId)!.push(file);
  }

  return { excludedByRule, activeFiles, packetFiles };
}

class PreflightError extends Error {}

function runGit(
  repoDir: string,
  args: readonly string[],
  allowedStatuses: readonly number[] = [0],
): { status: number; stdout: string; stderr: string } {
  const result = NodeChildProcess.spawnSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: repoDir,
    encoding: "utf8",
    env: GIT_ENV,
    maxBuffer: GIT_MAX_BUFFER,
  });
  if (result.error) {
    throw new PreflightError(`git ${args.join(" ")} failed: ${result.error.message}`);
  }
  const status = result.status ?? 1;
  if (!allowedStatuses.includes(status)) {
    throw new PreflightError(
      `git ${args.join(" ")} exited ${status}: ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return { status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function tryResolveCommit(
  repoDir: string,
  candidates: readonly string[],
): { ref: string; sha: string } | null {
  for (const ref of candidates) {
    const res = runGit(
      repoDir,
      ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      [0, 1, 128],
    );
    const sha = res.stdout.trim();
    if (res.status === 0 && /^[0-9a-f]{40,64}$/.test(sha)) {
      return { ref, sha };
    }
  }
  return null;
}

function resolveTagOrRef(repoDir: string, spec: string): { ref: string; sha: string } {
  const candidates = [spec];
  if (!spec.startsWith("refs/") && !/^[0-9a-f]{40,64}$/.test(spec)) {
    candidates.push(
      `refs/tags/${spec}`,
      `refs/remotes/upstream/tags/${spec}`,
      `refs/canicode-watch/upstream/tags/${spec}`,
      `refs/watch/pingdotgg/t3code/tags/${spec}`,
    );
  }
  const resolved = tryResolveCommit(repoDir, candidates);
  if (!resolved) {
    throw new PreflightError(
      `Could not resolve Git ref "${spec}" in ${repoDir} (tried: ${candidates.join(", ")})`,
    );
  }
  return resolved;
}

function tryResolveForkRef(
  repoDir: string,
  primaryRef: string,
  repoSlug: string,
  shortName: string,
): { ref: string; sha: string } | null {
  const candidates = [
    primaryRef,
    `refs/canicode-watch/${shortName}/main`,
    `refs/watch/${repoSlug}/heads/main`,
    `refs/remotes/${shortName}/main`,
  ];
  return tryResolveCommit(repoDir, candidates);
}

function readGitFile(repoDir: string, commit: string, filePath: string): string | null {
  const res = runGit(repoDir, ["show", `${commit}:${filePath}`], [0, 128]);
  return res.status === 0 ? res.stdout : null;
}

function readGitBlobSha(repoDir: string, commit: string, filePath: string): string | null {
  const res = runGit(
    repoDir,
    ["rev-parse", "--verify", "--quiet", `${commit}:${filePath}`],
    [0, 1, 128],
  );
  const sha = res.stdout.trim();
  return res.status === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

function listTreeFiles(repoDir: string, commit: string, subpath: string): string[] {
  const res = runGit(
    repoDir,
    ["ls-tree", "-r", "-z", "--name-only", commit, "--", subpath],
    [0, 128],
  );
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map(normalizePath)
    .sort();
}

function parseNullDelimitedNameStatus(raw: string): ChangedFile[] {
  const tokens = raw.split("\0");
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const rawStatus = tokens[i]!;
    const rawPath = tokens[i + 1]!;
    if (!rawStatus || !rawPath) continue;
    const code = rawStatus[0] as FileChangeStatus;
    const status: FileChangeStatus =
      code === "A" || code === "M" || code === "D" || code === "T" ? code : "U";
    files.push({ path: normalizePath(rawPath), status });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function diffFilesNoRenames(repoDir: string, fromCommit: string, toCommit: string): ChangedFile[] {
  const res = runGit(repoDir, [
    "diff",
    "--name-status",
    "--no-renames",
    "-z",
    fromCommit,
    toCommit,
  ]);
  return parseNullDelimitedNameStatus(res.stdout);
}

function diffNamesNoRenames(repoDir: string, fromCommit: string, toCommit: string): Set<string> {
  const res = runGit(repoDir, ["diff", "--name-only", "--no-renames", "-z", fromCommit, toCommit]);
  const set = new Set<string>();
  for (const entry of res.stdout.split("\0")) {
    if (entry.length > 0) set.add(normalizePath(entry));
  }
  return set;
}

function countCommitsBetween(repoDir: string, fromCommit: string, toCommit: string): number {
  const res = runGit(repoDir, ["rev-list", "--count", `${fromCommit}..${toCommit}`]);
  return Number.parseInt(res.stdout.trim(), 10) || 0;
}

function isAncestor(repoDir: string, ancestor: string, descendant: string): boolean {
  return (
    runGit(repoDir, ["merge-base", "--is-ancestor", ancestor, descendant], [0, 1]).status === 0
  );
}

function mergeBase(repoDir: string, left: string, right: string): string | null {
  const res = runGit(repoDir, ["merge-base", left, right], [0, 1]);
  const sha = res.stdout.trim();
  return res.status === 0 && sha.length > 0 ? sha : null;
}

function collectFileTouchCounts(
  repoDir: string,
  fromCommit: string,
  toCommit: string,
): Map<string, number> {
  const res = runGit(repoDir, [
    "log",
    "--name-only",
    "-z",
    "--format=",
    `${fromCommit}..${toCommit}`,
  ]);
  const counts = new Map<string, number>();
  for (const chunk of res.stdout.split("\0")) {
    const trimmed = chunk.replace(/^\n+|\n+$/g, "");
    if (!trimmed) continue;
    for (const line of trimmed.split("\n")) {
      const normalized = normalizePath(line.trim());
      if (!normalized) continue;
      counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
    }
  }
  return counts;
}

type Shape = string | number | boolean | { [key: string]: Shape } | Shape[];
type Token = string | Group;
type Group = { open: string; items: Token[] };
type Direction = "request" | "response";

const TERMINAL_METHODS = ["Open", "Attach", "Observe", "Write", "Resize", "Clear", "Close"];
const RPC_NAMES = [
  "WsServerGetConfigRpc",
  "WsSubscribeServerConfigRpc",
  "WsSubscribeTerminalMetadataRpc",
  ...TERMINAL_METHODS.map((method) => `WsTerminal${method}Rpc`),
];
const METHOD_KEYS = [
  "serverGetConfig",
  "subscribeServerConfig",
  "subscribeTerminalMetadata",
  ...TERMINAL_METHODS.map((method) => `terminal${method}`),
];
const TERMINAL_EVENTS = [
  "TerminalAttachSnapshotEvent",
  "TerminalEvent",
  "TerminalStartedEvent",
  "TerminalEventBaseSchema",
  "TerminalMetadataSnapshotEvent",
  "TerminalMetadataUpsertEvent",
  "TerminalMetadataRemoveEvent",
  ...["Output", "Exited", "Closed", "Error", "Cleared", "Restarted", "Activity"].map(
    (event) => `Terminal${event}Event`,
  ),
];
const CONTRACT_DECLARATIONS: Record<string, readonly string[]> = {
  "settings.ts": ["ServerSettings"],
  "server.ts": [
    "ServerConfig",
    "ServerObservability",
    "OtlpEndpointSource",
    "CompactServerConfig",
    "ServerConfigStreamEvent",
    "ServerConfigStreamSnapshotEvent",
    "ServerConfigStreamCompactSnapshotEvent",
    "ServerConfigStreamKeybindingsUpdatedEvent",
    "ServerConfigStreamProviderStatusesEvent",
    "ServerConfigStreamProviderStatusDeltasEvent",
    "ServerConfigStreamSettingsUpdatedEvent",
    "ServerConfigStreamEnvironmentThemesUpdatedEvent",
    "ServerConfigStreamUsageLimitSourcesUpdatedEvent",
    "ServerConfigStreamHostPressureUpdatedEvent",
    "ServerConfigKeybindingsUpdatedPayload",
    "ServerConfigProviderStatusesPayload",
    "ServerConfigProviderStatusDeltasPayload",
    "ServerConfigSettingsUpdatedPayload",
    "ServerConfigEnvironmentThemesUpdatedPayload",
    "ServerConfigUsageLimitSourcesUpdatedPayload",
  ],
  "resourceTelemetry.ts": ["HostPressure", "HostPressureAgent"],
  "environment.ts": [
    "ExecutionEnvironmentDescriptor",
    "ExecutionEnvironmentCapabilities",
    "ExecutionEnvironmentPlatform",
    "ExecutionEnvironmentPlatformOs",
    "ExecutionEnvironmentPlatformArch",
    "ServerInstallation",
    "ServerSelfUpdateCapability",
  ],
  "environmentHttp.ts": ["OptionalBearerHeaders", "OptionalDpopProofHeaders"],
  "auth.ts": [
    "ServerAuthDescriptor",
    "ServerAuthPolicy",
    "ServerAuthBootstrapMethod",
    "ServerAuthSessionMethod",
    "AuthTokenExchangeRequest",
    "AuthAccessTokenResult",
    "AuthTokenExchangeGrantType",
    "AuthAccessTokenType",
    "AuthEnvironmentBootstrapTokenType",
    "AuthClientMetadataDeviceType",
    "AuthCreatePairingCredentialInput",
    "AuthPairingCredentialResult",
    "AuthMcpClientAccess",
    "AuthWebSocketTicketParams",
    "AuthWebSocketTicketUse",
    "AuthWebSocketTicketResult",
  ],
  "relay.ts": [
    "RelayDpopAccessTokenRequest",
    "RelayDpopAccessTokenResponse",
    "RelayDpopProofRequestHeaders",
    "RelayDpopRequestHeaders",
    "RelayDpopTokenExchangeGrantType",
    "RelayJwtSubjectTokenType",
    "RelayAccessTokenType",
    "RelayPublicClientId",
  ],
  "terminal.ts": [
    ...TERMINAL_METHODS.map((method) => `Terminal${method}Input`),
    "TerminalEnvSchema",
    "TerminalEnvKeySchema",
    "TerminalEnvValueSchema",
    "TerminalSummary",
    "TerminalMetadataStreamEvent",
    "TerminalSessionSnapshot",
    "TerminalSessionStatus",
    "TerminalAttachStreamEvent",
    "TerminalSessionInput",
    "TerminalThreadInput",
    "TerminalColsSchema",
    "TerminalRowsSchema",
    "TerminalIdSchema",
    ...TERMINAL_EVENTS,
  ],
};

const CLOSERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

function tokenizeTs(source: string): string[] {
  return Array.from(
    source.matchAll(
      /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|\.\.\.|\S/g,
    ),
    ([token]) => token,
  ).filter((token) => !token.startsWith("//") && !token.startsWith("/*"));
}

function groupTokens(input: string[], at: number, stop: string): Group {
  const items: Token[] = [];
  for (let i = at; i < input.length; i++) {
    const token = input[i]!;
    if (token === stop) return { open: String(i), items };
    if (Object.hasOwn(CLOSERS, token)) {
      const nested = groupTokens(input, i + 1, CLOSERS[token]!);
      i = Number(nested.open);
      items.push({ open: token, items: nested.items });
    } else {
      items.push(token);
    }
  }
  throw new Error(`unterminated expression (expected ${stop})`);
}

function isGroup(value: Token | undefined, open?: string): value is Group {
  return typeof value === "object" && (open === undefined || value.open === open);
}

function splitTokens(items: Token[]): Token[][] {
  const parts: Token[][] = [];
  let part: Token[] = [];
  for (const token of items) {
    if (token === ",") {
      if (part.length) parts.push(part);
      part = [];
    } else {
      part.push(token);
    }
  }
  if (part.length) parts.push(part);
  return parts;
}

function unquoteLiteral(token: string): string {
  if (token.startsWith('"'))
    return JSON.parse(token.replace(/\\x([\da-f]{2})/gi, "\\u00$1")) as string;
  if (token.startsWith("'")) return token.slice(1, -1).replace(/\\(['\\])/g, "$1");
  return token;
}

function compactTokens(items: Token[]): string {
  const out: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const token = items[i]!;
    if (token === "." && items[i + 1] === "annotate" && isGroup(items[i + 2], "(")) {
      i += 2;
      continue;
    }
    if (token === "," && i === items.length - 1) continue;
    if (isGroup(token))
      out.push(`${token.open}${compactTokens(token.items)}${CLOSERS[token.open]}`);
    else if (/^\d[\d_]*$/.test(token)) out.push(token.replaceAll("_", ""));
    else if (/^["']/.test(token)) out.push(JSON.stringify(unquoteLiteral(token)));
    else out.push(token);
  }
  return out.reduce(
    (result, token) =>
      `${result}${/[\w$]$/.test(result) && /^[\w$]/.test(token) ? " " : ""}${token}`,
    "",
  );
}

class StaticContractSource {
  readonly input: string[];
  constructor(source: string) {
    this.input = tokenizeTs(source);
  }
  find(sequence: readonly string[], from = 0): number {
    return this.input.findIndex(
      (_, i) => i >= from && sequence.every((token, offset) => this.input[i + offset] === token),
    );
  }
  declaration(name: string): Token[] {
    const at = this.find(["const", name, "="]);
    if (at < 0) throw new Error(`missing declaration ${name}`);
    return groupTokens(this.input, at + 3, ";").items;
  }
  endpoint(name: string): Shape {
    const at = this.input.findIndex(
      (token, i) =>
        token === "HttpApiEndpoint" &&
        this.input[i + 1] === "." &&
        this.input[i + 3] === "(" &&
        unquoteLiteral(this.input[i + 4] ?? "") === name,
    );
    if (at < 0) throw new Error(`missing HTTP endpoint ${name}`);
    const [, path, wiring] = splitTokens(groupTokens(this.input, at + 4, ")").items);
    return {
      method: this.input[at + 2]!.toUpperCase(),
      path: unquoteLiteral(compactTokens(path!)),
      wiring: this.shape(wiring!),
    };
  }
  fields(items: Token[]): Record<string, Shape> {
    const result: Record<string, Shape> = Object.create(null);
    for (const [key, colon, ...value] of splitTokens(items)) {
      if (key === "..." && typeof colon === "string") {
        const spread = this.shape(this.declaration(colon));
        if (typeof spread !== "object" || Array.isArray(spread) || !("fields" in spread)) {
          throw new Error(`unsupported field spread ${colon}`);
        }
        Object.assign(result, spread.fields);
      } else {
        if (typeof key !== "string" || colon !== ":") {
          throw new Error(`unsupported field ${compactTokens([key!, colon!])}`);
        }
        result[unquoteLiteral(key)] = this.schema(value);
      }
    }
    return result;
  }
  shape(items: Token[]): Shape {
    const [a, dot, member, args] = items;
    if (isGroup(a, "{")) return { fields: this.fields(a.items) };
    if (a === "Schema" && dot === "." && isGroup(args, "(")) {
      const inner = splitTokens(args.items)[0] ?? [];
      if ((member === "optional" || member === "optionalKey") && items.length === 4) {
        return { presence: member, schema: this.shape(inner) };
      }
      let shape: { [key: string]: Shape } | undefined;
      if (member === "Struct" && isGroup(inner[0], "{")) {
        shape = { fields: this.fields(inner[0].items) };
      } else if ((member === "Union" || member === "Literals") && isGroup(inner[0], "[")) {
        shape = { [member]: splitTokens(inner[0].items).map((part) => this.shape(part)) };
      }
      if (shape !== undefined) {
        const suffix = compactTokens(items.slice(4));
        return suffix ? { ...shape, suffix } : shape;
      }
    }
    const text = compactTokens(
      items.filter(
        (_, i) => !(i >= items.length - 2 && items.at(-2) === "as" && items.at(-1) === "const"),
      ),
    );
    return /^\d+$/.test(text) ? Number(text) : text;
  }
  schema(items: Token[]): Shape {
    for (let i = 0; i + 2 < items.length; i++) {
      const args = items[i + 2];
      if (items[i] !== "." || items[i + 1] !== "pipe" || !isGroup(args, "(")) continue;
      const transforms = splitTokens(args.items);
      const kept = transforms.filter(
        (part) => !/^Schema\.withDecodingDefault(?:Key)?\(/.test(compactTokens(part)),
      );
      if (kept.length === transforms.length) continue;
      const tail: Token[] = kept.length
        ? [
            ".",
            "pipe",
            {
              open: "(",
              items: kept.flatMap((part, index) => (index ? [",", ...part] : part)),
            },
          ]
        : [];
      return {
        presence: "decodingDefault",
        schema: this.shape([...items.slice(0, i), ...tail, ...items.slice(i + 3)]),
      };
    }
    const shape = this.shape(items);
    if (typeof shape === "object" && !Array.isArray(shape) && "presence" in shape) return shape;
    return { presence: "required", schema: shape };
  }
}

function captureMobileContract(
  read: (filePath: string) => string,
  lock?: string,
  pinnedEffectVersion = DEFAULT_EFFECT_VERSION,
): {
  shape: Shape;
  captureErrors: string[];
} {
  const contract = (file: string) =>
    new StaticContractSource(read(`packages/contracts/src/${file}`));
  const schemas: Record<string, Shape> = {};
  for (const [file, names] of Object.entries(CONTRACT_DECLARATIONS)) {
    const source = contract(file);
    for (const name of names) schemas[name] = source.shape(source.declaration(name));
  }
  const rpc = contract("rpc.ts");
  const map = rpc.shape(rpc.declaration("WS_METHODS")) as {
    fields: Record<string, { schema: Shape }>;
  };
  const groupArgs = rpc.declaration("WsRpcGroup")[3];
  if (!isGroup(groupArgs, "(")) throw new Error("missing WsRpcGroup binding");
  const registered = splitTokens(groupArgs.items).map(compactTokens);
  const methods: Record<string, Shape> = {};
  for (const [index, name] of RPC_NAMES.entries()) {
    if (!registered.includes(name)) throw new Error(`WsRpcGroup no longer registers ${name}`);
    const key = METHOD_KEYS[index]!;
    const [ctor, dot, make, args] = rpc.declaration(name);
    if (ctor !== "Rpc" || dot !== "." || make !== "make" || !isGroup(args, "(")) {
      throw new Error(`missing Rpc.make binding for ${name}`);
    }
    const [method, wiring] = splitTokens(args.items);
    const wireName = map.fields[key]?.schema;
    if (compactTokens(method!) !== `WS_METHODS.${key}` || typeof wireName !== "string") {
      throw new Error(`missing RPC method binding ${key}`);
    }
    if (!isGroup(wiring?.[0], "{")) throw new Error(`missing RPC wiring for ${name}`);
    const fields = rpc.fields(wiring[0].items);
    const stream = fields.stream;
    const streamValue =
      typeof stream === "object" && !Array.isArray(stream) ? stream.schema : undefined;
    if (stream !== undefined && streamValue !== "true" && streamValue !== "false") {
      throw new Error(`invalid stream flag for ${name}`);
    }
    delete fields.stream;
    methods[name] = {
      method: unquoteLiteral(wireName),
      stream: streamValue === "true",
      wiring: { fields },
    };
  }
  const environment = contract("environmentHttp.ts");
  const pair = new StaticContractSource(read("apps/web/src/routes/pair.tsx"));
  const pairArgs = pair.declaration("Route");
  if (pairArgs[0] !== "createFileRoute" || !isGroup(pairArgs[1], "(")) {
    throw new Error("missing pairing route");
  }
  const remote = new StaticContractSource(read("packages/shared/src/remote.ts"));
  const pairingToken = unquoteLiteral(compactTokens(remote.declaration("PAIRING_TOKEN_PARAM")));
  const setToken = remote.declaration("setPairingTokenOnUrl").find((item) => isGroup(item, "{"));
  if (
    !isGroup(setToken, "{") ||
    !compactTokens(setToken.items).includes(
      "next.hash=new URLSearchParams([[PAIRING_TOKEN_PARAM,credential]]).toString()",
    )
  ) {
    throw new Error("pairing token is not written to the fragment");
  }
  const wsErrors: string[] = [];
  const ws = new StaticContractSource(read("apps/server/src/ws.ts"));
  const wsRoute = ws.input.findIndex(
    (token, i) =>
      token === "HttpRouter" &&
      ws.input[i + 1] === "." &&
      ws.input[i + 2] === "add" &&
      ws.input[i + 3] === "(" &&
      unquoteLiteral(ws.input[i + 4] ?? "") === "GET" &&
      ws.input[i + 5] === "," &&
      unquoteLiteral(ws.input[i + 6] ?? "") === "/ws",
  );
  let websocketFraming = "json";
  if (wsRoute < 0) {
    websocketFraming = "missing";
    wsErrors.push("missing /ws GET route");
  } else {
    const wsRouteEnd = Number(groupTokens(ws.input, wsRoute + 4, ")").open);
    const layerProvideFraming = ws.find(
      ["Layer", ".", "provideMerge", "(", "RpcSerialization", ".", "layerJson", ")"],
      wsRoute + 4,
    );
    const effectProvideFraming = ws.find(
      ["Effect", ".", "provide", "(", "RpcSerialization", ".", "layerJson", ")"],
      wsRoute + 4,
    );
    if (layerProvideFraming < 0 || layerProvideFraming >= wsRouteEnd) {
      if (effectProvideFraming >= 0 && effectProvideFraming < wsRouteEnd) {
        wsErrors.push(
          "check-mobile-contract.ts compatibility: apps/server/src/ws.ts refactored Layer.provideMerge(RpcSerialization.layerJson) to Effect.provide(RpcSerialization.layerJson)",
        );
      } else {
        websocketFraming = "missing";
        wsErrors.push("missing JSON RPC framing for /ws");
      }
    }
  }
  const transport = contract("environment.ts");
  const terminal = contract("terminal.ts");
  const protocol = Object.fromEntries(
    [
      "ORCHESTRATION_PROTOCOL_VERSION",
      "ORCHESTRATION_PROTOCOL_VERSION_TEXT",
      "ORCHESTRATION_PROTOCOL_QUERY_PARAM",
      "ORCHESTRATION_PROTOCOL_HEADER",
    ].map((name) => [name, transport.shape(transport.declaration(name))]),
  );
  const constants = Object.fromEntries(
    [
      "TERMINAL_BRACKETED_PASTE_START",
      "TERMINAL_BRACKETED_PASTE_END",
      "TERMINAL_WRITE_MAX_LENGTH",
    ].map((name) => [name, terminal.shape(terminal.declaration(name))]),
  );
  const pins = parseEffectWorkspacePins(read("pnpm-workspace.yaml"));
  const catalogEffect = pins.catalog.get("effect") ?? "missing";
  const overrideRaw = pins.overrides.get("effect") ?? "missing";
  if (lock !== undefined) {
    const lockCheck = inspectLockfileEffectImporters(lock, pinnedEffectVersion);
    wsErrors.push(...lockCheck.errors);
  }
  return {
    captureErrors: wsErrors,
    shape: {
      baselineCommit: "c0eed7328db2609e5a535be704e90638aef1c111",
      tag: DEFAULT_BASELINE_TAG,
      effectVersion: {
        catalog: catalogEffect,
        override: overrideRaw === "catalog:" ? catalogEffect : overrideRaw,
      },
      protocol,
      constants,
      methods,
      endpoints: {
        pair: unquoteLiteral(compactTokens(pairArgs[1].items)),
        pairingFragment: `#${pairingToken}`,
        descriptor: environment.endpoint("descriptor"),
        websocket: "/ws",
        websocketFraming,
        websocketTicketFor: environment.endpoint("webSocketTicketFor"),
        pairingCredential: environment.endpoint("pairingCredential"),
        token: environment.endpoint("token"),
        relayDpopToken: contract("relay.ts").endpoint("exchangeDpopAccessToken"),
      },
      schemas,
    },
  };
}

function isRequestSchemaPath(at: string): boolean {
  return /^contract\.schemas\.(?:OptionalBearerHeaders|Terminal(?:Session|Thread|Open|Attach|Observe|Write|Resize|Clear|Close)Input|Auth(?:TokenExchangeRequest|CreatePairingCredentialInput|WebSocketTicketParams)|RelayDpopAccessTokenRequest)$/.test(
    at,
  );
}

export function compareContractShapes(
  expected: Shape,
  actual: Shape | undefined,
  at: string,
  direction: Direction = "response",
): string[] {
  if (isRequestSchemaPath(at) || /\.(?:payload|params|headers)$/.test(at)) direction = "request";
  if (expected === actual) return [];
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const closedResponse =
      at === "contract.schemas.TerminalSessionStatus.Literals" ||
      /^contract\.schemas\.(?:ServerConfigStreamEvent|TerminalAttachStreamEvent|TerminalEvent|TerminalMetadataStreamEvent)\.Union$/.test(
        at,
      );
    const missing = expected.flatMap((member) =>
      actual.some(
        (candidate) => compareContractShapes(member, candidate, at, direction).length === 0,
      )
        ? []
        : [`${at}: missing variant ${JSON.stringify(member)}`],
    );
    if (!closedResponse) return missing;
    return missing.concat(
      actual.flatMap((member) =>
        expected.some(
          (candidate) => compareContractShapes(candidate, member, at, direction).length === 0,
        )
          ? []
          : [`${at}: added variant ${JSON.stringify(member)}`],
      ),
    );
  }
  if (
    typeof expected === "object" &&
    !Array.isArray(expected) &&
    typeof actual === "object" &&
    !Array.isArray(actual)
  ) {
    const failures = Object.entries(expected).flatMap(([key, value]) => {
      if (key === "presence" && value === "optionalKey" && actual[key] === "optional") return [];
      return compareContractShapes(value, actual[key], `${at}.${key}`, direction);
    });
    if (direction === "request") {
      if ("fields" in expected && !("suffix" in expected) && "suffix" in actual) {
        failures.push(`${at}: added a struct-level constraint`);
      }
      if (at.endsWith(".fields")) {
        for (const [field, shape] of Object.entries(actual)) {
          if (
            !Object.hasOwn(expected, field) &&
            typeof shape === "object" &&
            !Array.isArray(shape) &&
            shape.presence === "required"
          ) {
            failures.push(`${at}.${field}: added required request field`);
          }
        }
      }
    }
    return failures;
  }
  return [
    `${at}: expected ${JSON.stringify(expected)}, got ${actual === undefined ? "missing" : JSON.stringify(actual)}`,
  ];
}

function extractExportedSymbols(source: string): Set<string> {
  const symbols = new Set<string>();
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const declRe =
    /^\s*export\s+(?:declare\s+)?(?:const|let|var|type|interface|class|function)\s+([A-Za-z_$][\w$]*)/gm;
  for (const match of stripped.matchAll(declRe)) {
    if (match[1]) symbols.add(match[1]);
  }
  const starAsRe = /^\s*export\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+["']([^"']+)["']/gm;
  for (const match of stripped.matchAll(starAsRe)) {
    if (match[1]) symbols.add(match[1]);
  }
  const starRe = /^\s*export\s+\*\s+from\s+["']([^"']+)["']/gm;
  for (const match of stripped.matchAll(starRe)) {
    if (match[1]) symbols.add(`export * from "${match[1]}"`);
  }
  const namedRe = /^\s*export\s+(?:type\s+)?\{([\s\S]*?)\}(?:\s+from\s+["'][^"']+["'])?/gm;
  for (const match of stripped.matchAll(namedRe)) {
    const body = match[1] ?? "";
    for (const rawItem of body.split(",")) {
      const cleaned = rawItem.replace(/^\s*type\s+/, "").trim();
      if (!cleaned) continue;
      const asParts = cleaned.split(/\s+as\s+/);
      const exportedName = (asParts[1] ?? asParts[0] ?? "").trim();
      if (/^[A-Za-z_$][\w$]*$/.test(exportedName)) {
        symbols.add(exportedName);
      }
    }
  }
  return symbols;
}

function extractWsMethodEntries(source: string): Map<string, string> {
  const methods = new Map<string, string>();
  const blockMatch = /export\s+const\s+WS_METHODS\s*=\s*\{([\s\S]*?)\}\s*as\s+const/.exec(source);
  if (!blockMatch?.[1]) return methods;
  const entryRe = /^\s*([A-Za-z_$][\w$]*)\s*:\s*["']([^"']+)["']/gm;
  for (const match of blockMatch[1].matchAll(entryRe)) {
    if (match[1] && match[2]) methods.set(match[1], match[2]);
  }
  return methods;
}

export function evaluateMobileContract(params: {
  baselineTag: string;
  changedFiles: readonly ChangedFile[];
  snapshotJson: string | null;
  readBaseFile: (path: string) => string | null;
  readTargetFile: (path: string) => string | null;
}): MobileContractGuardrail {
  const contractFiles = params.changedFiles
    .filter((file) => file.path.startsWith("packages/contracts/"))
    .sort((a, b) => a.path.localeCompare(b.path));
  const changedContractFiles = contractFiles.map((file) => file.path);
  const deletedContractFiles = contractFiles
    .filter((file) => file.status === "D")
    .map((file) => file.path);

  const breakingSignals: MobileContractSignal[] = [];
  const additiveSignals: MobileContractSignal[] = [];

  for (const file of contractFiles) {
    if (file.path.endsWith(".test.ts") || file.path.endsWith(".spec.ts")) continue;
    if (file.status === "D") {
      breakingSignals.push({
        path: file.path,
        kind: "deleted_file",
        detail: `Deleted contract file ${file.path}`,
      });
      continue;
    }
    if (file.status === "A") {
      additiveSignals.push({
        path: file.path,
        kind: "added_file",
        detail: `Added contract file ${file.path}`,
      });
      continue;
    }
    if (!file.path.endsWith(".ts")) continue;
    const baseSource = params.readBaseFile(file.path);
    const targetSource = params.readTargetFile(file.path);
    if (baseSource === null || targetSource === null) continue;

    const baseExports = extractExportedSymbols(baseSource);
    const targetExports = extractExportedSymbols(targetSource);
    for (const sym of [...baseExports].sort()) {
      if (!targetExports.has(sym)) {
        breakingSignals.push({
          path: file.path,
          kind: "removed_export",
          detail: `Removed or renamed export ${sym}`,
        });
      }
    }
    for (const sym of [...targetExports].sort()) {
      if (!baseExports.has(sym)) {
        additiveSignals.push({
          path: file.path,
          kind: "added_export",
          detail: `Added export ${sym}`,
        });
      }
    }

    if (file.path === "packages/contracts/src/rpc.ts") {
      const baseMethods = extractWsMethodEntries(baseSource);
      const targetMethods = extractWsMethodEntries(targetSource);
      for (const [key, wire] of [...baseMethods.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const nextWire = targetMethods.get(key);
        if (nextWire === undefined) {
          breakingSignals.push({
            path: file.path,
            kind: "removed_rpc_method",
            detail: `Removed WS_METHODS.${key} (${wire})`,
          });
        } else if (nextWire !== wire) {
          breakingSignals.push({
            path: file.path,
            kind: "removed_rpc_method",
            detail: `Renamed WS_METHODS.${key} wire name (${wire} -> ${nextWire})`,
          });
        }
      }
      for (const [key, wire] of [...targetMethods.entries()].sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        if (!baseMethods.has(key)) {
          additiveSignals.push({
            path: file.path,
            kind: "added_rpc_method",
            detail: `Added WS_METHODS.${key} (${wire})`,
          });
        }
      }
    }
  }

  let snapshotChecked = false;
  let snapshotCompatible: boolean | null = null;
  let snapshotFailures: string[] = [];

  if (params.snapshotJson !== null) {
    snapshotChecked = true;
    try {
      const snapshot = JSON.parse(params.snapshotJson) as Shape;
      const digest = NodeCrypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      if (digest !== SNAPSHOT_BASELINE_DIGEST) {
        snapshotFailures = ["snapshot digest does not match immutable v0.1.14 baseline"];
        snapshotCompatible = false;
      } else {
        const targetLock = params.readTargetFile("pnpm-lock.yaml") ?? undefined;
        const captured = captureMobileContract((filePath) => {
          const content = params.readTargetFile(filePath);
          if (content === null) throw new Error(`missing target file ${filePath}`);
          return content;
        }, targetLock);
        snapshotFailures = [
          ...captured.captureErrors,
          ...compareContractShapes(snapshot, captured.shape, "contract"),
        ];
        snapshotCompatible = snapshotFailures.length === 0;
      }
    } catch (error) {
      snapshotCompatible = false;
      snapshotFailures = [error instanceof Error ? error.message : String(error)];
    }
  }

  for (const failure of snapshotFailures) {
    breakingSignals.push({
      path: SNAPSHOT_PATH,
      kind: "snapshot_incompatible",
      detail: failure,
    });
  }

  const hasSnapshotBreak = snapshotChecked && snapshotCompatible === false;
  const hasBreakingDiff = breakingSignals.length > 0;
  let status: GuardrailStatus = "pass";
  if (
    hasSnapshotBreak ||
    breakingSignals.some(
      (s) =>
        s.kind === "removed_rpc_method" ||
        s.kind === "deleted_file" ||
        (s.kind === "removed_export" && s.path === "packages/contracts/src/index.ts"),
    )
  ) {
    status = "fail";
  } else if (hasBreakingDiff || changedContractFiles.length > 0) {
    status = "warn";
  }

  const summary = hasSnapshotBreak
    ? `Target breaks ${params.baselineTag} mobile contract snapshot (${snapshotFailures.length} incompatibilities, ${breakingSignals.length} breaking / ${additiveSignals.length} additive signals across ${changedContractFiles.length} contract files).`
    : hasBreakingDiff
      ? `Snapshot ${snapshotChecked ? "PASS" : "not checked"}, but ${breakingSignals.length} potential breaking export/file removals found across ${changedContractFiles.length} contract files (${additiveSignals.length} additive).`
      : changedContractFiles.length > 0
        ? `Additive contract changes across ${changedContractFiles.length} files (${additiveSignals.length} additive signals); ${params.baselineTag} snapshot ${snapshotChecked ? "PASS" : "skipped"}.`
        : "No packages/contracts/** changes detected.";

  return {
    status,
    baselineTag: params.baselineTag,
    snapshotChecked,
    snapshotCompatible,
    snapshotFailures,
    changedContractFiles,
    deletedContractFiles,
    breakingSignals,
    additiveSignals,
    summary,
  };
}

export interface EffectWorkspacePins {
  catalog: Map<string, string>;
  overrides: Map<string, string>;
  patchedDependencies: Map<string, string>;
}

function extractYamlSection(yaml: string, section: string): string {
  const match = yaml.match(
    new RegExp(
      `^${section}:[ \\t]*(?:#.*)?\\r?\\n((?:[ \\t].*\\r?\\n?|\\r?\\n|#.*\\r?\\n?)*)`,
      "m",
    ),
  );
  return match?.[1] ?? "";
}

function parseYamlKeyValues(sectionBody: string): Map<string, string> {
  const out = new Map<string, string>();
  const lineRe = /^  (?:"([^"]+)"|'([^']+)'|([^\s:#"']+)):\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/gm;
  for (const match of sectionBody.matchAll(lineRe)) {
    const key = match[1] ?? match[2] ?? match[3];
    const value = match[4] ?? match[5] ?? match[6];
    if (key !== undefined && value !== undefined) {
      out.set(key, value);
    }
  }
  return out;
}

export function isEffectPackageName(name: string): boolean {
  return (
    name === "effect" ||
    name.startsWith("@effect/") ||
    name.startsWith("effect@") ||
    name.includes(">effect") ||
    name.includes(">@effect/")
  );
}

export function isCoreEffectPackage(name: string): boolean {
  if (name.startsWith("@effect/tsgo") || name.startsWith("@effect/language-service")) {
    return false;
  }
  return isEffectPackageName(name);
}

export function parseEffectWorkspacePins(yaml: string): EffectWorkspacePins {
  const filterEffect = (entries: Map<string, string>): Map<string, string> => {
    const filtered = new Map<string, string>();
    for (const [key, value] of entries) {
      if (isEffectPackageName(key)) filtered.set(key, value);
    }
    return filtered;
  };
  return {
    catalog: filterEffect(parseYamlKeyValues(extractYamlSection(yaml, "catalog"))),
    overrides: filterEffect(parseYamlKeyValues(extractYamlSection(yaml, "overrides"))),
    patchedDependencies: filterEffect(
      parseYamlKeyValues(extractYamlSection(yaml, "patchedDependencies")),
    ),
  };
}

export function parsePackageJsonEffectDeps(jsonText: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    for (const field of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      const section = parsed[field];
      if (!section || typeof section !== "object" || Array.isArray(section)) continue;
      for (const [name, version] of Object.entries(section as Record<string, unknown>)) {
        if (typeof version === "string" && isEffectPackageName(name)) {
          out.set(`${field}:${name}`, version);
        }
      }
    }
  } catch {
    // Ignore malformed JSON in non-parseable fixture files.
  }
  return out;
}

export function inspectLockfileEffectImporters(
  lockYaml: string,
  pinnedEffectVersion: string,
): { found: boolean; mismatchedVersions: string[]; errors: string[] } {
  let found = false;
  const mismatched = new Set<string>();
  const errors: string[] = [];
  for (const [, importers] of lockYaml.matchAll(
    /^importers:[ \t]*\r?\n((?:^[ \t][^\r\n]*\r?\n|^\r?\n)*)/gm,
  )) {
    for (const [effect] of importers!.matchAll(
      /^      (?:effect|'effect'|"effect"):[^\n]*(?:\n^ {8}[^\n]*)*/gm,
    )) {
      found = true;
      const version = effect.match(/^ {8}version: ["']?([^(\s"']+)/m)?.[1];
      if (version !== pinnedEffectVersion) {
        const actual = version ?? "missing";
        mismatched.add(actual);
        errors.push(
          `pnpm-lock.yaml: expected effect importer version ${pinnedEffectVersion}, got ${actual}`,
        );
      }
    }
  }
  if (!found) {
    errors.push("pnpm-lock.yaml: no effect resolutions in importers");
  }
  return { found, mismatchedVersions: [...mismatched].sort(), errors };
}

export function evaluateEffectCatalogDiff(params: {
  pinnedEffectVersion: string;
  baseWorkspaceYaml: string | null;
  targetWorkspaceYaml: string | null;
  canicodeWorkspaceYaml: string | null;
  baseLockYaml?: string | null;
  targetLockYaml?: string | null;
  canicodeLockYaml?: string | null;
  packageJsonDiffs: ReadonlyArray<{
    path: string;
    baseJson: string | null;
    targetJson: string | null;
    canicodeJson: string | null;
  }>;
}): EffectCatalogGuardrail {
  const emptyPins: EffectWorkspacePins = {
    catalog: new Map(),
    overrides: new Map(),
    patchedDependencies: new Map(),
  };
  const basePins = params.baseWorkspaceYaml
    ? parseEffectWorkspacePins(params.baseWorkspaceYaml)
    : emptyPins;
  const targetPins = params.targetWorkspaceYaml
    ? parseEffectWorkspacePins(params.targetWorkspaceYaml)
    : emptyPins;
  const canicodePins = params.canicodeWorkspaceYaml
    ? parseEffectWorkspacePins(params.canicodeWorkspaceYaml)
    : emptyPins;

  const changes: EffectCatalogPinChange[] = [];
  const checkSection = (
    section: "catalog" | "overrides" | "patchedDependencies",
    baseMap: Map<string, string>,
    targetMap: Map<string, string>,
    canicodeMap: Map<string, string>,
  ) => {
    const keys = new Set([...baseMap.keys(), ...targetMap.keys()]);
    for (const key of [...keys].sort()) {
      const baseVersion = baseMap.get(key) ?? null;
      const targetVersion = targetMap.get(key) ?? null;
      const canicodeVersion = canicodeMap.get(key) ?? null;
      if (baseVersion === targetVersion) continue;
      const core = isCoreEffectPackage(key);
      const effectiveTarget =
        section === "overrides" && targetVersion === "catalog:"
          ? (targetPins.catalog.get(key) ?? targetVersion)
          : targetVersion;
      const removedCorePin =
        core && section !== "patchedDependencies" && baseVersion !== null && targetVersion === null;
      const breaksPin =
        removedCorePin ||
        (core &&
          section !== "patchedDependencies" &&
          effectiveTarget !== null &&
          effectiveTarget !== "catalog:" &&
          effectiveTarget !== "-" &&
          effectiveTarget !== params.pinnedEffectVersion);
      changes.push({
        name: key,
        section,
        file: "pnpm-workspace.yaml",
        baseVersion,
        targetVersion,
        canicodeVersion,
        isCoreEffect: core,
        breaksPin,
      });
    }
  };

  checkSection("catalog", basePins.catalog, targetPins.catalog, canicodePins.catalog);
  checkSection("overrides", basePins.overrides, targetPins.overrides, canicodePins.overrides);
  checkSection(
    "patchedDependencies",
    basePins.patchedDependencies,
    targetPins.patchedDependencies,
    canicodePins.patchedDependencies,
  );

  const changedPackageJsonFiles: string[] = [];
  for (const item of [...params.packageJsonDiffs].sort((a, b) => a.path.localeCompare(b.path))) {
    const baseDeps = item.baseJson
      ? parsePackageJsonEffectDeps(item.baseJson)
      : new Map<string, string>();
    const targetDeps = item.targetJson
      ? parsePackageJsonEffectDeps(item.targetJson)
      : new Map<string, string>();
    const canicodeDeps = item.canicodeJson
      ? parsePackageJsonEffectDeps(item.canicodeJson)
      : new Map<string, string>();
    const keys = new Set([...baseDeps.keys(), ...targetDeps.keys()]);
    let fileHadChange = false;
    for (const key of [...keys].sort()) {
      const baseVersion = baseDeps.get(key) ?? null;
      const targetVersion = targetDeps.get(key) ?? null;
      const canicodeVersion = canicodeDeps.get(key) ?? null;
      if (baseVersion === targetVersion) continue;
      fileHadChange = true;
      const pkgName = key.slice(key.indexOf(":") + 1);
      const core = isCoreEffectPackage(pkgName);
      const breaksPin =
        core &&
        targetVersion !== null &&
        targetVersion !== "catalog:" &&
        targetVersion !== params.pinnedEffectVersion;
      changes.push({
        name: key,
        section: "packageJson",
        file: item.path,
        baseVersion,
        targetVersion,
        canicodeVersion,
        isCoreEffect: core,
        breaksPin,
      });
    }
    if (fileHadChange) changedPackageJsonFiles.push(item.path);
  }

  if (params.targetLockYaml) {
    const lockCheck = inspectLockfileEffectImporters(
      params.targetLockYaml,
      params.pinnedEffectVersion,
    );
    if (lockCheck.errors.length > 0) {
      const baseLockCheck = params.baseLockYaml
        ? inspectLockfileEffectImporters(params.baseLockYaml, params.pinnedEffectVersion)
        : null;
      const canicodeLockCheck = params.canicodeLockYaml
        ? inspectLockfileEffectImporters(params.canicodeLockYaml, params.pinnedEffectVersion)
        : null;
      changes.push({
        name: "importers:effect",
        section: "lockfile",
        file: "pnpm-lock.yaml",
        baseVersion:
          baseLockCheck === null
            ? null
            : baseLockCheck.mismatchedVersions.length > 0
              ? baseLockCheck.mismatchedVersions.join(",")
              : baseLockCheck.found
                ? params.pinnedEffectVersion
                : null,
        targetVersion:
          lockCheck.mismatchedVersions.length > 0 ? lockCheck.mismatchedVersions.join(",") : null,
        canicodeVersion:
          canicodeLockCheck === null
            ? null
            : canicodeLockCheck.mismatchedVersions.length > 0
              ? canicodeLockCheck.mismatchedVersions.join(",")
              : canicodeLockCheck.found
                ? params.pinnedEffectVersion
                : null,
        isCoreEffect: true,
        breaksPin: true,
      });
    }
  }

  const baseEffectVersion = basePins.catalog.get("effect") ?? null;
  const targetEffectVersion = targetPins.catalog.get("effect") ?? null;
  const canicodeEffectVersion = canicodePins.catalog.get("effect") ?? null;

  const missingTargetCorePin = params.targetWorkspaceYaml !== null && targetEffectVersion === null;
  const coreCatalogDrift =
    missingTargetCorePin ||
    (targetEffectVersion !== null && targetEffectVersion !== params.pinnedEffectVersion) ||
    changes.some((change) => change.breaksPin);

  let status: GuardrailStatus = "pass";
  if (coreCatalogDrift) {
    status = "fail";
  } else if (changes.length > 0) {
    status = "warn";
  }

  const reportedTargetVersion =
    targetEffectVersion ??
    (params.targetWorkspaceYaml !== null ? "missing" : params.pinnedEffectVersion);
  const summary = coreCatalogDrift
    ? `Core Effect pin drift detected (pinned ${params.pinnedEffectVersion}, target ${reportedTargetVersion}; ${changes.filter((c) => c.breaksPin).length} pin-breaking entries).`
    : changes.length > 0
      ? `Core Effect stays pinned at ${reportedTargetVersion}; ${changes.length} Effect ecosystem/tooling pin changes (${changedPackageJsonFiles.length} package.json files).`
      : `Effect catalog stays pinned at ${reportedTargetVersion} with zero Effect ecosystem pin changes.`;
  return {
    status,
    pinnedEffectVersion: params.pinnedEffectVersion,
    baseEffectVersion,
    targetEffectVersion,
    canicodeEffectVersion,
    coreVersionDrift: coreCatalogDrift,
    catalogChanges: changes,
    changedPackageJsonFiles,
    summary,
  };
}

function parseMigrationNumber(filePath: string): number | null {
  const base = NodePath.posix.basename(filePath);
  if (base.endsWith(".test.ts") || base.endsWith(".spec.ts")) return null;
  const match = /^(\d+)_/.exec(base);
  return match?.[1] ? Number.parseInt(match[1], 10) : null;
}

export function evaluateSqliteMigrations(params: {
  activeFiles: readonly ChangedFile[];
  canicodeMigrationFiles: readonly string[];
  canicodeModifiedFiles: ReadonlySet<string>;
  targetMigrationFingerprint?: (filePath: string) => string | null;
  canicodeMigrationFingerprint?: (filePath: string) => string | null;
}): SqliteMigrationsGuardrail {
  const migrationPrefix = "apps/server/src/persistence/Migrations/";
  const persistencePrefix = "apps/server/src/persistence/";

  const addedMigrations: MigrationEntry[] = [];
  const modifiedMigrations: MigrationEntry[] = [];
  const deletedMigrations: MigrationEntry[] = [];
  const allPersistenceFiles: string[] = [];
  const retentionOverlaySet = new Set<string>();

  for (const file of params.activeFiles) {
    if (file.path.startsWith(persistencePrefix) || /sqlite/i.test(file.path)) {
      allPersistenceFiles.push(file.path);
    }
    if (
      matchesAny(file.path, SQLITE_RETENTION_PATTERNS) ||
      (file.path.startsWith(persistencePrefix) && params.canicodeModifiedFiles.has(file.path))
    ) {
      retentionOverlaySet.add(file.path);
    }
    if (!file.path.startsWith(migrationPrefix)) continue;
    const entry: MigrationEntry = {
      id: parseMigrationNumber(file.path),
      path: file.path,
    };
    if (file.status === "A") addedMigrations.push(entry);
    else if (file.status === "D") deletedMigrations.push(entry);
    else modifiedMigrations.push(entry);
  }

  const canicodeById = new Map<number, string>();
  for (const filePath of params.canicodeMigrationFiles) {
    const id = parseMigrationNumber(filePath);
    if (id !== null) canicodeById.set(id, filePath);
  }

  const migrationIdCollisions: MigrationCollision[] = [];
  for (const added of addedMigrations) {
    if (added.id === null) continue;
    const existing = canicodeById.get(added.id);
    if (!existing) continue;
    if (existing !== added.path) {
      migrationIdCollisions.push({
        id: added.id,
        upstreamPath: added.path,
        canicodePath: existing,
      });
    } else {
      const targetFp = params.targetMigrationFingerprint?.(added.path) ?? null;
      const canicodeFp = params.canicodeMigrationFingerprint?.(existing) ?? null;
      if (targetFp === null || canicodeFp === null || targetFp !== canicodeFp) {
        migrationIdCollisions.push({
          id: added.id,
          upstreamPath: added.path,
          canicodePath: existing,
        });
      }
    }
  }
  migrationIdCollisions.sort((a, b) => a.id - b.id);

  const retentionOverlayTouchedFiles = [...retentionOverlaySet].sort();
  const numberedAdded = addedMigrations.filter((entry) => entry.id !== null);
  const numberedDeleted = deletedMigrations.filter((entry) => entry.id !== null);

  let status: GuardrailStatus = "pass";
  if (migrationIdCollisions.length > 0 || numberedDeleted.length > 0) {
    status = "fail";
  } else if (
    addedMigrations.length > 0 ||
    modifiedMigrations.length > 0 ||
    deletedMigrations.length > 0 ||
    retentionOverlayTouchedFiles.length > 0
  ) {
    status = "warn";
  }

  const hasAnyChange =
    addedMigrations.length > 0 ||
    modifiedMigrations.length > 0 ||
    deletedMigrations.length > 0 ||
    retentionOverlayTouchedFiles.length > 0;
  const summary =
    migrationIdCollisions.length > 0
      ? `${numberedAdded.length} upstream migrations added; ${migrationIdCollisions.length} direct migration ID collisions with Canicode (${migrationIdCollisions.map((c) => c.id).join(", ")}); ${retentionOverlayTouchedFiles.length} retention/SQLite overlay files touched.`
      : hasAnyChange
        ? `${numberedAdded.length} upstream migrations added, ${modifiedMigrations.length} migration files modified, ${deletedMigrations.length} deleted, ${retentionOverlayTouchedFiles.length} retention/SQLite overlay files touched (no ID collisions).`
        : "No SQLite migrations or retention overlay files changed.";
  return {
    status,
    addedMigrations,
    modifiedMigrations,
    deletedMigrations,
    migrationIdCollisions,
    retentionOverlayTouchedFiles,
    allPersistenceFiles: allPersistenceFiles.sort(),
    summary,
  };
}

function buildCategory(paths: readonly string[]): FlaggedCategorySummary {
  const unique = [...new Set(paths)].sort();
  return {
    count: unique.length,
    samplePaths: unique.slice(0, SAMPLE_LIMIT),
  };
}

export function evaluateAuthDpopSecretsEgress(
  activeFiles: readonly ChangedFile[],
): AuthDpopSecretsEgressGuardrail {
  const authAndDpop: string[] = [];
  const secrets: string[] = [];
  const telemetryAndTracing: string[] = [];
  const hostedRelayAndCloud: string[] = [];
  const agentFeedback: string[] = [];
  const voiceAndSpeech: string[] = [];
  const allFlagged = new Set<string>();

  for (const file of activeFiles) {
    const p = file.path;
    if (matchesAny(p, AUTH_DPOP_PATTERNS)) {
      authAndDpop.push(p);
      allFlagged.add(p);
    }
    if (matchesAny(p, SECRETS_PATTERNS)) {
      secrets.push(p);
      allFlagged.add(p);
    }
    if (matchesAny(p, TELEMETRY_PATTERNS)) {
      telemetryAndTracing.push(p);
      allFlagged.add(p);
    }
    if (matchesAny(p, HOSTED_RELAY_PATTERNS)) {
      hostedRelayAndCloud.push(p);
      allFlagged.add(p);
    }
    if (matchesAny(p, AGENT_FEEDBACK_PATTERNS)) {
      agentFeedback.push(p);
      allFlagged.add(p);
    }
    if (matchesAny(p, VOICE_SPEECH_PATTERNS)) {
      voiceAndSpeech.push(p);
      allFlagged.add(p);
    }
  }

  const totalFlaggedFiles = allFlagged.size;
  const status: GuardrailStatus = totalFlaggedFiles > 0 ? "warn" : "pass";
  const summary =
    totalFlaggedFiles > 0
      ? `${totalFlaggedFiles} active files touch zero-egress/auth surfaces (auth/DPoP: ${authAndDpop.length}, secrets: ${secrets.length}, telemetry: ${telemetryAndTracing.length}, relay/cloud: ${hostedRelayAndCloud.length}, feedback: ${agentFeedback.length}, voice/speech: ${voiceAndSpeech.length}).`
      : "No active files touch auth, DPoP, secrets, telemetry, hosted relay, feedback, or voice-call surfaces.";

  return {
    status,
    totalFlaggedFiles,
    categories: {
      authAndDpop: buildCategory(authAndDpop),
      secrets: buildCategory(secrets),
      telemetryAndTracing: buildCategory(telemetryAndTracing),
      hostedRelayAndCloud: buildCategory(hostedRelayAndCloud),
      agentFeedback: buildCategory(agentFeedback),
      voiceAndSpeech: buildCategory(voiceAndSpeech),
    },
    summary,
  };
}

export function evaluatePackagingPins(activeFiles: readonly ChangedFile[]): PackagingPinsGuardrail {
  const tauriDesktop: string[] = [];
  const rustPiyingSidecar: string[] = [];
  const harborSimitNix: string[] = [];
  const webPush: string[] = [];
  const ompAcpOverlays: string[] = [];
  const allFlagged = new Set<string>();

  for (const file of activeFiles) {
    const p = file.path;
    if (matchesAny(p, TAURI_DESKTOP_PATTERNS)) {
      tauriDesktop.push(p);
      allFlagged.add(p);
    }
    if (matchesAny(p, RUST_PIYING_SIDECAR_PATTERNS)) {
      rustPiyingSidecar.push(p);
      allFlagged.add(p);
    }
    if (matchesAny(p, HARBOR_SIMIT_NIX_PATTERNS)) {
      harborSimitNix.push(p);
      allFlagged.add(p);
    }
    if (matchesAny(p, WEB_PUSH_PATTERNS)) {
      webPush.push(p);
      allFlagged.add(p);
    }
    if (matchesAny(p, OMP_ACP_OVERLAY_PATTERNS)) {
      ompAcpOverlays.push(p);
      allFlagged.add(p);
    }
  }

  const totalFlaggedFiles = allFlagged.size;
  const status: GuardrailStatus = totalFlaggedFiles > 0 ? "warn" : "pass";
  const summary =
    totalFlaggedFiles > 0
      ? `${totalFlaggedFiles} active files touch Canix packaging/sidecar/overlay surfaces (desktop/Tauri: ${tauriDesktop.length}, Rust/Piying/sidecar: ${rustPiyingSidecar.length}, Harbor/Simit/Nix/CLI: ${harborSimitNix.length}, Web Push: ${webPush.length}, OMP/ACP: ${ompAcpOverlays.length}).`
      : "No active files touch Tauri, Rust/Piying sidecar, Harbor/Simit/Nix, Web Push, or OMP/ACP overlays.";

  return {
    status,
    totalFlaggedFiles,
    categories: {
      tauriDesktop: buildCategory(tauriDesktop),
      rustPiyingSidecar: buildCategory(rustPiyingSidecar),
      harborSimitNix: buildCategory(harborSimitNix),
      webPush: buildCategory(webPush),
      ompAcpOverlays: buildCategory(ompAcpOverlays),
    },
    summary,
  };
}

export function evaluateCrossCompanyGates(
  activeFiles: readonly ChangedFile[],
  policy: {
    securityMandatoryPathGlobs: readonly string[];
    platformCoordinationPathGlobs: readonly string[];
    policySource: string;
  },
): CrossCompanyGatesPreview {
  const securityMatches: string[] = [];
  const securityMatchedGlobs = new Set<string>();
  const platformMatches: string[] = [];
  const platformMatchedGlobs = new Set<string>();

  for (const file of activeFiles) {
    const secGlobs = matchingGlobs(file.path, policy.securityMandatoryPathGlobs);
    if (secGlobs.length > 0) {
      securityMatches.push(file.path);
      for (const glob of secGlobs) securityMatchedGlobs.add(glob);
    }
    const platGlobs = matchingGlobs(file.path, policy.platformCoordinationPathGlobs);
    if (platGlobs.length > 0) {
      platformMatches.push(file.path);
      for (const glob of platGlobs) platformMatchedGlobs.add(glob);
    }
  }

  const securityReviewRequired = securityMatches.length > 0;
  const platformReviewRequired = platformMatches.length > 0;

  return {
    securityReviewRequired,
    platformReviewRequired,
    securityTicketTeam: securityReviewRequired ? "SEC" : null,
    platformTicketTeam: platformReviewRequired ? "CAN" : null,
    securityMatchedCount: securityMatches.length,
    securityMatchedGlobs: [...securityMatchedGlobs].sort(),
    securitySamplePaths: securityMatches.sort().slice(0, SAMPLE_LIMIT),
    platformMatchedCount: platformMatches.length,
    platformMatchedGlobs: [...platformMatchedGlobs].sort(),
    platformSamplePaths: platformMatches.sort().slice(0, SAMPLE_LIMIT),
    policySource: policy.policySource,
  };
}

function loadWatchPolicy(
  repoDir: string,
  canicodeCommit: string,
  policyPath?: string,
): {
  baselineTag: string;
  effectVersion: string;
  securityMandatoryPathGlobs: string[];
  platformCoordinationPathGlobs: string[];
  policySource: string;
} {
  let raw: string | null = null;
  let policySource = "built-in defaults";

  if (policyPath) {
    raw = NodeFS.readFileSync(policyPath, "utf8");
    policySource = policyPath;
  } else {
    const fromGit = readGitFile(repoDir, canicodeCommit, "docs/internals/upstream-watch.json");
    if (fromGit !== null) {
      raw = fromGit;
      policySource = `${canicodeCommit.slice(0, 12)}:docs/internals/upstream-watch.json`;
    } else {
      const localCandidate = NodePath.join(repoDir, "docs/internals/upstream-watch.json");
      if (NodeFS.existsSync(localCandidate)) {
        raw = NodeFS.readFileSync(localCandidate, "utf8");
        policySource = localCandidate;
      }
    }
  }

  if (raw === null) {
    return {
      baselineTag: DEFAULT_BASELINE_TAG,
      effectVersion: DEFAULT_EFFECT_VERSION,
      securityMandatoryPathGlobs: [...DEFAULT_SECURITY_GLOBS],
      platformCoordinationPathGlobs: [...DEFAULT_PLATFORM_GLOBS],
      policySource,
    };
  }

  const parsed = JSON.parse(raw) as WatchPolicyShape;
  return {
    baselineTag: parsed.canicodeBaseline?.upstreamTag ?? DEFAULT_BASELINE_TAG,
    effectVersion: parsed.canicodeBaseline?.effectVersion ?? DEFAULT_EFFECT_VERSION,
    securityMandatoryPathGlobs: parsed.classificationRules?.securityMandatoryPathGlobs ?? [
      ...DEFAULT_SECURITY_GLOBS,
    ],
    platformCoordinationPathGlobs: parsed.classificationRules?.platformCoordinationPathGlobs ?? [
      ...DEFAULT_PLATFORM_GLOBS,
    ],
    policySource,
  };
}

interface ForkOverlayInfo {
  available: boolean;
  ref: string | null;
  commit: string | null;
  coversTargetTag: boolean;
  extraRefs: string[];
  overlayFiles: Set<string>;
  recentCommits: string[];
}

function collectForkOverlay(params: {
  repoDir: string;
  primaryRef: string;
  repoSlug: string;
  shortName: string;
  baseCommit: string;
  targetCommit: string;
  upstreamMainCommit: string | null;
}): ForkOverlayInfo {
  const resolved = tryResolveForkRef(
    params.repoDir,
    params.primaryRef,
    params.repoSlug,
    params.shortName,
  );
  const refsOut = runGit(
    params.repoDir,
    [
      "for-each-ref",
      "--format=%(refname)",
      `refs/canicode-watch/${params.shortName}`,
      `refs/watch/${params.repoSlug}`,
      `refs/remotes/${params.shortName}`,
    ],
    [0, 1],
  ).stdout;
  const extraRefs = refsOut
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line !== resolved?.ref)
    .sort();

  if (!resolved) {
    return {
      available: false,
      ref: null,
      commit: null,
      coversTargetTag: false,
      extraRefs,
      overlayFiles: new Set(),
      recentCommits: [],
    };
  }

  const coversTargetTag = isAncestor(params.repoDir, params.targetCommit, resolved.sha);
  let upstreamAnchor = mergeBase(params.repoDir, params.targetCommit, resolved.sha);
  if (params.upstreamMainCommit) {
    const upstreamMainMb = mergeBase(params.repoDir, params.upstreamMainCommit, resolved.sha);
    if (
      upstreamMainMb &&
      (!upstreamAnchor || isAncestor(params.repoDir, upstreamAnchor, upstreamMainMb))
    ) {
      upstreamAnchor = upstreamMainMb;
    }
  }
  const anchor = upstreamAnchor ?? params.baseCommit;
  const overlayFiles = diffNamesNoRenames(params.repoDir, anchor, resolved.sha);

  const recentLog = runGit(
    params.repoDir,
    ["log", "--no-merges", "--oneline", "-n", "5", `${anchor}..${resolved.sha}`],
    [0, 1],
  ).stdout;
  const recentCommits = recentLog
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  return {
    available: true,
    ref: resolved.ref,
    commit: resolved.sha,
    coversTargetTag,
    extraRefs: extraRefs.slice(0, 10),
    overlayFiles,
    recentCommits,
  };
}

function rankHotspotRisk(
  file: ChangedFile,
  canicodeStatus: FileChangeStatus,
  canicodeCommitCount: number,
  securityGlobs: readonly string[],
  platformGlobs: readonly string[],
): { risk: "critical" | "high" | "medium"; score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = canicodeCommitCount;

  if ((file.status === "D") !== (canicodeStatus === "D")) {
    reasons.push("modify-delete-conflict");
    score += 50;
  } else {
    reasons.push("modified-in-both");
    score += 10;
  }

  if (matchesAny(file.path, securityGlobs)) {
    reasons.push("security-mandatory");
    score += 30;
  }
  if (matchesAny(file.path, platformGlobs)) {
    reasons.push("platform-coordination");
    score += 25;
  }
  if (file.path.startsWith("packages/contracts/")) {
    reasons.push("mobile-contract-surface");
    score += 30;
  }
  if (
    matchesAny(file.path, SQLITE_RETENTION_PATTERNS) ||
    file.path.startsWith("apps/server/src/persistence/Migrations/")
  ) {
    reasons.push("sqlite-retention-overlay");
    score += 30;
  }
  if (matchesAny(file.path, OMP_ACP_OVERLAY_PATTERNS)) {
    reasons.push("omp-acp-overlay");
    score += 20;
  }
  if (matchesAny(file.path, HOSTED_RELAY_PATTERNS) || matchesAny(file.path, AUTH_DPOP_PATTERNS)) {
    reasons.push("zero-egress-or-auth-overlay");
    score += 20;
  }

  const risk: "critical" | "high" | "medium" =
    score >= 45 ? "critical" : score >= 20 ? "high" : "medium";
  return { risk, score, reasons };
}

export function runWavePreflight(options: WavePreflightOptions): WavePreflightReport {
  const repoDir = NodePath.resolve(options.repoDir ?? process.cwd());
  const canicodeRefName = options.canicodeRef ?? DEFAULT_CANICODE_REF;
  const s2codeRefName = options.s2codeRef ?? DEFAULT_S2CODE_REF;
  const m3codeRefName = options.m3codeRef ?? DEFAULT_M3CODE_REF;

  const baseResolved = resolveTagOrRef(repoDir, options.baseTag);
  const targetResolved = resolveTagOrRef(repoDir, options.targetTag);
  const canicodeResolved = resolveTagOrRef(repoDir, canicodeRefName);

  const policy = loadWatchPolicy(repoDir, canicodeResolved.sha, options.policyPath);

  const commitCount = countCommitsBetween(repoDir, baseResolved.sha, targetResolved.sha);
  const changedFiles = diffFilesNoRenames(repoDir, baseResolved.sha, targetResolved.sha);
  const { excludedByRule, activeFiles, packetFiles } = partitionChangedFiles(changedFiles);

  const canicodeAnchor =
    mergeBase(repoDir, baseResolved.sha, canicodeResolved.sha) ?? baseResolved.sha;
  const canicodeDivergenceCommits = countCommitsBetween(
    repoDir,
    canicodeAnchor,
    canicodeResolved.sha,
  );
  const canicodeDiffFiles = diffFilesNoRenames(repoDir, canicodeAnchor, canicodeResolved.sha);
  const canicodeStatusByPath = new Map<string, FileChangeStatus>(
    canicodeDiffFiles.map((file) => [file.path, file.status]),
  );
  const canicodeModifiedSet = new Set<string>(canicodeStatusByPath.keys());
  const canicodeTouchCounts = collectFileTouchCounts(repoDir, canicodeAnchor, canicodeResolved.sha);

  const upstreamMainResolved = tryResolveCommit(repoDir, [
    "refs/canicode-watch/upstream/main",
    "refs/watch/pingdotgg/t3code/heads/main",
    "refs/remotes/upstream/main",
  ]);
  const s2codeOverlay = collectForkOverlay({
    repoDir,
    primaryRef: s2codeRefName,
    repoSlug: "shuv1337/s2code",
    shortName: "s2code",
    baseCommit: baseResolved.sha,
    targetCommit: targetResolved.sha,
    upstreamMainCommit: upstreamMainResolved?.sha ?? null,
  });
  const m3codeOverlay = collectForkOverlay({
    repoDir,
    primaryRef: m3codeRefName,
    repoSlug: "MiaAI-Lab/m3code",
    shortName: "m3code",
    baseCommit: baseResolved.sha,
    targetCommit: targetResolved.sha,
    upstreamMainCommit: upstreamMainResolved?.sha ?? null,
  });

  const snapshotJson =
    readGitFile(repoDir, canicodeResolved.sha, SNAPSHOT_PATH) ??
    (NodeFS.existsSync(NodePath.join(repoDir, SNAPSHOT_PATH))
      ? NodeFS.readFileSync(NodePath.join(repoDir, SNAPSHOT_PATH), "utf8")
      : null);
  const mobileContract = evaluateMobileContract({
    baselineTag: policy.baselineTag,
    changedFiles: activeFiles,
    snapshotJson,
    readBaseFile: (filePath) => readGitFile(repoDir, baseResolved.sha, filePath),
    readTargetFile: (filePath) => readGitFile(repoDir, targetResolved.sha, filePath),
  });

  const changedPkgJsonPaths = new Set<string>(["package.json"]);
  for (const file of activeFiles) {
    if (file.path === "package.json" || file.path.endsWith("/package.json")) {
      changedPkgJsonPaths.add(file.path);
    }
  }
  const packageJsonDiffs = [...changedPkgJsonPaths].sort().map((filePath) => ({
    path: filePath,
    baseJson: readGitFile(repoDir, baseResolved.sha, filePath),
    targetJson: readGitFile(repoDir, targetResolved.sha, filePath),
    canicodeJson: readGitFile(repoDir, canicodeResolved.sha, filePath),
  }));
  const effectCatalog = evaluateEffectCatalogDiff({
    pinnedEffectVersion: policy.effectVersion,
    baseWorkspaceYaml: readGitFile(repoDir, baseResolved.sha, "pnpm-workspace.yaml"),
    targetWorkspaceYaml: readGitFile(repoDir, targetResolved.sha, "pnpm-workspace.yaml"),
    canicodeWorkspaceYaml: readGitFile(repoDir, canicodeResolved.sha, "pnpm-workspace.yaml"),
    baseLockYaml: readGitFile(repoDir, baseResolved.sha, "pnpm-lock.yaml"),
    targetLockYaml: readGitFile(repoDir, targetResolved.sha, "pnpm-lock.yaml"),
    canicodeLockYaml: readGitFile(repoDir, canicodeResolved.sha, "pnpm-lock.yaml"),
    packageJsonDiffs,
  });

  const canicodeMigrationFiles = listTreeFiles(
    repoDir,
    canicodeResolved.sha,
    "apps/server/src/persistence/Migrations",
  );
  const sqliteMigrations = evaluateSqliteMigrations({
    activeFiles,
    canicodeMigrationFiles,
    canicodeModifiedFiles: canicodeModifiedSet,
    targetMigrationFingerprint: (filePath) => readGitBlobSha(repoDir, targetResolved.sha, filePath),
    canicodeMigrationFingerprint: (filePath) =>
      readGitBlobSha(repoDir, canicodeResolved.sha, filePath),
  });

  const authDpopSecretsEgress = evaluateAuthDpopSecretsEgress(activeFiles);
  const packagingPins = evaluatePackagingPins(activeFiles);
  const crossCompanyGates = evaluateCrossCompanyGates(activeFiles, {
    securityMandatoryPathGlobs: policy.securityMandatoryPathGlobs,
    platformCoordinationPathGlobs: policy.platformCoordinationPathGlobs,
    policySource: policy.policySource,
  });

  const exclusionRulesSummary: AutoExclusionRuleSummary[] = AUTO_EXCLUSION_RULES.map((rule) => {
    const matched = excludedByRule.get(rule.id) ?? [];
    const summary: AutoExclusionRuleSummary = {
      id: rule.id,
      reason: rule.reason,
      patterns: rule.patterns,
      fileCount: matched.length,
      samplePaths: matched.slice(0, SAMPLE_LIMIT).map((file) => file.path),
    };
    if (rule.tag !== undefined) summary.tag = rule.tag;
    return summary;
  });
  const totalExcludedFiles = exclusionRulesSummary.reduce((sum, rule) => sum + rule.fileCount, 0);

  let totalHotspots = 0;
  const subsystemPackets: SubsystemPacket[] = SUBSYSTEM_PACKET_META.map((meta) => {
    const files = packetFiles.get(meta.id) ?? [];
    const addedCount = files.filter((file) => file.status === "A").length;
    const modifiedCount = files.filter((file) => file.status === "M").length;
    const deletedCount = files.filter((file) => file.status === "D").length;

    const scoredHotspots: Array<{ hotspot: HotspotFile; score: number }> = [];
    for (const file of files) {
      const canicodeStatus = canicodeStatusByPath.get(file.path);
      if (!canicodeStatus || (file.status === "D" && canicodeStatus === "D")) continue;
      const touchCount = canicodeTouchCounts.get(file.path) ?? 1;
      const ranked = rankHotspotRisk(
        file,
        canicodeStatus,
        touchCount,
        policy.securityMandatoryPathGlobs,
        policy.platformCoordinationPathGlobs,
      );
      scoredHotspots.push({
        score: ranked.score,
        hotspot: {
          path: file.path,
          upstreamStatus: file.status,
          canicodeStatus,
          canicodeCommitCount: touchCount,
          risk: ranked.risk,
          reasons: ranked.reasons,
          s2codeResolved: s2codeOverlay.overlayFiles.has(file.path),
          m3codeResolved: m3codeOverlay.overlayFiles.has(file.path),
        },
      });
    }
    scoredHotspots.sort(
      (a, b) => b.score - a.score || a.hotspot.path.localeCompare(b.hotspot.path),
    );
    const allHotspots = scoredHotspots.map((entry) => entry.hotspot);
    const hotspotPathSet = new Set(allHotspots.map((item) => item.path));
    totalHotspots += allHotspots.length;

    const buildForkHint = (overlay: ForkOverlayInfo): ForkPacketHint => {
      if (!overlay.available) {
        return {
          available: false,
          ref: null,
          commit: null,
          coversTargetTag: false,
          extraRefs: overlay.extraRefs,
          overlappingFileCount: 0,
          overlappingHotspotCount: 0,
          samplePaths: [],
          recentCommits: [],
        };
      }
      const overlapping = files
        .map((file) => file.path)
        .filter((filePath) => overlay.overlayFiles.has(filePath));
      const overlapSet = new Set(overlapping);
      const rankedHotspotOverlaps = allHotspots
        .map((item) => item.path)
        .filter((filePath) => overlapSet.has(filePath));
      const prioritized = [
        ...rankedHotspotOverlaps,
        ...overlapping.filter((filePath) => !hotspotPathSet.has(filePath)),
      ];
      return {
        available: true,
        ref: overlay.ref,
        commit: overlay.commit,
        coversTargetTag: overlay.coversTargetTag,
        extraRefs: overlay.extraRefs,
        overlappingFileCount: overlapping.length,
        overlappingHotspotCount: rankedHotspotOverlaps.length,
        samplePaths: prioritized.slice(0, SAMPLE_LIMIT),
        recentCommits: overlay.recentCommits,
      };
    };

    const guardrailFlags: string[] = [];
    if (files.some((file) => matchesAny(file.path, policy.securityMandatoryPathGlobs))) {
      guardrailFlags.push("SEC:security-mandatory");
    }
    if (files.some((file) => matchesAny(file.path, policy.platformCoordinationPathGlobs))) {
      guardrailFlags.push("CAN:platform-coordination");
    }
    if (meta.id === "server/orchestration" && sqliteMigrations.status !== "pass") {
      guardrailFlags.push(`sqlite-migrations:${sqliteMigrations.status}`);
    }
    if (meta.id === "shared/tests" && mobileContract.status !== "pass") {
      guardrailFlags.push(`mobile-contract:${mobileContract.status}`);
    }
    if (meta.id === "shared/tests" && effectCatalog.status !== "pass") {
      guardrailFlags.push(`effect-catalog:${effectCatalog.status}`);
    }
    if (
      files.some(
        (file) =>
          matchesAny(file.path, AUTH_DPOP_PATTERNS) ||
          matchesAny(file.path, HOSTED_RELAY_PATTERNS) ||
          matchesAny(file.path, AGENT_FEEDBACK_PATTERNS),
      )
    ) {
      guardrailFlags.push("zero-egress-auth-audit");
    }
    if (files.some((file) => matchesAny(file.path, OMP_ACP_OVERLAY_PATTERNS))) {
      guardrailFlags.push("omp-acp-overlay");
    }

    return {
      id: meta.id,
      title: meta.title,
      description: meta.description,
      fileCount: files.length,
      addedCount,
      modifiedCount,
      deletedCount,
      hotspotCount: allHotspots.length,
      hotspots: allHotspots.slice(0, HOTSPOT_DISPLAY_LIMIT),
      samplePaths: files.slice(0, SAMPLE_LIMIT).map((file) => file.path),
      activePaths: files.map((file) => file.path),
      guardrailFlags,
      forkHints: {
        s2code: buildForkHint(s2codeOverlay),
        m3code: buildForkHint(m3codeOverlay),
      },
    };
  });

  const packetSum = subsystemPackets.reduce((sum, packet) => sum + packet.fileCount, 0);
  if (totalExcludedFiles + activeFiles.length !== changedFiles.length) {
    throw new PreflightError(
      `Partition invariant violated: excluded (${totalExcludedFiles}) + active (${activeFiles.length}) !== changed (${changedFiles.length})`,
    );
  }
  if (packetSum !== activeFiles.length) {
    throw new PreflightError(
      `Packet sum invariant violated: sum(packets) (${packetSum}) !== active (${activeFiles.length})`,
    );
  }

  return {
    schemaVersion: 1,
    baseTag: options.baseTag,
    baseCommit: baseResolved.sha,
    targetTag: options.targetTag,
    targetCommit: targetResolved.sha,
    canicodeRef: canicodeResolved.ref,
    canicodeHead: canicodeResolved.sha,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    totals: {
      commitCount,
      changedFiles: changedFiles.length,
      excludedFiles: totalExcludedFiles,
      activeFiles: activeFiles.length,
      addedFiles: changedFiles.filter((file) => file.status === "A").length,
      modifiedFiles: changedFiles.filter((file) => file.status === "M").length,
      deletedFiles: changedFiles.filter((file) => file.status === "D").length,
      canicodeDivergenceCommits,
      canicodeHotspotFiles: totalHotspots,
    },
    autoExcluded: {
      totalExcludedFiles,
      rules: exclusionRulesSummary,
    },
    guardrails: {
      mobileContract,
      effectCatalog,
      sqliteMigrations,
      authDpopSecretsEgress,
      packagingPins,
      securityReviewRequired: crossCompanyGates.securityReviewRequired,
      platformReviewRequired: crossCompanyGates.platformReviewRequired,
      crossCompanyGates,
    },
    subsystemPackets,
  };
}

function statusBadge(status: GuardrailStatus): string {
  if (status === "fail") return "FAIL";
  if (status === "warn") return "WARN";
  return "PASS";
}

export function renderWavePreflightMarkdown(report: WavePreflightReport): string {
  const lines: string[] = [];
  const { totals, guardrails } = report;

  lines.push(`# Milestone Wave Preflight: \`${report.baseTag}\` -> \`${report.targetTag}\``);
  lines.push("");
  lines.push(`- **Base:** \`${report.baseTag}\` (\`${report.baseCommit.slice(0, 12)}\`)`);
  lines.push(`- **Target:** \`${report.targetTag}\` (\`${report.targetCommit.slice(0, 12)}\`)`);
  lines.push(
    `- **Canicode Head:** \`${report.canicodeRef}\` (\`${report.canicodeHead.slice(0, 12)}\`)`,
  );
  lines.push(`- **Generated At:** \`${report.generatedAt}\``);
  lines.push(`- **Target Branch:** \`sync/t3code-${report.targetTag}\``);
  lines.push("");

  lines.push("## 1. Wave Scope & Partition Invariant");
  lines.push("");
  lines.push("| Metric | Count |");
  lines.push("| --- | ---: |");
  lines.push(
    `| Upstream commits (\`${report.baseTag}..${report.targetTag}\`) | ${totals.commitCount} |`,
  );
  lines.push(`| Total changed files | ${totals.changedFiles} |`);
  lines.push(`| Auto-excluded files (bulk-skipped) | ${totals.excludedFiles} |`);
  lines.push(`| Active files partitioned into 6 packets | ${totals.activeFiles} |`);
  lines.push(
    `| Canicode unique commits (\`${report.baseTag}..${report.canicodeRef}\`) | ${totals.canicodeDivergenceCommits} |`,
  );
  lines.push(`| Canicode divergence hotspots (active overlap) | ${totals.canicodeHotspotFiles} |`);
  lines.push("");
  lines.push(
    `Invariant verified: \`excludedFiles (${totals.excludedFiles}) + activeFiles (${totals.activeFiles}) === changedFiles (${totals.changedFiles})\`, \`sum(packets) === ${totals.activeFiles}\`.`,
  );
  lines.push("");

  lines.push("## 2. Cross-Company Merge-Gate Preview");
  lines.push("");
  lines.push(
    `- **Security Review (\`SEC\`):** ${guardrails.securityReviewRequired ? `REQUIRED (${guardrails.crossCompanyGates.securityMatchedCount} active files)` : "Not triggered"}`,
  );
  lines.push(
    `- **Platform Coordination (\`CAN\`):** ${guardrails.platformReviewRequired ? `REQUIRED (${guardrails.crossCompanyGates.platformMatchedCount} active files)` : "Not triggered"}`,
  );
  lines.push(`- **Policy Source:** \`${guardrails.crossCompanyGates.policySource}\``);
  lines.push("");

  lines.push("## 3. Guardrail Preflight Checks");
  lines.push("");
  lines.push("| Guardrail | Status | Summary |");
  lines.push("| --- | --- | --- |");
  lines.push(
    `| Mobile Contract (\`${guardrails.mobileContract.baselineTag}\`) | **${statusBadge(guardrails.mobileContract.status)}** | ${guardrails.mobileContract.summary} |`,
  );
  lines.push(
    `| Effect Catalog (\`${guardrails.effectCatalog.pinnedEffectVersion}\`) | **${statusBadge(guardrails.effectCatalog.status)}** | ${guardrails.effectCatalog.summary} |`,
  );
  lines.push(
    `| SQLite Migrations & Retention | **${statusBadge(guardrails.sqliteMigrations.status)}** | ${guardrails.sqliteMigrations.summary} |`,
  );
  lines.push(
    `| Zero-Egress / Auth / DPoP / Relay | **${statusBadge(guardrails.authDpopSecretsEgress.status)}** | ${guardrails.authDpopSecretsEgress.summary} |`,
  );
  lines.push(
    `| Canix Packaging & Sidecar Pins | **${statusBadge(guardrails.packagingPins.status)}** | ${guardrails.packagingPins.summary} |`,
  );
  lines.push("");

  if (guardrails.sqliteMigrations.migrationIdCollisions.length > 0) {
    lines.push("### SQLite Migration ID Collisions (Action Required)");
    lines.push("");
    lines.push("| ID | Upstream Migration | Canicode Existing Migration |");
    lines.push("| ---: | --- | --- |");
    for (const collision of guardrails.sqliteMigrations.migrationIdCollisions) {
      lines.push(
        `| ${collision.id} | \`${collision.upstreamPath}\` | \`${collision.canicodePath}\` |`,
      );
    }
    lines.push("");
  }

  if (guardrails.mobileContract.breakingSignals.length > 0) {
    lines.push("### Mobile Contract Breaking Signals");
    lines.push("");
    for (const signal of guardrails.mobileContract.breakingSignals.slice(0, 20)) {
      lines.push(`- \`${signal.kind}\` in \`${signal.path}\`: ${signal.detail}`);
    }
    if (guardrails.mobileContract.breakingSignals.length > 20) {
      lines.push(
        `- ...and ${guardrails.mobileContract.breakingSignals.length - 20} more breaking signals in JSON report.`,
      );
    }
    lines.push("");
  }

  if (guardrails.effectCatalog.catalogChanges.length > 0) {
    lines.push("### Effect Ecosystem Pin Changes");
    lines.push("");
    lines.push("| Package | Section | Base | Target | Canicode | Breaks 4.2.0 Pin |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const change of guardrails.effectCatalog.catalogChanges.slice(0, 25)) {
      lines.push(
        `| \`${change.name}\` | \`${change.section}\` (\`${change.file}\`) | \`${change.baseVersion ?? "-"}\` | \`${change.targetVersion ?? "-"}\` | \`${change.canicodeVersion ?? "-"}\` | ${change.breaksPin ? "**YES**" : "no"} |`,
      );
    }
    lines.push("");
  }

  lines.push("## 4. Auto-Excluded Bucket (Bulk-Skipped Before Partitioning)");
  lines.push("");
  lines.push("| Rule | Files | Tag / Policy | Representative Paths |");
  lines.push("| --- | ---: | --- | --- |");
  for (const rule of report.autoExcluded.rules) {
    const tagText = rule.tag ? `\`${rule.tag}\`` : rule.reason;
    const samples =
      rule.samplePaths
        .slice(0, 3)
        .map((p) => `\`${p}\``)
        .join(", ") || "-";
    lines.push(`| \`${rule.id}\` | ${rule.fileCount} | ${tagText} | ${samples} |`);
  }
  lines.push("");

  lines.push("## 5. Subsystem Work Packets (`software-junior` Dispatch)");
  lines.push("");
  lines.push(
    "| Packet | Active Files | + / ~ / - | Hotspots | `s2code` Hints | `m3code` Hints | Flags |",
  );
  lines.push("| --- | ---: | --- | ---: | ---: | ---: | --- |");
  for (const packet of report.subsystemPackets) {
    const flags = packet.guardrailFlags.join(", ") || "-";
    const s2 = packet.forkHints.s2code.available
      ? `${packet.forkHints.s2code.overlappingFileCount}${packet.forkHints.s2code.coversTargetTag ? " (covers tag)" : ""}`
      : "n/a";
    const m3 = packet.forkHints.m3code.available
      ? `${packet.forkHints.m3code.overlappingFileCount}${packet.forkHints.m3code.coversTargetTag ? " (covers tag)" : ""}`
      : "n/a";
    lines.push(
      `| \`${packet.id}\` | ${packet.fileCount} | +${packet.addedCount} / ~${packet.modifiedCount} / -${packet.deletedCount} | ${packet.hotspotCount} | ${s2} | ${m3} | ${flags} |`,
    );
  }
  lines.push("");

  for (const packet of report.subsystemPackets) {
    lines.push(
      `### Packet: \`${packet.id}\` (${packet.fileCount} files, ${packet.hotspotCount} hotspots)`,
    );
    lines.push("");
    lines.push(packet.description);
    lines.push("");
    if (packet.hotspots.length > 0) {
      lines.push("**Top Canicode Divergence Hotspots:**");
      for (const hotspot of packet.hotspots.slice(0, 10)) {
        const refs: string[] = [];
        if (hotspot.s2codeResolved) refs.push("s2code-hint");
        if (hotspot.m3codeResolved) refs.push("m3code-hint");
        const hintSuffix = refs.length > 0 ? ` [${refs.join(", ")}]` : "";
        lines.push(
          `- **[${hotspot.risk.toUpperCase()}]** \`${hotspot.path}\` (upstream \`${hotspot.upstreamStatus}\`, canicode \`${hotspot.canicodeStatus}\`, ${hotspot.canicodeCommitCount} commits; ${hotspot.reasons.join(", ")})${hintSuffix}`,
        );
      }
      lines.push("");
    }
    if (packet.forkHints.s2code.available && packet.forkHints.s2code.overlappingFileCount > 0) {
      lines.push(
        `**Stage 4 Last Advantage (\`s2code\` \`${packet.forkHints.s2code.ref}\` @ \`${packet.forkHints.s2code.commit?.slice(0, 12)}\`):** ${packet.forkHints.s2code.overlappingFileCount} overlapping files (${packet.forkHints.s2code.overlappingHotspotCount} hotspots). Sample: ${packet.forkHints.s2code.samplePaths
          .slice(0, 5)
          .map((p) => `\`${p}\``)
          .join(", ")}.`,
      );
      lines.push("");
    }
    if (packet.forkHints.m3code.available && packet.forkHints.m3code.overlappingFileCount > 0) {
      lines.push(
        `**Stage 4 Last Advantage (\`m3code\` \`${packet.forkHints.m3code.ref}\` @ \`${packet.forkHints.m3code.commit?.slice(0, 12)}\`):** ${packet.forkHints.m3code.overlappingFileCount} overlapping files (${packet.forkHints.m3code.overlappingHotspotCount} hotspots). Sample: ${packet.forkHints.m3code.samplePaths
          .slice(0, 5)
          .map((p) => `\`${p}\``)
          .join(", ")}.`,
      );
      lines.push("");
    }
  }

  lines.push("## 6. Execution Reminders for `software-lead`");
  lines.push("");
  lines.push(
    `1. Confirm Stages 1-3 (\`m3code -> k-code -> s2code\`) are settled before opening \`sync/t3code-${report.targetTag}\`.`,
  );
  lines.push(
    `2. Dispatch non-empty subsystem packets (3-6 \`software-junior\` tasks) targeting \`sync/t3code-${report.targetTag}\`.`,
  );
  lines.push(
    "3. Advance `docs/internals/upstream-watch.json` and `docs/internals/MERGE_INVENTORY.md` only in the final wave PR.",
  );
  lines.push("");

  return `${lines.join("\n")}\n`;
}

function writeTextFile(filePath: string, content: string): void {
  const resolved = NodePath.resolve(filePath);
  NodeFS.mkdirSync(NodePath.dirname(resolved), { recursive: true });
  NodeFS.writeFileSync(resolved, content, "utf8");
}

function printUsage(): void {
  console.log(`Usage:
  pnpm tsx scripts/upstream/wave-preflight.ts \\
    --base-tag <tag|ref> \\
    --target-tag <tag|ref> \\
    [--repo-dir <gitDir>] \\
    [--canicode-ref origin/main] \\
    [--s2code-ref refs/canicode-watch/s2code/main] \\
    [--m3code-ref refs/canicode-watch/m3code/main] \\
    [--policy-path <path>] \\
    [--generated-at <iso8601>] \\
    [--json-out <path>] \\
    [--md-out <path>]`);
}

function isDirectExecution(): boolean {
  if (import.meta.main === true) return true;
  if (typeof process.argv[1] !== "string") return false;
  try {
    return (
      NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

export function runCli(argv: readonly string[]): void {
  const { values } = NodeUtil.parseArgs({
    args: [...argv],
    options: {
      "base-tag": { type: "string" },
      "target-tag": { type: "string" },
      "repo-dir": { type: "string" },
      "canicode-ref": { type: "string" },
      "s2code-ref": { type: "string" },
      "m3code-ref": { type: "string" },
      "policy-path": { type: "string" },
      "generated-at": { type: "string" },
      "json-out": { type: "string" },
      "md-out": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });

  if (values.help) {
    printUsage();
    return;
  }

  const baseTag = values["base-tag"];
  const targetTag = values["target-tag"];
  if (!baseTag || !targetTag) {
    throw new PreflightError("Both --base-tag and --target-tag are required.");
  }

  const options: WavePreflightOptions = { baseTag, targetTag };
  if (values["repo-dir"] !== undefined) options.repoDir = values["repo-dir"];
  if (values["canicode-ref"] !== undefined) options.canicodeRef = values["canicode-ref"];
  if (values["s2code-ref"] !== undefined) options.s2codeRef = values["s2code-ref"];
  if (values["m3code-ref"] !== undefined) options.m3codeRef = values["m3code-ref"];
  if (values["policy-path"] !== undefined) options.policyPath = values["policy-path"];
  if (values["generated-at"] !== undefined) options.generatedAt = values["generated-at"];

  const report = runWavePreflight(options);
  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  const mdText = renderWavePreflightMarkdown(report);

  if (values["json-out"]) {
    writeTextFile(values["json-out"], jsonText);
  }
  if (values["md-out"]) {
    writeTextFile(values["md-out"], mdText);
  }
  if (!values["json-out"] && !values["md-out"]) {
    process.stdout.write(jsonText);
  }
}

if (isDirectExecution()) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    console.error(`wave-preflight: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

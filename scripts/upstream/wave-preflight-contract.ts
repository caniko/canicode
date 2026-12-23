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

const VALID_EXCLUSION_RULE_IDS = new Set<string>([
  "vendored-repos",
  "apple-watch",
  "mobile-nitro",
  "hosted-relay",
  "marketing-site",
  "electron-packaging",
  "m3-local-inference-gateway",
  "ios-only",
]);

const VALID_PACKET_IDS = new Set<string>([
  "server/orchestration",
  "providers/acp/omp",
  "web/ui",
  "mobile/android",
  "desktop/tauri",
  "shared/tests",
]);

const VALID_GUARDRAIL_STATUSES = new Set<string>(["pass", "warn", "fail"]);
const VALID_FILE_STATUSES = new Set<string>(["A", "M", "D", "T", "U"]);
const VALID_RISKS = new Set<string>(["critical", "high", "medium"]);
const VALID_SIGNAL_KINDS = new Set<string>([
  "deleted_file",
  "removed_export",
  "removed_rpc_method",
  "snapshot_incompatible",
  "added_file",
  "added_export",
  "added_rpc_method",
]);
const VALID_EFFECT_SECTIONS = new Set<string>([
  "catalog",
  "overrides",
  "patchedDependencies",
  "packageJson",
  "lockfile",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isGuardrailStatus(value: unknown): value is GuardrailStatus {
  return typeof value === "string" && VALID_GUARDRAIL_STATUSES.has(value);
}

function isFlaggedCategory(value: unknown): value is FlaggedCategorySummary {
  return isRecord(value) && isNonNegativeInt(value.count) && isStringArray(value.samplePaths);
}

function isMobileSignal(value: unknown): value is MobileContractSignal {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    typeof value.kind === "string" &&
    VALID_SIGNAL_KINDS.has(value.kind) &&
    typeof value.detail === "string"
  );
}

function isEffectPinChange(value: unknown): value is EffectCatalogPinChange {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.section === "string" &&
    VALID_EFFECT_SECTIONS.has(value.section) &&
    typeof value.file === "string" &&
    isNullableString(value.baseVersion) &&
    isNullableString(value.targetVersion) &&
    isNullableString(value.canicodeVersion) &&
    typeof value.isCoreEffect === "boolean" &&
    typeof value.breaksPin === "boolean"
  );
}

function isMigrationEntry(value: unknown): value is MigrationEntry {
  return (
    isRecord(value) &&
    (value.id === null || isNonNegativeInt(value.id)) &&
    typeof value.path === "string"
  );
}

function isMigrationCollision(value: unknown): value is MigrationCollision {
  return (
    isRecord(value) &&
    isNonNegativeInt(value.id) &&
    typeof value.upstreamPath === "string" &&
    typeof value.canicodePath === "string"
  );
}

function isHotspotFile(value: unknown): value is HotspotFile {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    typeof value.upstreamStatus === "string" &&
    VALID_FILE_STATUSES.has(value.upstreamStatus) &&
    typeof value.canicodeStatus === "string" &&
    VALID_FILE_STATUSES.has(value.canicodeStatus) &&
    isNonNegativeInt(value.canicodeCommitCount) &&
    typeof value.risk === "string" &&
    VALID_RISKS.has(value.risk) &&
    isStringArray(value.reasons) &&
    typeof value.s2codeResolved === "boolean" &&
    typeof value.m3codeResolved === "boolean"
  );
}

function isForkPacketHint(value: unknown): value is ForkPacketHint {
  return (
    isRecord(value) &&
    typeof value.available === "boolean" &&
    isNullableString(value.ref) &&
    isNullableString(value.commit) &&
    typeof value.coversTargetTag === "boolean" &&
    isStringArray(value.extraRefs) &&
    isNonNegativeInt(value.overlappingFileCount) &&
    isNonNegativeInt(value.overlappingHotspotCount) &&
    isStringArray(value.samplePaths) &&
    isStringArray(value.recentCommits)
  );
}

export function isWavePreflightReport(value: unknown): value is WavePreflightReport {
  if (!isRecord(value) || value.schemaVersion !== 1) return false;
  if (
    typeof value.baseTag !== "string" ||
    typeof value.baseCommit !== "string" ||
    typeof value.targetTag !== "string" ||
    typeof value.targetCommit !== "string" ||
    typeof value.canicodeRef !== "string" ||
    typeof value.canicodeHead !== "string" ||
    typeof value.generatedAt !== "string"
  ) {
    return false;
  }

  const totals = value.totals;
  if (
    !isRecord(totals) ||
    !isNonNegativeInt(totals.commitCount) ||
    !isNonNegativeInt(totals.changedFiles) ||
    !isNonNegativeInt(totals.excludedFiles) ||
    !isNonNegativeInt(totals.activeFiles) ||
    !isNonNegativeInt(totals.addedFiles) ||
    !isNonNegativeInt(totals.modifiedFiles) ||
    !isNonNegativeInt(totals.deletedFiles) ||
    !isNonNegativeInt(totals.canicodeDivergenceCommits) ||
    !isNonNegativeInt(totals.canicodeHotspotFiles) ||
    totals.excludedFiles + totals.activeFiles !== totals.changedFiles
  ) {
    return false;
  }

  const autoExcluded = value.autoExcluded;
  if (
    !isRecord(autoExcluded) ||
    !isNonNegativeInt(autoExcluded.totalExcludedFiles) ||
    autoExcluded.totalExcludedFiles !== totals.excludedFiles ||
    !Array.isArray(autoExcluded.rules) ||
    !autoExcluded.rules.every(
      (rule) =>
        isRecord(rule) &&
        typeof rule.id === "string" &&
        VALID_EXCLUSION_RULE_IDS.has(rule.id) &&
        typeof rule.reason === "string" &&
        (rule.tag === undefined || typeof rule.tag === "string") &&
        isStringArray(rule.patterns) &&
        isNonNegativeInt(rule.fileCount) &&
        isStringArray(rule.samplePaths),
    )
  ) {
    return false;
  }

  const guardrails = value.guardrails;
  if (
    !isRecord(guardrails) ||
    typeof guardrails.securityReviewRequired !== "boolean" ||
    typeof guardrails.platformReviewRequired !== "boolean"
  ) {
    return false;
  }

  const mobile = guardrails.mobileContract;
  if (
    !isRecord(mobile) ||
    !isGuardrailStatus(mobile.status) ||
    typeof mobile.baselineTag !== "string" ||
    typeof mobile.snapshotChecked !== "boolean" ||
    (mobile.snapshotCompatible !== null && typeof mobile.snapshotCompatible !== "boolean") ||
    !isStringArray(mobile.snapshotFailures) ||
    !isStringArray(mobile.changedContractFiles) ||
    !isStringArray(mobile.deletedContractFiles) ||
    !Array.isArray(mobile.breakingSignals) ||
    !mobile.breakingSignals.every(isMobileSignal) ||
    !Array.isArray(mobile.additiveSignals) ||
    !mobile.additiveSignals.every(isMobileSignal) ||
    typeof mobile.summary !== "string"
  ) {
    return false;
  }

  const effect = guardrails.effectCatalog;
  if (
    !isRecord(effect) ||
    !isGuardrailStatus(effect.status) ||
    typeof effect.pinnedEffectVersion !== "string" ||
    !isNullableString(effect.baseEffectVersion) ||
    !isNullableString(effect.targetEffectVersion) ||
    !isNullableString(effect.canicodeEffectVersion) ||
    typeof effect.coreVersionDrift !== "boolean" ||
    !Array.isArray(effect.catalogChanges) ||
    !effect.catalogChanges.every(isEffectPinChange) ||
    !isStringArray(effect.changedPackageJsonFiles) ||
    typeof effect.summary !== "string"
  ) {
    return false;
  }

  const sqlite = guardrails.sqliteMigrations;
  if (
    !isRecord(sqlite) ||
    !isGuardrailStatus(sqlite.status) ||
    !Array.isArray(sqlite.addedMigrations) ||
    !sqlite.addedMigrations.every(isMigrationEntry) ||
    !Array.isArray(sqlite.modifiedMigrations) ||
    !sqlite.modifiedMigrations.every(isMigrationEntry) ||
    !Array.isArray(sqlite.deletedMigrations) ||
    !sqlite.deletedMigrations.every(isMigrationEntry) ||
    !Array.isArray(sqlite.migrationIdCollisions) ||
    !sqlite.migrationIdCollisions.every(isMigrationCollision) ||
    !isStringArray(sqlite.retentionOverlayTouchedFiles) ||
    !isStringArray(sqlite.allPersistenceFiles) ||
    typeof sqlite.summary !== "string"
  ) {
    return false;
  }

  const auth = guardrails.authDpopSecretsEgress;
  if (
    !isRecord(auth) ||
    !isGuardrailStatus(auth.status) ||
    !isNonNegativeInt(auth.totalFlaggedFiles) ||
    !isRecord(auth.categories) ||
    !isFlaggedCategory(auth.categories.authAndDpop) ||
    !isFlaggedCategory(auth.categories.secrets) ||
    !isFlaggedCategory(auth.categories.telemetryAndTracing) ||
    !isFlaggedCategory(auth.categories.hostedRelayAndCloud) ||
    !isFlaggedCategory(auth.categories.agentFeedback) ||
    !isFlaggedCategory(auth.categories.voiceAndSpeech) ||
    typeof auth.summary !== "string"
  ) {
    return false;
  }

  const packaging = guardrails.packagingPins;
  if (
    !isRecord(packaging) ||
    !isGuardrailStatus(packaging.status) ||
    !isNonNegativeInt(packaging.totalFlaggedFiles) ||
    !isRecord(packaging.categories) ||
    !isFlaggedCategory(packaging.categories.tauriDesktop) ||
    !isFlaggedCategory(packaging.categories.rustPiyingSidecar) ||
    !isFlaggedCategory(packaging.categories.harborSimitNix) ||
    !isFlaggedCategory(packaging.categories.webPush) ||
    !isFlaggedCategory(packaging.categories.ompAcpOverlays) ||
    typeof packaging.summary !== "string"
  ) {
    return false;
  }

  const gates = guardrails.crossCompanyGates;
  if (
    !isRecord(gates) ||
    typeof gates.securityReviewRequired !== "boolean" ||
    typeof gates.platformReviewRequired !== "boolean" ||
    (gates.securityTicketTeam !== null && gates.securityTicketTeam !== "SEC") ||
    (gates.platformTicketTeam !== null && gates.platformTicketTeam !== "CAN") ||
    !isNonNegativeInt(gates.securityMatchedCount) ||
    !isStringArray(gates.securityMatchedGlobs) ||
    !isStringArray(gates.securitySamplePaths) ||
    !isNonNegativeInt(gates.platformMatchedCount) ||
    !isStringArray(gates.platformMatchedGlobs) ||
    !isStringArray(gates.platformSamplePaths) ||
    typeof gates.policySource !== "string"
  ) {
    return false;
  }

  if (!Array.isArray(value.subsystemPackets)) return false;
  if (value.subsystemPackets.length !== VALID_PACKET_IDS.size) return false;
  const seenPacketIds = new Set<string>();
  const seenActivePaths = new Set<string>();
  let packetTotal = 0;
  let hotspotTotal = 0;
  for (const packet of value.subsystemPackets) {
    if (
      !isRecord(packet) ||
      typeof packet.id !== "string" ||
      !VALID_PACKET_IDS.has(packet.id) ||
      seenPacketIds.has(packet.id) ||
      typeof packet.title !== "string" ||
      typeof packet.description !== "string" ||
      !isNonNegativeInt(packet.fileCount) ||
      !isNonNegativeInt(packet.addedCount) ||
      !isNonNegativeInt(packet.modifiedCount) ||
      !isNonNegativeInt(packet.deletedCount) ||
      packet.addedCount + packet.modifiedCount + packet.deletedCount !== packet.fileCount ||
      !isNonNegativeInt(packet.hotspotCount) ||
      packet.hotspotCount > packet.fileCount ||
      !Array.isArray(packet.hotspots) ||
      packet.hotspots.length > packet.hotspotCount ||
      !packet.hotspots.every(isHotspotFile) ||
      !isStringArray(packet.samplePaths) ||
      !isStringArray(packet.activePaths) ||
      packet.activePaths.length !== packet.fileCount ||
      packet.samplePaths.length > packet.activePaths.length ||
      !isStringArray(packet.guardrailFlags) ||
      !isRecord(packet.forkHints) ||
      !isForkPacketHint(packet.forkHints.s2code) ||
      !isForkPacketHint(packet.forkHints.m3code)
    ) {
      return false;
    }
    seenPacketIds.add(packet.id);
    const packetPathSet = new Set<string>();
    for (const filePath of packet.activePaths) {
      if (!filePath || packetPathSet.has(filePath) || seenActivePaths.has(filePath)) {
        return false;
      }
      packetPathSet.add(filePath);
      seenActivePaths.add(filePath);
    }
    const seenSamplePaths = new Set<string>();
    for (const samplePath of packet.samplePaths) {
      if (!packetPathSet.has(samplePath) || seenSamplePaths.has(samplePath)) {
        return false;
      }
      seenSamplePaths.add(samplePath);
    }
    const seenHotspotPaths = new Set<string>();
    for (const hotspot of packet.hotspots) {
      if (!packetPathSet.has(hotspot.path) || seenHotspotPaths.has(hotspot.path)) {
        return false;
      }
      seenHotspotPaths.add(hotspot.path);
    }
    packetTotal += packet.fileCount;
    hotspotTotal += packet.hotspotCount;
  }
  return (
    seenPacketIds.size === VALID_PACKET_IDS.size &&
    packetTotal === totals.activeFiles &&
    seenActivePaths.size === totals.activeFiles &&
    hotspotTotal === totals.canicodeHotspotFiles
  );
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

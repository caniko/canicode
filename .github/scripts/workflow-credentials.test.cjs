const assert = require("node:assert/strict");
const { readdirSync, readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { join } = require("node:path");
const { test } = require("node:test");
const { parse } = createRequire(join(__dirname, "../../packages/shared/package.json"))("yaml");

const { releasePackageFiles } = require("../../scripts/lib/tagged-source-version.ts");
const { RELEASE_PACKAGE_FILES, setReleaseVersion } = require("./set-release-version.cjs");

const workflowDir = join(__dirname, "../workflows");
const workflows = new Set(
  readdirSync(workflowDir)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort(),
);
assert.ok(workflows.size, "No GitHub workflows found");

const upstreamReference =
  /pingdotgg\/t3code|secrets\.APPLE_TEAM_ID\b|\b(?:EXPO_TOKEN|MOBILE_SOURCEMAPS_R2|VERCEL_TOKEN|VERCEL_ORG_ID|VERCEL_PROJECT_ID|RELEASE_APP_ID|RELEASE_APP_PRIVATE_KEY|EAS_\w*)\b/i;
const retiredWorkflow =
  /(?:^|[^\w-])(?:release(?:-desktop-tauri)?|web-preview|ci|mobile-eas-(?:preview|production)(?:-build|-fork)?|mobile-dev-client|mobile-nitro-cd)\.ya?ml\b/m;
const isCheckout = (step) => /^actions\/checkout@/i.test(step.uses ?? "");
const allowedWriteScopes = {
  "mobile-fingerprint-label.yml:label": ["pull-requests"],
  "release-cli.yml:publish": ["contents"],
};
const allowedJobSecrets = {
  "mobile-android-apk.yml:sign": [
    "ANDROID_KEYSTORE_BASE64",
    "ANDROID_KEYSTORE_PASSWORD",
    "ANDROID_KEY_ALIAS",
    "ANDROID_KEY_PASSWORD",
  ],
  "sign-archives.yml:sign": ["CANICODE_RELEASE_GPG_KEY"],
  "release-desktop.yml:sign-macos": [
    "APPLE_CERTIFICATE",
    "APPLE_CERTIFICATE_PASSWORD",
    "APPLE_ID",
    "APPLE_PASSWORD",
    "APPLE_SIGNING_IDENTITY",
    "CANICODE_APPLE_TEAM_ID",
  ],
};
const trustedPrRefs = new Set([
  "github.event.repository.default_branch",
  "github.event.pull_request.base.ref",
  "github.event.pull_request.base.sha",
  "github.ref",
  "github.sha",
]);

function extractExpressions(text) {
  const expressions = [];
  for (let i = 0; i < text.length;) {
    const start = text.indexOf("${{", i);
    if (start === -1) break;
    let cursor = start + 3;
    let inString = false;
    let body = "";
    let closed = false;
    while (cursor < text.length) {
      const ch = text[cursor];
      if (inString) {
        if (ch === "'") {
          if (text[cursor + 1] === "'") {
            cursor += 2;
            continue;
          }
          inString = false;
        }
        cursor += 1;
        continue;
      }
      if (ch === "'") {
        inString = true;
        body += " ";
        cursor += 1;
        continue;
      }
      if (ch === "}" && text[cursor + 1] === "}") {
        expressions.push(body);
        i = cursor + 2;
        closed = true;
        break;
      }
      body += ch;
      cursor += 1;
    }
    if (!closed) {
      expressions.push(body);
      break;
    }
  }
  return expressions;
}

function collectExpressions(value, key = "", out = []) {
  if (typeof value === "string") {
    if (key === "if" && !value.includes("${{")) {
      out.push(...extractExpressions(`\${{${value}}}`));
    } else {
      out.push(...extractExpressions(value));
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectExpressions(item, "", out);
    return out;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push(...extractExpressions(k));
      collectExpressions(v, k, out);
    }
  }
  return out;
}

const hasSecrets = (value) => collectExpressions(value).some((expr) => /\bsecrets\b/i.test(expr));

function referencedSecrets(value, where) {
  const found = new Set();
  for (const expr of collectExpressions(value)) {
    if (!/\bsecrets\b/i.test(expr)) continue;
    const remainder = expr.replace(/\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)\b/gi, (_, name) => {
      found.add(name);
      return "";
    });
    assert.doesNotMatch(
      remainder,
      /\bsecrets\b/i,
      `${where}: secrets must be referenced by explicit property name`,
    );
  }
  return Array.from(found).sort();
}

function expression(value) {
  return /^\s*\$\{\{\s*(.*?)\s*\}\}\s*$/.exec(value)?.[1]?.toLowerCase();
}

function checksOutUntrustedRef(step) {
  if (isCheckout(step)) {
    const { repository, ref } = step.with ?? {};
    return (
      (repository != null && expression(repository) !== "github.repository") ||
      (ref != null && !trustedPrRefs.has(expression(ref)))
    );
  }
  return (
    /\bgit\s+(?:checkout|switch|worktree\s+add)\b/.test(step.run ?? "") &&
    /\b(?:head_ref|pull_request\.head|refs\/pull\/|GITHUB_HEAD_REF)\b/i.test(JSON.stringify(step))
  );
}

const releaseRef =
  "github.ref_protected && ((github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main') || " +
  "(github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')))";
const publishRef =
  "github.event_name == 'push' && github.ref_protected && startsWith(github.ref, 'refs/tags/v')";

function releaseTriggersOnly(events, job) {
  return events.every(([event, filters]) => {
    if (event === "workflow_dispatch") return true;
    return (
      event === "push" &&
      filters?.tags?.length > 0 &&
      (!Object.hasOwn(filters, "branches") || job.if === publishRef) &&
      !Object.hasOwn(filters, "branches-ignore")
    );
  });
}

function auditPermissions(permissions, where) {
  assert.notEqual(permissions, "write-all", `${where}: write-all is forbidden`);
  assert.ok(
    permissions === "read-all" ||
      (permissions &&
        typeof permissions === "object" &&
        !Array.isArray(permissions) &&
        Object.values(permissions).every((level) => ["read", "write", "none"].includes(level))),
    `${where}: invalid permissions`,
  );
}

function readWorkflow(name) {
  return parse(readFileSync(join(workflowDir, name), "utf8"));
}

for (const name of workflows) {
  test(`${name}: workflow credentials and permissions`, () => {
    const source = readFileSync(join(workflowDir, name), "utf8");
    assert.doesNotMatch(source, upstreamReference, `${name}: upstream-only reference`);
    assert.doesNotMatch(source, retiredWorkflow, `${name}: retired workflow reference`);
    const { on, permissions, jobs, ...workflow } = parse(source);
    const events =
      typeof on === "string"
        ? [[on, null]]
        : Array.isArray(on)
          ? on.map((event) => [event, null])
          : Object.entries(on ?? {});
    assert.ok(events.length, `${name}: no triggers`);
    assert.ok(Object.keys(jobs ?? {}).length, `${name}: no jobs`);
    if (permissions !== undefined) auditPermissions(permissions, name);
    assert.ok(!hasSecrets(workflow), `${name}: secrets must not be scoped to the workflow`);

    const targetsPullRequest = events.some(([event]) => event === "pull_request_target");
    for (const [id, job] of Object.entries(jobs)) {
      const where = `${name}:${id}`;
      const effectivePermissions = job.permissions === undefined ? permissions : job.permissions;
      auditPermissions(effectivePermissions, where);
      const writeScopes =
        effectivePermissions && typeof effectivePermissions === "object"
          ? Object.entries(effectivePermissions)
              .filter(([, level]) => level === "write")
              .map(([scope]) => scope)
              .sort()
          : [];
      assert.deepEqual(
        writeScopes,
        [...(allowedWriteScopes[where] ?? [])].sort(),
        `${where}: unexpected write permissions`,
      );
      if (effectivePermissions?.contents === "write") {
        assert.ok(
          releaseTriggersOnly(events, job),
          `${where}: contents: write requires tag pushes or dispatch`,
        );
      }
      const { steps = [], ...jobFields } = job;
      if (job.uses) {
        const { secrets: reusableSecrets, ...otherJobFields } = jobFields;
        assert.notEqual(
          reusableSecrets,
          "inherit",
          `${where}: reusable workflow calls must forward named secrets explicitly instead of secrets: inherit`,
        );
        assert.ok(!hasSecrets(otherJobFields), `${where}: unexpected job-level secret reference`);
        assert.deepEqual(
          referencedSecrets(reusableSecrets ?? {}, where),
          [...(allowedJobSecrets[where] ?? [])].sort(),
          `${where}: unexpected reusable workflow secret reference`,
        );
      } else {
        assert.ok(
          !jobFields.secrets && !hasSecrets(jobFields),
          `${where}: pass secrets only to the steps that need them`,
        );
        assert.deepEqual(
          referencedSecrets(steps, where),
          [...(allowedJobSecrets[where] ?? [])].sort(),
          `${where}: unexpected step secret reference`,
        );
      }
      if (job.uses?.startsWith("./.github/workflows/")) {
        assert.ok(
          workflows.has(job.uses.slice("./.github/workflows/".length)),
          `${where}: missing reusable workflow`,
        );
      }
      if (targetsPullRequest && steps.some(checksOutUntrustedRef)) {
        assert.ok(
          !Object.values(effectivePermissions).includes("write") && !hasSecrets(steps),
          `${where}: untrusted PR checkout must not have write permissions or secrets`,
        );
      }
    }
  });
}

test("workflow credential allowlists reference only existing workflow jobs", () => {
  const existingJobs = new Set();
  for (const name of workflows) {
    for (const id of Object.keys(readWorkflow(name).jobs ?? {})) {
      existingJobs.add(`${name}:${id}`);
    }
  }
  for (const key of [...Object.keys(allowedWriteScopes), ...Object.keys(allowedJobSecrets)]) {
    assert.ok(existingJobs.has(key), `stale allowlist entry: ${key}`);
  }
});

test("Android builds and verifies the APK before handing it to the release publisher", () => {
  const {
    permissions,
    jobs: { build, sign: signing },
  } = readWorkflow("mobile-android-apk.yml");
  const { android, publish } = readWorkflow("release-cli.yml").jobs;
  assert.equal(android.uses, "./.github/workflows/mobile-android-apk.yml");
  assert.equal(android.if, publishRef);
  assert.deepEqual(build.permissions ?? permissions, { contents: "read" });
  assert.deepEqual(publish.permissions, { contents: "write" });
  assert.equal(signing.needs, "build");
  assert.equal(signing.if, releaseRef);
  assert.equal(signing.environment, "android-release");
  assert.deepEqual(signing.permissions, {});
  assert.deepEqual(new Set(publish.needs), new Set(["sign", "desktop", "android"]));
  assert.equal(publish.if, publishRef);

  const [checkout] = build.steps;
  assert.ok(isCheckout(checkout));
  assert.equal(checkout.with["persist-credentials"], false);
  assert.ok(!hasSecrets(build.steps), "Gradle must not receive signing secrets");
  assert.ok(!signing.steps.some(isCheckout), "Sign on a fresh runner without project code");
  const candidate = build.steps.find((step) => /^actions\/upload-artifact@/.test(step.uses ?? ""));
  assert.equal(candidate.if, releaseRef);
  assert.equal(signing.steps[0].with.name, candidate.with.name);
  const sign = signing.steps.find((step) => step.run?.includes('"$apksigner" sign'));
  assert.ok(sign, "missing APK signing step");
  assert.deepEqual(signing.steps.filter(hasSecrets), [sign]);
  assert.deepEqual(Object.fromEntries(Object.entries(sign.env).filter(hasSecrets)), {
    ANDROID_KEYSTORE_BASE64: "${{ secrets.ANDROID_KEYSTORE_BASE64 }}",
    ANDROID_KEYSTORE_PASSWORD: "${{ secrets.ANDROID_KEYSTORE_PASSWORD }}",
    ANDROID_KEY_ALIAS: "${{ secrets.ANDROID_KEY_ALIAS }}",
    ANDROID_KEY_PASSWORD: "${{ secrets.ANDROID_KEY_PASSWORD }}",
  });
  assert.equal(sign.env.ANDROID_SIGNING_CERT_SHA256, "${{ vars.ANDROID_SIGNING_CERT_SHA256 }}");
  const upload = signing.steps.find((step) => /^actions\/upload-artifact@/.test(step.uses ?? ""));
  assert.ok(signing.steps.indexOf(upload) > signing.steps.indexOf(sign));
  assert.deepEqual(upload.with.path.trim().split("\n"), [
    "dist/android/canicode-android.apk",
    "dist/android/canicode-android.apk.sha256",
  ]);
  const download = publish.steps.find((step) => step.with?.name === upload.with.name);
  const attach = publish.steps.find((step) => step.env?.GH_TOKEN);
  assert.match(download.uses, /^actions\/download-artifact@/);
  assert.equal(download.with.name, upload.with.name);
  assert.equal(download.with.path, "dist/android");
  assert.deepEqual(
    publish.steps.filter((step) => step.env?.GH_TOKEN),
    [attach],
  );
  assert.equal(attach.env.GH_TOKEN, "${{ github.token }}");
  assert.ok(!hasSecrets(publish.steps), "APK publisher must not have signing secrets");
  assert.match(attach.run, /canicode-android\.apk\{,\.sha256\}/);
  assert.match(attach.run, /gh release create .*"\$\{assets\[@\]\}"/);
  assert.doesNotMatch(attach.run, /gh release (?:edit|upload)|--clobber/);
});

test("a release version bump rewrites only the version of each release manifest", () => {
  assert.deepEqual(RELEASE_PACKAGE_FILES, releasePackageFiles);
  for (const file of RELEASE_PACKAGE_FILES) {
    const manifest = readFileSync(join(__dirname, "../..", file), "utf8");
    const next = setReleaseVersion(manifest, "98.7.6");
    assert.deepEqual(JSON.parse(next), { ...JSON.parse(manifest), version: "98.7.6" });
    assert.equal(setReleaseVersion(next, "98.7.6"), next);
    const originalLines = manifest.split("\n");
    assert.equal(next.split("\n").filter((line, index) => line !== originalLines[index]).length, 1);
  }
  for (const version of ["", "1", "1.2", "v1.2.3", '1.2.3", "x": "y']) {
    assert.throws(() => setReleaseVersion('{\n  "version": "1.0.0"\n}\n', version), /Invalid/);
  }
  assert.equal(
    setReleaseVersion('{\n  "version": "1.0.0"\n}\n', "1.2.3-rc.1"),
    '{\n  "version": "1.2.3-rc.1"\n}\n',
  );
  assert.throws(() => setReleaseVersion('{\n  "name": "x"\n}\n', "1.2.3"), /exactly one/);
});

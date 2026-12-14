// @effect-diagnostics-next-line nodeBuiltinImport:off -- Sign controller tokens with a generated Ed25519 keypair.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  EnvironmentId,
  type ModelSelection,
  OrchestrationV2RpcSchemas,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { describe, expect, vi } from "vite-plus/test";
import {
  type Admission,
  allowedChild,
  allowedPrimary,
  allowedThreadSelection,
  authenticateAdmission,
  getPaperclipAdmissionStatus,
  matchesCheckout,
  matchesPrimary,
  verifyAdmission,
} from "./PaperclipDispatchPolicy.ts";

const neon = (effort: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("antigravity"),
  model: "gemini-4-neon",
  options: [{ id: "thought_level", value: effort }],
});
const omp = (model: string, effort: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("ohmypi"),
  model: `openai-codex/gpt-6.2-${model}`,
  options: [{ id: "thinking", value: effort }],
});
const rootThreadId = ThreadId.make("paperclip-root");
const projectId = ProjectId.make("paperclip-project");
const binding = { projectId, projectUpdatedAt: "2026-01-01T00:00:00Z", workspaceRoot: "/checkout" };
const { privateKey, publicKey: key } = NodeCrypto.generateKeyPairSync("ed25519");
const now = 100;
const start = {
  ...binding,
  action: "start",
  expiresAt: now + 300,
  requestId: "launch-43",
  primary: {
    providerInstanceId: ProviderInstanceId.make("ohmypi"),
    model: "openai-codex/gpt-6.3-astra",
    options: [{ id: "thinking", value: "medium" }],
  },
} satisfies Admission;

function sign(claim: unknown, purpose = "canicode-paperclip-launch-v1") {
  const payload = Buffer.from(JSON.stringify(claim)).toString("base64url");
  const signature = NodeCrypto.sign(null, Buffer.from(`${purpose}.${payload}`), privateKey);
  return `${payload}.${signature.toString("base64url")}`;
}

const keyConfig = (path?: string) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: path === undefined ? {} : { CANICODE_PAPERCLIP_ADMISSION_PUBLIC_KEY_FILE: path },
      preserveEmptyStrings: true,
    }),
  );

describe("Paperclip admission and persisted run policy", () => {
  it("binds each sandbox effort to one nondelegating start and a distinct signature", () => {
    const purpose = "canicode-paperclip-sandbox-v1";
    const sandbox = { permissions: "read_only", authId: "305731b7-89ea-41fc-9ff2-b2f4d3287746" };
    const claim = { ...start, sandbox, taskSnapshot: "ab".repeat(32) };
    const driver = { driverKind: ProviderDriverKind.make("ohmypi") };
    for (const value of ["medium", "high", "xhigh"]) {
      const signed = {
        ...claim,
        primary: { ...start.primary, options: [{ id: "thinking", value }] },
      };
      const admission = verifyAdmission(sign(signed, purpose), key, now);
      expect(admission).toEqual(signed);
      if (!admission) throw new Error("Missing sandbox admission");
      expect(
        matchesPrimary(admission, { ...primary, options: signed.primary.options }, driver),
      ).toBe(true);
      expect(matchesPrimary(admission, primary, driver)).toBe(value === "medium");
    }
    expect(verifyAdmission(sign(claim), key, now)).toBeUndefined();
    for (const patch of [
      { sandbox: undefined },
      { sandbox: { ...sandbox, permissions: "unrestricted" } },
      { sandbox: { ...sandbox, authId: "../other" } },
      { canDelegate: true },
      { taskSnapshot: undefined },
      { action: "send", threadId: rootThreadId },
      { primary: { ...start.primary, options: [{ id: "thinking", value: "max" }] } },
    ]) {
      expect(verifyAdmission(sign({ ...claim, ...patch }, purpose), key, now)).toBeUndefined();
    }
  });

  it("authenticates action and target with a distinct key purpose and bounded expiry", () => {
    const claim: Admission = {
      ...start,
      action: "send",
      threadId: rootThreadId,
      requestId: "wake-42",
    };
    const token = sign(claim);
    expect(verifyAdmission(token, key, now)).toEqual(claim);
    const bound = { ...claim, environmentId: EnvironmentId.make("paperclip-environment") };
    expect(verifyAdmission(sign(bound), key, now)).toEqual(bound);
    expect(verifyAdmission(sign(claim, "canicode-paperclip-stop-v1"), key, now)).toBeUndefined();
    expect(verifyAdmission(sign(claim, "m3-paperclip-launch-v1"), key, now)).toBeUndefined();
    expect(verifyAdmission(sign({ ...claim, expiresAt: now + 301 }), key, now)).toBeUndefined();
    expect(verifyAdmission(token, key, claim.expiresAt)).toBeUndefined();
    expect(verifyAdmission(token, key, claim.expiresAt + 1)).toBeUndefined();
    expect(
      verifyAdmission(token, NodeCrypto.generateKeyPairSync("ed25519").publicKey, now),
    ).toBeUndefined();
    expect(verifyAdmission(token, privateKey, now)).toBeUndefined();
    expect(
      verifyAdmission(token, NodeCrypto.generateKeyPairSync("x25519").publicKey, now),
    ).toBeUndefined();
    const [payload, signature] = token.split(".");
    expect(verifyAdmission(`${payload}A.${signature}`, key, now)).toBeUndefined();
    expect(verifyAdmission(sign({ ...claim, requestId: "bad id" }), key, now)).toBeUndefined();
  });

  it("authenticates high only on a nondelegating start with a signed SHA-256 snapshot", () => {
    const taskSnapshot = "ab".repeat(32);
    const high = {
      ...start,
      taskSnapshot,
      primary: { ...start.primary, options: [{ id: "thinking", value: "high" }] },
    };
    const token = sign(high);
    expect(verifyAdmission(token, key, now)).toEqual(high);
    for (const forged of [
      { ...high, taskSnapshot: undefined },
      { ...high, taskSnapshot: taskSnapshot.toUpperCase() },
      { ...high, taskSnapshot: `${taskSnapshot}\n` },
      { ...high, taskSnapshot: null },
      { ...high, canDelegate: true },
      { ...high, action: "send", threadId: rootThreadId },
      { ...start, action: "send", threadId: rootThreadId, taskSnapshot },
      { ...start, taskSnapshot },
      { ...high, primary: { ...high.primary, model: "openai-codex/gpt-6.2-astra" } },
      { ...high, primary: { ...high.primary, options: [{ id: "thinking", value: "low" }] } },
    ]) {
      expect(verifyAdmission(sign(forged), key, now)).toBeUndefined();
    }
    const altered = Buffer.from(
      JSON.stringify({ ...high, taskSnapshot: "cd".repeat(32) }),
    ).toString("base64url");
    expect(verifyAdmission(`${altered}.${token.split(".")[1]}`, key, now)).toBeUndefined();
  });

  it("rejects malformed UTF-16 in Paperclip receipt keys", () => {
    const valid = Schema.is(OrchestrationV2RpcSchemas.getPaperclipAdmissionReceipt.input);
    expect(valid({ action: "send", requestId: "wake-42", threadId: "thread:😀" })).toBe(true);
    expect(valid({ action: "send", requestId: "wake-42", threadId: "thread:\ud800" })).toBe(false);
    expect(valid({ action: "send", requestId: "\udc00", threadId: "thread" })).toBe(false);
  });

  it.effect("authenticates Paperclip only with the configured server public key", () =>
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      vi.stubEnv("CANICODE_PAPERCLIP_ADMISSION_PUBLIC_KEY_FILE", undefined);
      const fs = yield* FileSystem.FileSystem;
      const pem = yield* fs.makeTempFileScoped();
      yield* fs.writeFileString(pem, key.export({ type: "spki", format: "pem" }).toString());
      expect(yield* getPaperclipAdmissionStatus().pipe(Effect.provide(keyConfig()))).toEqual({
        admissionRequired: false,
        publicKeyFingerprint: null,
      });
      expect(yield* getPaperclipAdmissionStatus().pipe(Effect.provide(keyConfig(pem)))).toEqual({
        admissionRequired: true,
        publicKeyFingerprint: NodeCrypto.createHash("sha256")
          .update(key.export({ type: "spki", format: "der" }))
          .digest("hex"),
      });
      const unreadable = yield* getPaperclipAdmissionStatus().pipe(
        Effect.provide(keyConfig(`${pem}/missing`)),
        Effect.flip,
      );
      expect(unreadable.message).toMatch(/unreadable or invalid/);
      const malformedConfig = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          CANICODE_PAPERCLIP_ADMISSION_PUBLIC_KEY_FILE: { unexpected: "path" },
        }),
      );
      for (const layer of [keyConfig(""), keyConfig(" "), malformedConfig]) {
        const error = yield* getPaperclipAdmissionStatus().pipe(Effect.provide(layer), Effect.flip);
        expect(error._tag).toBe("InvalidAdmissionPublicKey");
      }
      const claim = {
        ...start,
        expiresAt: Math.floor((yield* Clock.currentTimeMillis) / 1000) + 60,
      };
      const authenticate = authenticateAdmission(sign(claim));
      expect(yield* authenticate.pipe(Effect.provide(keyConfig(pem)))).toEqual(claim);
      expect(yield* authenticate.pipe(Effect.provide(keyConfig()))).toBeUndefined();
      expect(
        (yield* authenticate.pipe(Effect.provide(keyConfig(`${pem}/missing`)), Effect.flip))._tag,
      ).toBe("InvalidAdmissionPublicKey");
      yield* fs.writeFileString(
        pem,
        privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      );
      expect((yield* authenticate.pipe(Effect.provide(keyConfig(pem)), Effect.flip))._tag).toBe(
        "InvalidAdmissionPublicKey",
      );
      yield* fs.writeFileString(
        pem,
        "-----BEGIN PUBLIC KEY-----\ninvalid\n-----END PUBLIC KEY-----",
      );
      expect((yield* authenticate.pipe(Effect.provide(keyConfig(pem)), Effect.flip))._tag).toBe(
        "InvalidAdmissionPublicKey",
      );
      const malformed = yield* getPaperclipAdmissionStatus().pipe(
        Effect.provide(keyConfig(pem)),
        Effect.flip,
      );
      expect(malformed.message).toMatch(/unreadable or invalid/);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const primary = { ...omp("astra", "medium"), model: "openai-codex/gpt-6.3-astra" };

  it("keeps the root immutable and requires explicit delegation authority", () => {
    const paperclipPolicy = { ...binding, rootThreadId, primary, canDelegate: true };
    const root = { id: rootThreadId, paperclipPolicy };
    const child = { id: ThreadId.make("paperclip-child"), paperclipPolicy };
    expect(allowedThreadSelection(root, primary)).toBe(true);
    expect(allowedThreadSelection(child, primary)).toBe(true);
    expect(
      allowedThreadSelection(
        { ...child, paperclipPolicy: { ...paperclipPolicy, canDelegate: false } },
        primary,
      ),
    ).toBe(false);
    expect(allowedThreadSelection(root, neon("high"))).toBe(false);
    expect(allowedChild(undefined)).toBe(false);
    for (const banned of [
      ...["low", "medium", "high"].map((effort) => omp("sol", effort)),
      omp("astra", "xhigh"),
      ...["xhigh", "max", "high", "low", "extra"].map((value) => ({
        ...primary,
        options: [{ id: "thinking", value }],
      })),
      { ...primary, instanceId: ProviderInstanceId.make("omp") },
      neon("extra"),
      neon("high"),
      neon("medium"),
      neon("xhigh"),
      neon("max"),
      { ...neon("high"), model: "gemini-4-hydrogen" },
      omp("sol", "xhigh"),
      omp("astra", "high"),
      { ...omp("sol", "high"), instanceId: ProviderInstanceId.make("omp") },
      { ...omp("sol", "high"), options: [] },
      {
        ...omp("sol", "high"),
        options: [
          { id: "thinking", value: "high" },
          { id: "fast", value: false },
        ],
      },
    ]) {
      expect(allowedPrimary(banned)).toBe(false);
      expect(allowedThreadSelection(child, banned)).toBe(false);
    }
    expect(allowedPrimary(neon("medium"))).toBe(false);
    expect(allowedPrimary({ ...neon("high"), model: "gemini-4-hydrogen" })).toBe(false);
  });

  it("binds the signed primary and fails closed on missing or substituted configured drivers", () => {
    const antigravity = { driverKind: ProviderDriverKind.make("antigravity") };
    const ohmypi = { driverKind: ProviderDriverKind.make("ohmypi") };
    const pi = { driverKind: ProviderDriverKind.make("pi") };
    const unresolved = { driverKind: undefined };
    const claim = {
      ...start,
      primary: { ...primary, providerInstanceId: primary.instanceId, options: primary.options! },
    };
    expect(matchesPrimary(claim, primary, ohmypi)).toBe(true);
    expect(matchesPrimary(start, neon("high"), antigravity)).toBe(false);
    expect(matchesPrimary(start, neon("high"), pi)).toBe(false);
    expect(matchesPrimary(start, neon("high"), unresolved)).toBe(false);
    expect(matchesPrimary(start, omp("sol", "high"), ohmypi)).toBe(false);
    expect(matchesPrimary(start, undefined, unresolved)).toBe(false);
    expect(allowedChild(primary, ohmypi)).toBe(true);
    expect(allowedChild(primary, pi)).toBe(false);
    expect(allowedChild(primary, unresolved)).toBe(false);
  });

  it.effect("binds checkout authorization to project identity, revision and canonical path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const workspaceRoot = yield* fs.realPath(dir);
      const alias = `${dir}/alias`;
      yield* fs.symlink(workspaceRoot, alias);
      const admission = { ...binding, workspaceRoot };
      const project = {
        id: projectId,
        updatedAt: binding.projectUpdatedAt,
        workspaceRoot: alias,
      };
      expect(yield* matchesCheckout(admission, project)).toBe(true);
      expect(yield* matchesCheckout({ ...admission, workspaceRoot: alias }, project)).toBe(false);
      expect(yield* matchesCheckout(admission, { ...project, id: ProjectId.make("other") })).toBe(
        false,
      );
      expect(
        yield* matchesCheckout(admission, { ...project, updatedAt: "2026-01-02T00:00:00Z" }),
      ).toBe(false);
      expect(
        yield* matchesCheckout(admission, { ...project, workspaceRoot: `${dir}/missing` }),
      ).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

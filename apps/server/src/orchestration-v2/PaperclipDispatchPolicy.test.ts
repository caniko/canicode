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
    providerInstanceId: neon("high").instanceId,
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "high" }],
  },
} satisfies Admission;

function sign(claim: Admission, purpose = "canicode-paperclip-launch-v1") {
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

  it("keeps the root immutable and allows only explicit Sol/Astra child tuples", () => {
    const paperclipPolicy = { ...binding, rootThreadId, primary: neon("high") };
    const root = { id: rootThreadId, paperclipPolicy };
    const child = { id: ThreadId.make("paperclip-child"), paperclipPolicy };
    expect(allowedThreadSelection(root, neon("high"))).toBe(true);
    expect(allowedThreadSelection(root, omp("sol", "high"))).toBe(false);
    for (const effort of ["low", "medium", "high"]) {
      expect(allowedThreadSelection(child, omp("sol", effort))).toBe(true);
      expect(allowedPrimary(omp("sol", effort))).toBe(true);
    }
    expect(allowedThreadSelection(child, omp("astra", "xhigh"))).toBe(true);
    expect(allowedPrimary(omp("astra", "xhigh"))).toBe(true);
    expect(allowedChild(undefined)).toBe(false);
    for (const banned of [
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
    expect(matchesPrimary(start, neon("high"), antigravity)).toBe(true);
    expect(matchesPrimary(start, neon("high"), pi)).toBe(false);
    expect(matchesPrimary(start, neon("high"), unresolved)).toBe(false);
    expect(matchesPrimary(start, omp("sol", "high"), ohmypi)).toBe(false);
    expect(matchesPrimary(start, undefined, unresolved)).toBe(false);
    expect(allowedChild(omp("sol", "high"), ohmypi)).toBe(true);
    expect(allowedChild(omp("sol", "high"), pi)).toBe(false);
    expect(allowedChild(omp("sol", "high"), unresolved)).toBe(false);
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

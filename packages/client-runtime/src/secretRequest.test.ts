import {
  canixSecretPath,
  CanixSecretTarget,
  canonicalizeCanixVerifyUrl,
  isValidCanixSecretExpires,
  SecretProviderId,
  SecretProviderKind,
  SecretRequestError,
  ThreadId,
  TurnItemId,
  validateCanixSecretValue,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  canixSecretRequestAnswerInput,
  canixSecretRequestDisplay,
  canixSecretRequestMetadataRows,
  canixSecretRequestPrivacyNote,
  secretRequestAnswerInput,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestLink,
  secretRequestPrivacyNote,
  secretRequestSources,
} from "./secretRequest.ts";

describe("secretRequestDisplay", () => {
  it("never offers the form for a request inherited from another thread", () => {
    expect(secretRequestDisplay({ secretStatus: "pending" }, "inherited")).toEqual({
      kind: "pending-elsewhere",
      label: "Waiting for an answer in the original thread",
    });
    expect(secretRequestDisplay({ secretStatus: "saved" }, "inherited")).toMatchObject({
      outcome: "saved",
    });
  });
});

describe("secretRequestAnswerInput", () => {
  const single = { id: "item", threadId: "thread", label: "Token" } as const;
  const login = {
    ...single,
    delivery: "file",
    fields: [
      { name: "email", label: "Email", secret: false },
      { name: "password", label: "Password" },
    ],
  } as const;
  const ids = { threadId: "thread", turnItemId: "item" };

  it("answers a single request with its trimmed secret", () => {
    expect(
      secretRequestAnswerInput(single as never, { type: "save", values: { "": " t " } }),
    ).toEqual({ ...ids, answer: { type: "save", secret: "t" } });
    expect(secretRequestAnswerInput(single as never, { type: "save", values: { "": " " } })).toBe(
      null,
    );
  });

  it("answers a fields request only once every field has a value, keyed by name", () => {
    expect(
      secretRequestAnswerInput(login as never, {
        type: "save",
        values: { email: "a@acme.dev ", password: "pw" },
      }),
    ).toEqual({
      ...ids,
      answer: { type: "save", values: { email: "a@acme.dev", password: "pw" } },
    });
    expect(
      secretRequestAnswerInput(login as never, { type: "save", values: { email: "a@acme.dev" } }),
    ).toBe(null);
    // An unset field named like an Object.prototype member is empty, not that member.
    const named = { ...single, fields: [{ name: "constructor", label: "Key" }] } as const;
    expect(secretRequestAnswerInput(named as never, { type: "save", values: {} })).toBe(null);
  });
});

describe("secretRequestPrivacyNote", () => {
  it("does not promise to hide a value that the agent's commands can read", () => {
    expect(secretRequestPrivacyNote({})).toBe("Stored securely, never shown to the agent");
    expect(secretRequestPrivacyNote({ delivery: "file" })).not.toContain("never shown");
  });
});

describe("secretRequestLink", () => {
  it.each([
    [
      "Open this link and sign in: https://a.dev/x?s=1. Then paste the code.",
      "https://a.dev/x?s=1",
    ],
    ["Open [https://a.dev/x?s=1](https://a.dev/x?s=1) and sign in.", "https://a.dev/x?s=1"],
    ["Open **https://a.dev/x?s=1** and sign in.", "https://a.dev/x?s=1"],
    ["Open https://a.dev or https://b.dev.", undefined],
    ["Paste the code the CLI printed.", undefined],
  ])("finds the one link in a reason: %s", (reason, href) => {
    expect(secretRequestLink({ reason })?.href).toBe(href);
  });
});

describe("secretRequestFailureMessage", () => {
  it("passes through server errors but hides anything that could echo the payload", () => {
    expect(
      secretRequestFailureMessage(new SecretRequestError({ reason: "already_answered" })),
    ).toBe("This secret request was already answered.");
    expect(secretRequestFailureMessage(new Error('Expected string, got "whsec_1"'))).toBe(
      "Could not answer the request. Try again.",
    );
    expect(secretRequestFailureMessage(undefined)).toBe("Could not answer the request. Try again.");
  });
});

describe("secretRequestSources", () => {
  const onePassword = SecretProviderId.make("1password");
  const providers = {
    [onePassword]: {
      kind: SecretProviderKind.make("one_password"),
      label: "1Password",
      config: { account: "my" },
    },
    [SecretProviderId.make("later")]: {
      kind: SecretProviderKind.make("from_a_newer_build"),
      label: "Later",
      config: {},
    },
  };

  it("does not offer saved connections for providers no longer installed", () => {
    expect(secretRequestSources({ secretRequestReferences: true }, providers)).toEqual([]);
  });
});

describe("Canix secret contracts and client helpers", () => {
  const decodeTarget = Schema.decodeUnknownSync(CanixSecretTarget);

  it("validates targets, dates, verifyUrl canonicalization, and normalized paths", () => {
    const userTarget = decodeTarget({
      name: "github-token",
      category: "forge",
      user: "can",
      env: ["GITHUB_TOKEN", "GH_TOKEN"],
      expires: "2028-02-29",
      custodian: "can",
      project: "canicode",
      verifyUrl: "https://API.GitHub.com:443/user",
    });
    expect(canixSecretPath(userTarget)).toBe("age/secrets/home/can/forge/github_token.age");
    expect(canonicalizeCanixVerifyUrl("https://API.GitHub.com:443/user")).toBe(
      "https://api.github.com/user",
    );
    expect(canonicalizeCanixVerifyUrl("https://api.example.com:8443/v1/check")).toBe(
      "https://api.example.com:8443/v1/check",
    );

    expect(canixSecretPath(decodeTarget({ name: "db-pass", category: "app", host: "atlas" }))).toBe(
      "age/secrets/root/hosts/atlas/app/db_pass.age",
    );
    expect(
      canixSecretPath(
        decodeTarget({ name: "relay-key", category: "system", rootModule: "paperclip" }),
      ),
    ).toBe("age/secrets/root/modules/system/relay_key.age");

    expect(isValidCanixSecretExpires("never")).toBe(true);
    expect(isValidCanixSecretExpires("2026-02-29")).toBe(false);
    expect(isValidCanixSecretExpires("2026-02-30")).toBe(false);

    for (const badUrl of [
      "http://api.example.com/check",
      "https://user:pass@api.example.com/check",
      "https://api.example.com/check?token=1",
      "https://api.example.com/check?",
      "https://api.example.com/check#frag",
      "https://api.example.com/check\\",
      "https://api.example.com/check ",
      "https://api.example.com/\ncheck",
    ]) {
      expect(canonicalizeCanixVerifyUrl(badUrl)).toBeNull();
    }

    expect(() =>
      decodeTarget({ name: "tok", category: "ai", user: "can", host: "atlas" }),
    ).toThrow();
    expect(() => decodeTarget({ name: "tok", category: "ai" })).toThrow();
    expect(() =>
      decodeTarget({ name: "tok", category: "ai", host: "atlas", env: ["FOO"] }),
    ).toThrow();
    expect(() => decodeTarget({ name: "-bad", category: "ai", user: "can" })).toThrow();
    expect(() => decodeTarget({ name: "bad-", category: "ai", user: "can" })).toThrow();
    expect(() =>
      decodeTarget({ name: "tok", category: "ai", user: "can", env: ["DUP", "DUP"] }),
    ).toThrow();
    expect(() =>
      decodeTarget({ name: "tok", category: "ai", user: "can", custodian: "bad\nline" }),
    ).toThrow();
  });

  it("preserves leading and trailing spaces in Canix registration answers and requires exact verify consent", () => {
    const item = {
      id: TurnItemId.make("item-canix"),
      threadId: ThreadId.make("thread-1"),
      canix: decodeTarget({
        name: "api-key",
        category: "ai",
        user: "can",
        env: ["OPENAI_API_KEY"],
        verifyUrl: "https://api.example.com/v1/models",
      }),
      environmentLabel: "atlas",
    };
    expect(validateCanixSecretValue("  spaced-secret  ")).toBeNull();
    expect(validateCanixSecretValue("   ")).toBe("empty");
    expect(validateCanixSecretValue("line1\nline2")).toBe("multiline");
    expect(validateCanixSecretValue("line1\rline2")).toBe("multiline");
    expect(validateCanixSecretValue("nul\0byte")).toBe("multiline");

    // Missing or mismatched verifyUrl consent fails closed.
    expect(
      canixSecretRequestAnswerInput(item, { type: "registerCanix", secret: "  spaced-secret  " }),
    ).toBeNull();
    expect(
      canixSecretRequestAnswerInput(item, {
        type: "registerCanix",
        secret: "  spaced-secret  ",
        confirmedVerifyUrl: "https://other.example.com/v1/models",
      }),
    ).toBeNull();

    const accepted = canixSecretRequestAnswerInput(item, {
      type: "registerCanix",
      secret: "  spaced-secret  ",
      confirmedVerifyUrl: "https://api.example.com/v1/models",
    });
    expect(accepted?.answer.type).toBe("registerCanix");
    if (accepted?.answer.type === "registerCanix") {
      expect(Redacted.value(accepted.answer.secret)).toBe("  spaced-secret  ");
      expect(accepted.answer.confirmedVerifyUrl).toBe("https://api.example.com/v1/models");
    }

    const rows = canixSecretRequestMetadataRows(item, "atlas");
    expect(rows.map((row) => [row.id, row.value])).toEqual([
      ["environment", "atlas"],
      ["path", "age/secrets/home/can/ai/api_key.age"],
      ["owner", "can"],
      ["category", "ai"],
      ["env", "OPENAI_API_KEY"],
    ]);
    expect(canixSecretRequestPrivacyNote()).toContain("commits encrypted files");
    expect(canixSecretRequestDisplay({ canixStatus: "pending" }, "inherited").kind).toBe(
      "pending-elsewhere",
    );
    expect(
      canixSecretRequestDisplay(
        {
          canixStatus: "registered",
          receipt: {
            outcome: "registered",
            path: "age/secrets/home/can/ai/api_key.age",
            committedSha: "abcdef1234567890",
            verify: "pass",
            rekey: "pending",
          },
        },
        "local",
      ),
    ).toMatchObject({ kind: "answered", outcome: "registered" });
  });
});

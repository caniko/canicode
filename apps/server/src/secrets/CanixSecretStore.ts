import {
  canixSecretPath,
  CanixSecretRekeyStatus,
  CanixSecretVerifyStatus,
  TrimmedNonEmptyString,
  type CanixSecretRegistrationReceipt,
  type CanixSecretTarget,
  type SecretRequestFailureReason,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type * as ProcessRunner from "../processRunner.ts";

export interface CanixSecretStoreConfig {
  readonly bin: string;
  readonly repoRoot: string;
}

export type CanixRejectedReason = Extract<
  SecretRequestFailureReason,
  | "canix_exists"
  | "canix_invalid"
  | "canix_verify_failed"
  | "canix_eval_blocked"
  | "canix_encrypt_failed"
  | "canix_unavailable"
>;

export type CanixStoreOutcome =
  | {
      readonly kind: "registered";
      readonly receipt: Extract<CanixSecretRegistrationReceipt, { readonly outcome: "registered" }>;
    }
  | {
      readonly kind: "commit_failed";
      readonly receipt: Extract<
        CanixSecretRegistrationReceipt,
        { readonly outcome: "commit_failed" }
      >;
    }
  | {
      readonly kind: "uncertain";
      readonly receipt: Extract<CanixSecretRegistrationReceipt, { readonly outcome: "uncertain" }>;
    }
  | {
      readonly kind: "rejected";
      readonly reason: CanixRejectedReason;
    };

const CANIX_STORE_TIMEOUT = "120 seconds";
const CANIX_STORE_MAX_OUTPUT_BYTES = 256 * 1024;

const CanixStoreSuccessPayload = Schema.fromJsonString(
  Schema.Struct({
    path: TrimmedNonEmptyString,
    committed_sha: TrimmedNonEmptyString,
    verify: CanixSecretVerifyStatus,
    rekey: CanixSecretRekeyStatus,
    ops_id: Schema.optional(TrimmedNonEmptyString),
  }),
);

const CanixStoreErrorPayload = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      code: TrimmedNonEmptyString,
      message: Schema.String,
      path: Schema.optional(TrimmedNonEmptyString),
    }),
  }),
);

const decodeSuccessPayload = Schema.decodeUnknownOption(CanixStoreSuccessPayload);
const decodeErrorPayload = Schema.decodeUnknownOption(CanixStoreErrorPayload);

const PRE_WRITE_FAILURE_CODES: Readonly<Record<string, CanixRejectedReason>> = {
  exists: "canix_exists",
  invalid: "canix_invalid",
  verify_failed: "canix_verify_failed",
  eval_blocked: "canix_eval_blocked",
  encrypt_failed: "canix_encrypt_failed",
};

/** Both binary and repository root must be explicit absolute paths to enable Canix registration. */
export function resolveCanixSecretStoreConfig(
  env: Readonly<Record<string, string | undefined>>,
  path: Pick<Path.Path, "isAbsolute">,
): CanixSecretStoreConfig | undefined {
  const bin = env.CANICODE_CANIX_SECRET_STORE_BIN?.trim();
  const repoRoot = env.CANICODE_CANIX_REPO_ROOT?.trim();
  if (!bin || !repoRoot) return undefined;
  if (!path.isAbsolute(bin) || !path.isAbsolute(repoRoot)) return undefined;
  return { bin, repoRoot };
}

/** Strict allowlist of `canix secret store` flags; never carries the secret value or `--allow-dirty-source`. */
export function buildCanixSecretStoreArgs(target: CanixSecretTarget): ReadonlyArray<string> {
  const args: Array<string> = ["secret", "store"];
  if (target.user !== undefined) {
    args.push("--user", target.user);
    if (target.env !== undefined && target.env.length > 0) {
      for (const variable of target.env) {
        args.push("--env", variable);
      }
    } else {
      args.push("--bare");
    }
  } else if (target.host !== undefined) {
    args.push("--host", target.host, "--bare");
  } else if (target.rootModule !== undefined) {
    args.push("--root-module", target.rootModule, "--bare");
  }
  args.push("--category", target.category, "--name", target.name);
  if (target.expires !== undefined) {
    args.push("--expires", target.expires);
  }
  if (target.custodian !== undefined) {
    args.push("--custodian", target.custodian);
  }
  if (target.project !== undefined) {
    args.push("--project", target.project);
  }
  if (target.verifyUrl !== undefined) {
    args.push("--verify-url", target.verifyUrl);
  }
  return args;
}

const uncertainReceipt = (
  expectedPath: string,
  code: "interrupted" | "timed_out" | "invalid_output",
  message: string,
): CanixStoreOutcome => ({
  kind: "uncertain",
  receipt: {
    outcome: "uncertain",
    path: expectedPath,
    code,
    message,
  },
});

export const runCanixSecretStore = Effect.fn("CanixSecretStore.store")(function* (input: {
  readonly runner: ProcessRunner.ProcessRunner["Service"];
  readonly config: CanixSecretStoreConfig;
  readonly target: CanixSecretTarget;
  readonly secret: Redacted.Redacted<string>;
  readonly onSpawn?: () => void;
}): Effect.fn.Return<CanixStoreOutcome> {
  const expectedPath = canixSecretPath(input.target);
  const args = buildCanixSecretStoreArgs(input.target);

  const outcome = yield* input.runner
    .run({
      command: input.config.bin,
      args,
      cwd: input.config.repoRoot,
      env: { CANIX_FLAKE_ROOT: input.config.repoRoot },
      extendEnv: true,
      stdin: Redacted.value(input.secret),
      timeout: CANIX_STORE_TIMEOUT,
      maxOutputBytes: CANIX_STORE_MAX_OUTPUT_BYTES,
      ignoreStdinErrorOnNonZeroExit: true,
      ...(input.onSpawn === undefined ? {} : { onSpawn: input.onSpawn }),
    })
    .pipe(
      Effect.map((result): CanixStoreOutcome => {
        const trimmedStdout = result.stdout.trim();
        if (result.code === 0 && !result.timedOut) {
          const decoded = decodeSuccessPayload(trimmedStdout);
          if (Option.isNone(decoded)) {
            return uncertainReceipt(
              expectedPath,
              "invalid_output",
              "Canix exited without a valid registration receipt. Inspect the repository before retrying.",
            );
          }
          const payload = decoded.value;
          if (payload.path !== expectedPath) {
            return uncertainReceipt(
              expectedPath,
              "invalid_output",
              "Canix reported an unexpected destination path. Inspect the repository before retrying.",
            );
          }
          if (payload.rekey === "queued" && payload.ops_id === undefined) {
            return uncertainReceipt(
              expectedPath,
              "invalid_output",
              "Canix reported a queued rekey without an operation ID. Inspect the repository before retrying.",
            );
          }
          return {
            kind: "registered",
            receipt: {
              outcome: "registered",
              path: payload.path,
              committedSha: payload.committed_sha,
              verify: payload.verify,
              rekey: payload.rekey,
              ...(payload.ops_id === undefined ? {} : { opsId: payload.ops_id }),
            },
          };
        }

        const decodedError = decodeErrorPayload(trimmedStdout);
        if (Option.isSome(decodedError)) {
          const { code, path: reportedPath } = decodedError.value.error;
          if (code === "commit_failed") {
            const path = reportedPath === expectedPath ? reportedPath : expectedPath;
            return {
              kind: "commit_failed",
              receipt: {
                outcome: "commit_failed",
                path,
                code: "commit_failed",
                message: `Encrypted files were written to ${path} but could not be committed. Inspect git status before retrying.`,
              },
            };
          }
          const preWriteReason = Object.hasOwn(PRE_WRITE_FAILURE_CODES, code)
            ? PRE_WRITE_FAILURE_CODES[code]
            : undefined;
          if (preWriteReason !== undefined) {
            return { kind: "rejected", reason: preWriteReason };
          }
        }

        return uncertainReceipt(
          expectedPath,
          result.timedOut ? "timed_out" : "invalid_output",
          result.timedOut
            ? "Canix secret registration timed out. Inspect the repository before retrying."
            : "Canix exited with an unrecognized result. Inspect the repository before retrying.",
        );
      }),
      Effect.catch((error): Effect.Effect<CanixStoreOutcome> => {
        if (error._tag === "ProcessSpawnError") {
          return Effect.succeed({ kind: "rejected", reason: "canix_unavailable" });
        }
        if (error._tag === "ProcessTimeoutError") {
          return Effect.succeed(
            uncertainReceipt(
              expectedPath,
              "timed_out",
              "Canix secret registration timed out. Inspect the repository before retrying.",
            ),
          );
        }
        return Effect.succeed(
          uncertainReceipt(
            expectedPath,
            "interrupted",
            "Canix secret registration was interrupted. Inspect the repository before retrying.",
          ),
        );
      }),
    );

  return outcome;
});

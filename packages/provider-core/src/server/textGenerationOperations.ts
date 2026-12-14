import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  type ChatAttachment,
  type ModelSelection,
  AutopilotReviewResult,
  TextGenerationError,
} from "@t3tools/contracts";
import { formatGeneratedBranchName, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { extractJsonObject } from "@t3tools/shared/schemaJson";
import { canonicalWindowsCachePath, resolvePhysicalDirectorySnapshot } from "@t3tools/shared/shell";

import type { ProviderTextGeneration } from "./textGeneration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildReviewGuidePrompt,
  buildThreadTitlePrompt,
} from "./textGenerationPrompts.ts";
import {
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";
import {
  WorkspaceEnvironmentService,
  workspaceBaselineFingerprint,
  type WorkspaceEnvironmentDelta,
} from "./workspaceEnvironment.ts";

export const TranscriptionPostProcessingOutput = Schema.Struct({ transcription: Schema.String });

export type Operation = keyof ProviderTextGeneration;

export interface Request<S extends Schema.Top> {
  readonly operation: Operation;
  readonly cwd: string;
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly outputSchema: S;
  readonly modelSelection: ModelSelection;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** Investigate cwd with read-only tools across turns; fail if the runner cannot guarantee read-only access. */
  readonly investigate?:
    | {
        readonly timeoutMs: number;
        /** cwd holds the content under review; paths the user configured resolve here instead. */
        readonly projectCwd: string;
      }
    | undefined;
}

/** For transports that only accept a single text block. */
export function textOnlyPrompt({
  systemPrompt,
  prompt,
}: Pick<Request<Schema.Top>, "systemPrompt" | "prompt">) {
  return systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
}

type WorkspaceRequest = Pick<Request<Schema.Top>, "operation" | "cwd" | "investigate">;

export type WorkspaceResolver = (request: WorkspaceRequest) => Effect.Effect<
  | {
      readonly cwd: string;
      readonly environment: NodeJS.ProcessEnv | undefined;
      readonly verify: Effect.Effect<void, TextGenerationError>;
    }
  | undefined,
  TextGenerationError
>;

/** Resolve the live checkout, never a provider's scratch directory. Keep host lookup separate. */
export function makeWorkspaceResolver(input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly hostEnvironment: NodeJS.ProcessEnv;
  readonly isWindows: boolean;
  readonly service: Pick<WorkspaceEnvironmentService["Service"], "resolve"> | undefined;
  readonly managed: Effect.Effect<boolean>;
  readonly compose: (
    delta: WorkspaceEnvironmentDelta,
    baseEnv: NodeJS.ProcessEnv,
  ) => NodeJS.ProcessEnv;
}): WorkspaceResolver {
  return Effect.fnUntraced(function* ({ operation, cwd, investigate }: WorkspaceRequest) {
    if (
      investigate ||
      operation === "generateTranscriptionPostProcessing" ||
      operation === "generateSettlementAdvice" ||
      (yield* input.managed)
    ) {
      return undefined;
    }
    const service =
      Option.getOrUndefined(yield* Effect.serviceOption(WorkspaceEnvironmentService)) ??
      input.service;
    if (!service) return undefined;

    const stale = () =>
      new TextGenerationError({
        operation,
        detail: "Workspace directory or environment changed during text generation.",
      });
    const snapshot = resolvePhysicalDirectorySnapshot(cwd, input.isWindows).pipe(
      Effect.provideService(FileSystem.FileSystem, input.fileSystem),
      Effect.provideService(Path.Path, input.path),
      Effect.timeoutOption("1 second"),
      Effect.map(Option.getOrUndefined),
    );
    const initial = yield* snapshot;
    if (!initial) return yield* stale();
    const checkDirectory = snapshot.pipe(
      Effect.flatMap((current) =>
        current?.physical === initial.physical && current.identity === initial.identity
          ? Effect.void
          : Effect.fail(stale()),
      ),
    );
    const baseEnv = { ...input.hostEnvironment };
    const baselineGeneration = workspaceBaselineFingerprint(baseEnv, input.isWindows);
    const request = { cwd: initial.physical, baselineGeneration };
    const resolve = Effect.suspend(() => service.resolve(request)).pipe(
      Effect.timeoutOption("160 seconds"),
      Effect.flatMap(Option.match({ onSome: Effect.succeed, onNone: () => Effect.fail(stale()) })),
    );
    const resolved = yield* resolve;
    if (resolved.status === "error" && resolved.cancelled)
      return yield* new TextGenerationError({ operation, detail: resolved.reason });
    yield* checkDirectory;
    if (resolved.status !== "ready") {
      return { cwd: initial.physical, environment: undefined, verify: checkDirectory };
    }
    if (
      resolved.cwd !== canonicalWindowsCachePath(initial.physical) ||
      resolved.baselineGeneration !== baselineGeneration ||
      workspaceBaselineFingerprint(input.hostEnvironment, input.isWindows) !== baselineGeneration ||
      (yield* input.managed)
    ) {
      return yield* stale();
    }
    // Executable inspection, model selection and retries can all outlive the approval.
    const verify = Effect.gen(function* () {
      yield* checkDirectory;
      if (yield* input.managed) return yield* stale();
      const current = yield* resolve;
      if (
        current.status !== "ready" ||
        current.cwd !== resolved.cwd ||
        current.baselineGeneration !== baselineGeneration ||
        current.generation !== resolved.generation ||
        workspaceBaselineFingerprint(input.hostEnvironment, input.isWindows) !==
          baselineGeneration ||
        (yield* input.managed)
      ) {
        return yield* stale();
      }
      yield* checkDirectory;
    });
    return {
      cwd: initial.physical,
      environment: input.compose(resolved.delta, baseEnv),
      verify,
    };
  });
}

const INVESTIGATION_TIMEOUT_MS = 15 * 60_000;

export const investigationUnsupported = (operation: Operation, provider: string) =>
  new TextGenerationError({
    operation,
    detail: `${provider} cannot investigate a checkout read-only. Choose another review guide model, or source control writer model when none is set.`,
  });

export type Runner = <S extends Schema.Top>(
  request: Request<S>,
) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>;

export const withoutInvestigation =
  (provider: string, run: Runner): Runner =>
  (request) =>
    request.investigate
      ? Effect.fail(investigationUnsupported(request.operation, provider))
      : run(request);

export const decodeJsonReply = <S extends Schema.Top>(
  request: Pick<Request<S>, "operation" | "outputSchema">,
  provider: string,
  text: string,
) => {
  const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(request.outputSchema));
  return decodeOutput(extractJsonObject(text)).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `${provider} returned invalid structured output.`,
          cause,
        }),
    ),
  );
};

export const generatedThreadTitle = (raw: string) => {
  const title = sanitizeThreadTitle(raw);
  // Some models echo the output schema's key instead of a title.
  return title.toLowerCase() === "title"
    ? Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: 'The model returned the placeholder title "title".',
        }),
      )
    : Effect.succeed(title);
};

export function fromRunner(name: string, run: Runner): ProviderTextGeneration {
  const generateCommitMessage: ProviderTextGeneration["generateCommitMessage"] = Effect.fn(
    `${name}.generateCommitMessage`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateCommitMessage",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      }),
    });
    return {
      subject: sanitizeCommitSubject(generated.subject),
      body: generated.body.trim(),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeFeatureBranchName(generated.branch) }
        : {}),
    };
  });

  const generatePrContent: ProviderTextGeneration["generatePrContent"] = Effect.fn(
    `${name}.generatePrContent`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generatePrContent",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
        threadContext: input.threadContext,
        producedBy: input.producedBy,
      }),
    });
    return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
  });

  const generateBranchName: ProviderTextGeneration["generateBranchName"] = Effect.fn(
    `${name}.generateBranchName`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateBranchName",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
        naming: input.naming,
      }),
    });
    return { branch: formatGeneratedBranchName(generated.branch, input.naming) };
  });

  const generateThreadTitle: ProviderTextGeneration["generateThreadTitle"] = Effect.fn(
    `${name}.generateThreadTitle`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildThreadTitlePrompt({
        message: input.message,
        projectTitle: input.projectTitle,
        previousTitle: input.previousTitle,
        forkSource: input.forkSource,
        linkedContext: input.linkedContext,
        attachments: input.attachments,
        instructions: input.instructions,
      }),
    });
    return {
      title: yield* generatedThreadTitle(generated.title),
      ...(generated.needsRefinement ? { needsRefinement: true } : {}),
    };
  });

  const generateTranscriptionPostProcessing: ProviderTextGeneration["generateTranscriptionPostProcessing"] =
    Effect.fn(`${name}.generateTranscriptionPostProcessing`)(function* (input) {
      return yield* run({
        operation: "generateTranscriptionPostProcessing",
        cwd: input.cwd,
        prompt: input.prompt,
        outputSchema: TranscriptionPostProcessingOutput,
        modelSelection: input.modelSelection,
      });
    });

  const generateReviewGuide: ProviderTextGeneration["generateReviewGuide"] = Effect.fn(
    `${name}.generateReviewGuide`,
  )(function* (input) {
    return yield* run({
      operation: "generateReviewGuide",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      investigate: { timeoutMs: INVESTIGATION_TIMEOUT_MS, projectCwd: input.projectCwd },
      ...buildReviewGuidePrompt(input),
    });
  });

  return {
    generateSettlementAdvice: ({ cwd, modelSelection, systemPrompt, prompt }) =>
      run({
        operation: "generateSettlementAdvice",
        cwd,
        modelSelection,
        systemPrompt,
        prompt,
        outputSchema: AutopilotReviewResult,
      }),
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
    generateReviewGuide,
    generateTranscriptionPostProcessing,
  } satisfies ProviderTextGeneration;
}

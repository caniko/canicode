import {
  CommandId,
  ProjectId,
  type ProjectMutation,
  type ProjectSnapshot,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

export const ImportProjects = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ title: Schema.String, workspaceRoot: Schema.String })),
);

type ImportProject = (typeof ImportProjects.Type)[number];
export type ImportResult = {
  readonly workspaceRoot: string;
} & (
  | { readonly status: "created" | "existing" | "moved" | "skipped" }
  | { readonly status: "failed"; readonly error: string }
);

class EmptyImportTitleError extends Schema.TaggedError<
  EmptyImportTitleError,
  { readonly brand: unique symbol }
>()("EmptyImportTitleError", {}) {
  override get message() {
    return "Project title cannot be empty.";
  }
}

export const importProjects = Effect.fn("ProjectImport.importProjects")(function* <
  E extends Error,
  R,
>(
  projects: ReadonlyArray<ImportProject>,
  snapshot: ProjectSnapshot,
  dispatch: (command: ProjectMutation) => Effect.Effect<void, E, R>,
  report: (result: ImportResult) => void,
  stopOnFailure: (error: Error) => boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const roots = yield* WorkspacePaths.WorkspacePaths;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const active = snapshot.projects.filter((project) => project.deletedAt === null);
  const candidates = active.filter((project) => project.archivedAt == null);
  const hasKnownIdentity = candidates.some((project) => project.repositoryIdentity != null);
  const knownRoots = new Set(
    active.map((project) => normalizeProjectPathForComparison(project.workspaceRoot)),
  );
  const missing = new Map<string, boolean>();
  const moved = new Set<ProjectId>();

  const importOne = Effect.fn("ProjectImport.importOne")(function* (entry: ImportProject) {
    if (entry.workspaceRoot.trim() === "") return "skipped" as const;
    const workspaceRoot = yield* roots.normalizeWorkspaceRoot(entry.workspaceRoot).pipe(
      Effect.catchTags({
        WorkspaceRootNotExistsError: () => Effect.succeed(null),
        WorkspaceRootNotDirectoryError: () => Effect.succeed(null),
      }),
    );
    if (workspaceRoot === null) return "skipped" as const;
    const rootKey = normalizeProjectPathForComparison(workspaceRoot);
    if (knownRoots.has(rootKey)) return "existing" as const;

    const title = entry.title.trim();
    if (title === "") return yield* new EmptyImportTitleError();
    const identity =
      hasKnownIdentity || candidates.some((project) => project.title === title)
        ? yield* identities.resolve(workspaceRoot)
        : null;
    const origin = identity?.origin?.canonicalKey ?? identity?.canonicalKey;
    const identityMatches = [];
    const titleMatches = [];
    for (const project of candidates) {
      if (moved.has(project.id)) continue;
      const previousIdentity = project.repositoryIdentity;
      const previousOrigin =
        previousIdentity?.origin?.canonicalKey ?? previousIdentity?.canonicalKey;
      const sameOrigin = origin !== undefined && origin === previousOrigin;
      const sameTitleWithoutIdentity =
        origin === undefined && previousOrigin === undefined && project.title === title;
      if (!sameOrigin && !sameTitleWithoutIdentity) continue;
      let isMissing = missing.get(project.workspaceRoot);
      if (isMissing === undefined) {
        isMissing = !(yield* fs.exists(project.workspaceRoot));
        missing.set(project.workspaceRoot, isMissing);
      }
      if (!isMissing) continue;
      if (sameOrigin) identityMatches.push(project);
      else titleMatches.push(project);
    }
    const matches = identityMatches.length > 0 ? identityMatches : titleMatches;
    const previous = matches.length === 1 ? matches[0] : undefined;
    const commandId = CommandId.make(yield* random.uuidV4());
    if (previous !== undefined) {
      yield* dispatch({
        type: "project.update",
        commandId,
        projectId: previous.id,
        workspaceRoot,
        expectedMissingWorkspaceRoot: previous.workspaceRoot,
      });
      moved.add(previous.id);
      knownRoots.delete(normalizeProjectPathForComparison(previous.workspaceRoot));
      knownRoots.add(rootKey);
      return "moved" as const;
    }
    yield* dispatch({
      type: "project.create",
      commandId,
      projectId: ProjectId.make(yield* random.uuidV4()),
      title,
      workspaceRoot,
    });
    knownRoots.add(rootKey);
    return "created" as const;
  });

  for (const entry of projects) {
    const result = yield* Effect.result(importOne(entry));
    if (Result.isSuccess(result)) {
      report({ workspaceRoot: entry.workspaceRoot, status: result.success });
    } else {
      report({
        workspaceRoot: entry.workspaceRoot,
        status: "failed",
        error: result.failure.message,
      });
      if (stopOnFailure(result.failure)) return yield* Effect.fail(result.failure);
    }
  }
});

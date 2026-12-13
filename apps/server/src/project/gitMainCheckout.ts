import {
  hasWorktreeConfigExtension,
  isBareGitConfig,
  parseCoreWorktreeFromGitConfig,
} from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { parseGitfileTarget, resolveGitDirectoryPointerDetailed } from "./worktreeContainer.ts";

export type GitFileRead =
  | { readonly kind: "ok"; readonly content: string }
  | { readonly kind: "notFound" }
  | { readonly kind: "failed" };

interface MainCheckout {
  readonly bare: boolean;
  readonly mainCheckout: string | null;
  readonly incomplete: boolean;
}

const absent: MainCheckout = { bare: false, mainCheckout: null, incomplete: false };
const incomplete: MainCheckout = { ...absent, incomplete: true };

// A bind mount can give the same file or directory two distinct real paths.
export const sameGitObject = Effect.fnUntraced(function* (
  left: string,
  right: string,
  isWindows: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const a = yield* fs.stat(left);
  const b = yield* fs.stat(right);
  if (Option.isSome(a.ino) && a.ino.value > 0n && Option.isSome(b.ino) && b.ino.value > 0n) {
    return a.dev === b.dev && a.ino.value === b.ino.value;
  }
  const path = yield* Path.Path;
  const first = path.normalize(yield* fs.realPath(left));
  const second = path.normalize(yield* fs.realPath(right));
  return isWindows ? first.toLowerCase() === second.toLowerCase() : first === second;
});

// A linked checkout's commondir identifies Git storage, not necessarily a checkout. Apply
// main-specific config first, then verify the candidate points back to the same storage.
export const resolveCommonGitMainCheckout = Effect.fnUntraced(function* <R>(input: {
  readonly commonGitDir: string;
  readonly configText: string;
  readonly isWindows: boolean;
  readonly knownNonLinkedMain?: string | null | undefined;
  readonly readFile: (path: string) => Effect.Effect<GitFileRead, never, R>;
}): Effect.fn.Return<MainCheckout, never, FileSystem.FileSystem | Path.Path | R> {
  const { commonGitDir, configText, isWindows, readFile } = input;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stat = (target: string) =>
    fs.stat(target).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
  return yield* Effect.gen(function* () {
    let config = configText;
    if (hasWorktreeConfigExtension(config)) {
      const file = path.join(commonGitDir, "config.worktree");
      const info = yield* stat(file);
      if (info !== undefined) {
        if (info.type !== "File") return incomplete;
        const extra = yield* readFile(file);
        if (extra.kind !== "ok") return incomplete;
        config += `\n${extra.content}`;
      }
    }
    if (isBareGitConfig(config)) return { ...absent, bare: true };

    const common = yield* fs.realPath(commonGitDir);
    const explicit = parseCoreWorktreeFromGitConfig(config);
    let candidate = input.knownNonLinkedMain;
    if (explicit !== null) {
      const resolved = yield* resolveGitDirectoryPointerDetailed(common, explicit, isWindows);
      if (resolved.kind !== "ok") return resolved.kind === "error" ? incomplete : absent;
      candidate = resolved.path;
    } else if (candidate == null) {
      if (path.basename(commonGitDir) !== ".git" || path.basename(common) !== ".git") return absent;
      candidate = path.dirname(common);
    }

    const dotGit = path.join(candidate, ".git");
    const info = yield* stat(dotGit);
    if (info === undefined) return absent;
    let backlink: string;
    if (info.type === "Directory") {
      backlink = yield* fs.realPath(dotGit);
    } else if (info.type === "File") {
      const file = yield* readFile(dotGit);
      if (file.kind !== "ok") return incomplete;
      const target = parseGitfileTarget(file.content);
      if (target === undefined) return absent;
      const resolved = yield* resolveGitDirectoryPointerDetailed(candidate, target, isWindows);
      if (resolved.kind !== "ok") return resolved.kind === "error" ? incomplete : absent;
      backlink = resolved.path;
    } else {
      return incomplete;
    }
    const matches = yield* sameGitObject(common, backlink, isWindows);
    return matches ? { ...absent, mainCheckout: candidate } : absent;
  }).pipe(
    Effect.timeoutOption("1000 millis"),
    Effect.map((outcome) => Option.getOrElse(outcome, () => incomplete)),
    Effect.orElseSucceed(() => incomplete),
  );
});

// @effect-diagnostics nodeBuiltinImport:off -- Effect FileSystem lacks POSIX O_NOFOLLOW/O_NONBLOCK and nanosecond descriptor identity checks.
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import { ensure, failure } from "./runtime.ts";

export const readCredential = Effect.fn("Paperclip.readCredential")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const invalid = () =>
    failure("Paperclip API key file is missing, invalid, changed, or insufficiently protected");
  yield* ensure(paths.isAbsolute(path), invalid().message);
  const canonical = yield* fs.realPath(path).pipe(Effect.mapError(invalid));
  yield* ensure(
    canonical !== "/nix/store" && !canonical.startsWith("/nix/store/"),
    invalid().message,
  );
  const before = yield* Effect.tryPromise({
    try: () => NodeFSP.lstat(canonical, { bigint: true }),
    catch: invalid,
  });
  yield* ensure(
    before.isFile() &&
      before.size > 0n &&
      before.size <= 65536n &&
      (before.mode & 0o137n) === 0n &&
      (before.uid === 0n || before.uid === BigInt(process.geteuid!())),
    invalid().message,
  );
  const handle = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        NodeFSP.open(
          canonical,
          NodeFSP.constants.O_RDONLY | NodeFSP.constants.O_NONBLOCK | NodeFSP.constants.O_NOFOLLOW,
        ),
      catch: invalid,
    }),
    (file) => Effect.promise(() => file.close()),
  );
  const verify = Effect.tryPromise({
    try: async () => {
      const current = await handle.stat({ bigint: true });
      return (
        current.dev === before.dev &&
        current.ino === before.ino &&
        current.mode === before.mode &&
        current.uid === before.uid &&
        current.gid === before.gid &&
        current.size === before.size &&
        current.mtimeNs === before.mtimeNs &&
        current.ctimeNs === before.ctimeNs
      );
    },
    catch: invalid,
  });
  yield* ensure(yield* verify, invalid().message);
  const buffer = Buffer.alloc(Number(before.size) + 1);
  const { bytesRead } = yield* Effect.tryPromise({
    try: () => handle.read(buffer),
    catch: invalid,
  });
  yield* ensure(bytesRead === Number(before.size) && (yield* verify), invalid().message);
  const token = buffer.toString("latin1", 0, bytesRead).replace(/\r?\n$/, "");
  yield* ensure(/^[!-~]+$/.test(token), invalid().message);
  return Redacted.make(token);
}, Effect.scoped);

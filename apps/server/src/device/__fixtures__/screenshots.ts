import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

export const readScreenshotFixture = (name: "small-landscape.png" | "high-dpi-portrait.png") =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFile(`${import.meta.dirname}/${name}`)),
    Effect.map((bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
    Effect.provide(NodeFileSystem.layer),
    Effect.runPromise,
  );

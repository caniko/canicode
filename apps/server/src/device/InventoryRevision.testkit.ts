import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { InventoryRevisionSocket } from "./DeviceService.ts";
import { initializeInventoryRevisions, inventoryRevisionServer } from "./InventoryRevision.ts";

export async function listenForRevisions(directory: string, socket: string) {
  const server = inventoryRevisionServer(directory);
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once("error", reject);
  server.listen(socket, resolve);
  await promise;
  server.off("error", reject);
  return server;
}

export const inventoryRevisionLayer = Layer.effect(
  InventoryRevisionSocket,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "revision-" });
    const socket = `${directory}/host.sock`;
    initializeInventoryRevisions(directory);
    yield* Effect.acquireDisposable(Effect.promise(() => listenForRevisions(directory, socket)));
    return socket;
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
);

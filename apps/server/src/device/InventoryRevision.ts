// Standalone device-host authority. The service manager owns /var/run/canicode-inventory.sock
// and passes the listening Unix socket on fd 3. Only this service account can write its
// persistent state directory. Run `node dist/inventory-revision.mjs init <dir>` once at
// cutover, then `node dist/inventory-revision.mjs serve <dir>`. Never reinitialize on loss.
// @effect-diagnostics-next-line nodeBuiltinImport:off - Exclusive initialization precedes opening the database.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
// @effect-diagnostics-next-line nodeBuiltinImport:off - This executable runs without the Canicode server or Effect runtime.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { isEntrypoint } from "../entrypoint.ts";

// Reserve the upper half of the JSON safe integers, above legacy millisecond counters.
const firstRevision = 2 ** 52;

function databasePath(directory: string) {
  const state = NodeFS.lstatSync(directory);
  if (
    !state.isDirectory() ||
    (process.geteuid && (state.uid !== process.geteuid() || (state.mode & 0o077) !== 0))
  )
    throw new Error("Expected a private inventory authority directory");
  return NodePath.join(directory, "inventory.sqlite");
}

export function initializeInventoryRevisions(directory: string) {
  const file = databasePath(directory);
  NodeFS.closeSync(NodeFS.openSync(file, "wx", 0o600));
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE counter (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL) STRICT;
             INSERT INTO counter VALUES (1, ${firstRevision - 1})`);
  } finally {
    db.close();
  }
}

export function inventoryRevisionServer(directory: string) {
  const file = databasePath(directory);
  if (!NodeFS.lstatSync(file).isFile()) throw new Error("Invalid inventory database");
  const db = new NodeSqlite.DatabaseSync(file);
  db.exec("PRAGMA synchronous=EXTRA; PRAGMA busy_timeout=3000");
  const next = db.prepare(`UPDATE counter SET revision = revision + 1
    WHERE id = 1 AND revision BETWEEN ${firstRevision - 1} AND ${Number.MAX_SAFE_INTEGER - 1}
    RETURNING revision`);
  const server = NodeNet.createServer((socket) => {
    // Drain RETURNING to SQLITE_DONE so the implicit transaction commits before the reply.
    // A disconnected client burns a revision; it must never roll one back.
    socket.on("error", () => socket.destroy());
    const [row] = next.all();
    if (!row) return socket.destroy();
    socket.end(`${row.revision}\n`, () => socket.destroy());
  });
  return server.once("close", () => db.close());
}

if (
  isEntrypoint({
    moduleUrl: import.meta.url,
    entryPath: process.argv[1],
    runtimeMain: import.meta.main,
  })
) {
  const [, , command, directory] = process.argv;
  if (!directory || !NodePath.isAbsolute(directory))
    throw new Error("Expected an absolute state directory");
  if (command === "init") initializeInventoryRevisions(directory);
  else if (command === "serve") inventoryRevisionServer(directory).listen({ fd: 3 });
  else throw new Error("Expected init or serve");
}

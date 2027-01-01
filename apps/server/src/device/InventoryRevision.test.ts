// @effect-diagnostics-next-line nodeBuiltinImport:off - Exercise the actual device-host Node command in independent processes.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Model account replacement separately from private authority state.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolve the host-side SQLite fixture path.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { inventoryRevisionScript } from "./DeviceService.ts";
import { initializeInventoryRevisions, inventoryRevisionServer } from "./InventoryRevision.ts";
import { listenForRevisions } from "./InventoryRevision.testkit.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
let root: string;
let state: string;
let socket: string;

beforeEach(async () => {
  root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "inventory-revision-"));
  state = NodePath.join(root, "authority");
  socket = NodePath.join(root, "host.sock");
  await NodeFSP.mkdir(state, { mode: 0o700 });
  initializeInventoryRevisions(state);
});
afterEach(async () => {
  await NodeFSP.rm(root, { recursive: true, force: true });
});

// Run the same short-lived client as a local or SSH open, with deterministic Unix
// identities and clocks. Nothing in the request should identify the caller.
const script = `
const uid = Number(process.argv[2]);
process.getuid = process.geteuid = () => uid;
require("node:os").userInfo = () => ({ uid, homedir: process.env.HOME });
Date.now = () => Number(process.argv[3]);
${inventoryRevisionScript}`;

async function allocate(uid: number, now = 1000) {
  const home = NodePath.join(root, String(uid));
  await NodeFSP.mkdir(home, { recursive: true });
  const { stdout } = await exec(
    process.execPath,
    ["-e", script, socket, String(uid), String(now)],
    { env: { HOME: home, USERPROFILE: home } },
  );
  const revision = Number(stdout);
  // Fragpipe dc2f9504 decodes a u64 capped at 2^53 - 1.
  expect(Number.isSafeInteger(revision)).toBe(true);
  expect(revision).toBeGreaterThanOrEqual(0);
  expect(stdout).toBe(`${revision}\n`);
  return revision;
}

it.each([1001, 1000])(
  "keeps concurrent clients for modeled UIDs 1000 and %i disjoint at one ms",
  async (uid) => {
    await using _server = await listenForRevisions(state, socket);
    const series = async (account: number) => {
      const revisions: number[] = [];
      for (let i = 0; i < 6; i++) revisions.push(await allocate(account));
      for (let i = 1; i < revisions.length; i++)
        expect(revisions[i]).toBeGreaterThan(revisions[i - 1]!);
      return revisions;
    };
    const [a, b] = await Promise.all([series(1000), series(uid)]);
    expect(new Set([...a, ...b]).size).toBe(12);
  },
);

// Run in a rootless user namespace with subordinate IDs (unshare --map-auto --map-root-user).
// Only the socket and its parent are group-accessible, not the database directory.
it.runIf(process.getuid?.() === 0)("shares one counter across real Unix UIDs", async () => {
  await using _server = await listenForRevisions(state, socket);
  await NodeFSP.chmod(root, 0o710);
  await NodeFSP.chmod(socket, 0o660);
  const series = async (uid: number) => {
    const revisions: number[] = [];
    for (let i = 0; i < 3; i++) {
      const { stdout } = await exec(process.execPath, ["-e", inventoryRevisionScript, socket], {
        cwd: root,
        uid,
        env: {},
      });
      const revision = Number(stdout);
      expect(Number.isSafeInteger(revision)).toBe(true);
      expect(revision).toBeGreaterThanOrEqual(2 ** 52);
      revisions.push(revision);
    }
    return revisions;
  };
  const [a, b] = await Promise.all([series(1000), series(1001)]);
  expect(new Set([...a, ...b]).size).toBe(6);
});

it("advances across account replacement, authority restart and clock rollback", async () => {
  let first: number;
  {
    await using _server = await listenForRevisions(state, socket);
    first = await allocate(1000);
  }
  await NodeFSP.rm(NodePath.join(root, "1000"), { recursive: true });
  expect(() => initializeInventoryRevisions(state)).toThrow();
  await using _restarted = await listenForRevisions(state, socket);
  expect(await allocate(1000, 500)).toBeGreaterThan(first);
});

it("does not fall back to user state when the authority or its database is missing", async () => {
  await expect(
    exec(process.execPath, ["-e", inventoryRevisionScript, socket]),
  ).rejects.toMatchObject({
    stdout: "",
  });
  await NodeFSP.unlink(NodePath.join(state, "inventory.sqlite"));
  expect(() => inventoryRevisionServer(state)).toThrow();
  expect(await NodeFSP.readdir(state)).toEqual([]);
});

it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "refuses a symlink in place of authority state",
  async () => {
    const alias = NodePath.join(root, "alias");
    await NodeFSP.symlink(state, alias);
    expect(() => inventoryRevisionServer(alias)).toThrow("private inventory authority directory");
    const file = NodePath.join(state, "inventory.sqlite");
    const target = NodePath.join(root, "other.sqlite");
    await NodeFSP.rename(file, target);
    await NodeFSP.symlink(target, file);
    expect(() => inventoryRevisionServer(state)).toThrow("Invalid inventory database");
  },
);

it("issues the largest Fragpipe revision once, then fails closed", async () => {
  const db = new NodeSqlite.DatabaseSync(NodePath.join(state, "inventory.sqlite"));
  db.prepare("UPDATE counter SET revision = ?").run(Number.MAX_SAFE_INTEGER - 1);
  db.close();
  await using _server = await listenForRevisions(state, socket);
  expect(await allocate(1000)).toBe(Number.MAX_SAFE_INTEGER);
  const { stdout } = await exec(process.execPath, ["-e", inventoryRevisionScript, socket]);
  expect(stdout).toBe("");
});

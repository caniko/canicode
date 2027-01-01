import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqlite from "node:sqlite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ensureProductHome } from "@t3tools/shared/productHome";
import {
  DEFAULT_HOME_DIRECTORY,
  PRODUCT_HOME_MARKER,
  PRODUCT_ID,
} from "@t3tools/shared/productIdentity";
import { expect, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Command } from "effect/cli";

import { holdServerOwnershipLock } from "../serverOwnership.ts";
import { migrateHomeCommand } from "./migrateHome.ts";

const run = Command.runWith(migrateHomeCommand, { version: "0.0.0" });

const seedSqlite = (dbPath: string, sql?: string) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec(sql ?? "CREATE TABLE IF NOT EXISTS _meta (k TEXT PRIMARY KEY)");
  } finally {
    db.close();
  }
};

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { join } = yield* Path.Path;
  const homeDirectory = yield* fs.makeTempDirectoryScoped();
  const from = join(homeDirectory, "m3");
  const to = join(homeDirectory, "canicode");
  const source = join(from, "userdata");
  yield* fs.makeDirectory(source, { recursive: true });
  seedSqlite(join(source, "statev2.sqlite"));
  const migrate = (args: ReadonlyArray<string>, destination = to) =>
    run(["--from", from, "--to", destination, ...args]).pipe(
      Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
    );
  return { fs, join, homeDirectory, from, source, to, migrate };
});

it.effect("reports a dry run through an existing ancestor without creating a destination", () =>
  Effect.gen(function* () {
    const { fs, join, homeDirectory, from, to } = yield* fixture;
    const alias = join(homeDirectory, "alias");
    yield* fs.symlink(homeDirectory, alias);
    const target = join(to, "nested");
    const output: unknown[][] = [];
    yield* run(["--from", "~/m3", "--dry-run", "--json"]).pipe(
      Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
      Effect.provideService(HostProcess.Environment, {
        CANICODE_HOME: join(alias, "canicode", "nested"),
        M3CODE_BASE_DIR: from,
        T3CODE_HOME: from,
      }),
      Effect.updateService(Console.Console, (console) => ({
        ...console,
        log: (...args: unknown[]) => {
          output.push(args);
        },
      })),
    );
    expect(output).toEqual([
      [
        JSON.stringify({
          from: yield* fs.realPath(from),
          to: join(yield* fs.realPath(homeDirectory), "canicode", "nested"),
          dryRun: true,
          entries: [join("userdata", "statev2.sqlite")],
          skippedLinks: [],
        }),
      ],
    ]);
    expect(yield* fs.exists(target)).toBe(false);
    expect((yield* fs.readDirectory(homeDirectory)).toSorted()).toEqual(["alias", "m3"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("uses the default home instead of either legacy environment variable", () =>
  Effect.gen(function* () {
    const { fs, join, homeDirectory, from } = yield* fixture;
    yield* run(["--from", from]).pipe(
      Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
      Effect.provideService(HostProcess.Environment, { M3CODE_BASE_DIR: from, T3CODE_HOME: from }),
    );
    expect(
      yield* fs.readFile(join(homeDirectory, DEFAULT_HOME_DIRECTORY, "userdata", "statev2.sqlite")),
    ).toEqual(yield* fs.readFile(join(from, "userdata", "statev2.sqlite")));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("refuses a missing or non-directory source, or one without durable state", () =>
  Effect.gen(function* () {
    const { fs, join, homeDirectory, from, source, to } = yield* fixture;
    const file = join(source, "statev2.sqlite");
    const tryFrom = (input: string) =>
      Effect.flip(run(["--from", input, "--to", to, "--dry-run"])).pipe(
        Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
      );
    expect(yield* tryFrom(join(homeDirectory, "missing"))).toMatchObject({ _tag: "UserError" });
    expect(yield* tryFrom(file)).toMatchObject({
      userMessage: expect.stringContaining("not a directory"),
    });
    yield* fs.remove(file);
    expect(yield* tryFrom(from)).toMatchObject({
      userMessage: expect.stringContaining("No recognizable"),
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "publishes durable data including keybindings, themes, and workflows with private permissions",
  () =>
    Effect.gen(function* () {
      const { fs, join, homeDirectory, from, source, to, migrate } = yield* fixture;
      yield* fs.makeDirectory(to);
      const durable = [
        "statev2.sqlite-wal",
        "statev2.sqlite-shm",
        "state.sqlite",
        "state.sqlite-wal",
        "state.sqlite-shm",
        "settings.json",
        "environment-id",
        "keybindings.json",
        "secrets/token",
        "attachments/nested/blob",
        "providers/provider.json",
        "themes/custom.css",
      ];
      const ephemeral = [
        "server.json",
        "server-owner.sqlite",
        "worktrees/file",
        "caches/file",
        "runtime/file",
        "logs/file",
      ];
      for (const dir of [
        "secrets",
        "attachments/nested",
        "providers",
        "themes",
        "worktrees",
        "caches",
        "runtime",
        "logs",
      ]) {
        yield* fs.makeDirectory(join(source, dir), { recursive: true });
      }
      yield* fs.makeDirectory(join(from, "workflows", "team"), { recursive: true });
      yield* fs.writeFileString(join(from, "workflows", "team", "deploy.md"), "workflow");
      for (const name of [...durable, ...ephemeral]) {
        if (name === "state.sqlite") {
          seedSqlite(join(source, name));
        } else {
          yield* fs.writeFileString(
            join(source, name),
            name === "server.json" || name === "server-owner.sqlite" ? "" : name,
          );
        }
      }
      yield* migrate([]);
      const target = join(to, "userdata");
      for (const name of ["statev2.sqlite", ...durable]) {
        const output = join(target, name);
        expect(yield* fs.readFile(output)).toEqual(yield* fs.readFile(join(source, name)));
        expect((yield* fs.stat(output)).mode & 0o777).toBe(0o600);
      }
      expect(yield* fs.readFileString(join(to, "workflows", "team", "deploy.md"))).toBe("workflow");
      expect((yield* fs.stat(join(to, "workflows", "team", "deploy.md"))).mode & 0o777).toBe(0o600);
      for (const name of ephemeral) {
        expect(yield* fs.exists(join(source, name))).toBe(true);
        expect(yield* fs.exists(join(target, name))).toBe(false);
      }
      expect(yield* fs.readFileString(join(to, PRODUCT_HOME_MARKER))).toBe(PRODUCT_ID + "\n");
      expect((yield* fs.stat(join(to, PRODUCT_HOME_MARKER))).mode & 0o777).toBe(0o600);
      for (const directory of [
        to,
        target,
        join(target, "attachments", "nested"),
        join(to, "workflows"),
      ]) {
        expect((yield* fs.stat(directory)).mode & 0o777).toBe(0o700);
      }
      expect(ensureProductHome(to, { homeDirectory })).toBe(to);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "skips known managed provider symlinks while still rejecting unexpected or private links",
  () =>
    Effect.gen(function* () {
      const { fs, join, homeDirectory, source, to, migrate } = yield* fixture;
      const defaultCodex = join(homeDirectory, ".codex");
      const sharedCodex = join(homeDirectory, "custom-codex");
      const sharedGemini = join(homeDirectory, ".gemini");
      yield* fs.makeDirectory(join(defaultCodex, "sessions"), { recursive: true });
      yield* fs.makeDirectory(join(sharedCodex, "sessions"), { recursive: true });
      yield* fs.writeFileString(join(sharedCodex, "state_5.sqlite"), "state");
      yield* fs.writeFileString(join(sharedCodex, "session_index.jsonl"), "{}\n");
      yield* fs.makeDirectory(join(sharedGemini, "config", "skills"), { recursive: true });
      yield* fs.writeFileString(join(sharedGemini, "config", "mcp_config.json"), "{}");
      yield* fs.writeFileString(
        join(source, "settings.json"),
        JSON.stringify({
          providers: { codex: { homePath: "~/stale-legacy-codex" } },
          providerInstances: {
            codex: { driver: "codex", config: { homePath: "" } },
            "codex-work": { driver: "codex", config: {} },
            custom: { driver: "codex", config: { homePath: "~/custom-codex" } },
          },
        }),
      );
      const defaultCodexShadow = join(source, "providers", "codex", "codex", "shadow");
      const workCodexShadow = join(source, "providers", "codex", "codex-work", "shadow");
      const codexShadow = join(source, "providers", "codex", "custom", "shadow");
      const agyProfile = join(source, "providers", "antigravity", "profile-1");
      yield* fs.makeDirectory(defaultCodexShadow, { recursive: true });
      yield* fs.makeDirectory(workCodexShadow, { recursive: true });
      yield* fs.makeDirectory(codexShadow, { recursive: true });
      yield* fs.makeDirectory(join(agyProfile, "config"), { recursive: true });
      yield* fs.symlink(join(defaultCodex, "sessions"), join(defaultCodexShadow, "sessions"));
      yield* fs.symlink(join(defaultCodex, "sessions"), join(workCodexShadow, "sessions"));
      yield* fs.writeFileString(join(codexShadow, "auth.json"), '{"token":"ok"}');
      yield* fs.symlink(join(sharedCodex, "sessions"), join(codexShadow, "sessions"));
      yield* fs.symlink(join(sharedCodex, "state_5.sqlite"), join(codexShadow, "state_5.sqlite"));
      yield* fs.symlink(
        join(sharedCodex, "session_index.jsonl"),
        join(codexShadow, "session_index.jsonl"),
      );
      yield* fs.symlink(
        join(sharedGemini, "config", "skills"),
        join(agyProfile, "config", "skills"),
      );
      yield* fs.symlink(
        join(sharedGemini, "config", "mcp_config.json"),
        join(agyProfile, "config", "mcp_config.json"),
      );

      const output: unknown[][] = [];
      yield* migrate(["--json"]).pipe(
        Effect.updateService(Console.Console, (console) => ({
          ...console,
          log: (...args: unknown[]) => {
            output.push(args);
          },
        })),
      );
      const parsed = JSON.parse(String(output[0]?.[0])) as {
        readonly entries: ReadonlyArray<string>;
        readonly skippedLinks: ReadonlyArray<string>;
      };
      expect(parsed.skippedLinks).toEqual([
        join("userdata", "providers", "antigravity", "profile-1", "config", "mcp_config.json"),
        join("userdata", "providers", "antigravity", "profile-1", "config", "skills"),
        join("userdata", "providers", "codex", "codex", "shadow", "sessions"),
        join("userdata", "providers", "codex", "codex-work", "shadow", "sessions"),
        join("userdata", "providers", "codex", "custom", "shadow", "session_index.jsonl"),
        join("userdata", "providers", "codex", "custom", "shadow", "sessions"),
        join("userdata", "providers", "codex", "custom", "shadow", "state_5.sqlite"),
      ]);
      expect(
        yield* fs.readFileString(
          join(to, "userdata", "providers", "codex", "custom", "shadow", "auth.json"),
        ),
      ).toBe('{"token":"ok"}');
      expect(
        yield* fs.exists(
          join(to, "userdata", "providers", "codex", "custom", "shadow", "sessions"),
        ),
      ).toBe(false);

      // An unrelated symlink pointing outside the configured shared home must be rejected.
      yield* fs.symlink(
        join(sharedGemini, "config", "mcp_config.json"),
        join(codexShadow, "rogue-link"),
      );
      expect(
        yield* Effect.flip(migrate(["--dry-run"], join(homeDirectory, "canicode-2"))),
      ).toMatchObject({
        _tag: "UserError",
        userMessage: expect.stringMatching(/linked or unexpected/),
      });
      yield* fs.remove(join(codexShadow, "rogue-link"));

      // A symlinked private Codex auth file must still be rejected even if pointing into sharedCodex.
      yield* fs.remove(join(codexShadow, "auth.json"));
      yield* fs.symlink(join(sharedCodex, "auth.json"), join(codexShadow, "auth.json"));
      expect(
        yield* Effect.flip(migrate(["--dry-run"], join(homeDirectory, "canicode-2"))),
      ).toMatchObject({
        _tag: "UserError",
        userMessage: expect.stringMatching(/linked or unexpected/),
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "refuses cutover when managed projects, worktrees, or unreadable DBs remain inside source",
  () =>
    Effect.gen(function* () {
      const { fs, join, homeDirectory, from, source, to, migrate } = yield* fixture;
      const managedProject = join(from, "projects", "demo-app");
      yield* fs.makeDirectory(managedProject, { recursive: true });
      expect(yield* Effect.flip(migrate(["--dry-run"]))).toMatchObject({
        _tag: "UserError",
        userMessage: expect.stringContaining(yield* fs.realPath(managedProject)),
      });
      yield* fs.remove(join(from, "projects"), { recursive: true });

      // Active worktree directory under <from>/worktrees must refuse cutover.
      const activeWorktree = join(from, "worktrees", "repo-feature");
      yield* fs.makeDirectory(activeWorktree, { recursive: true });
      expect(yield* Effect.flip(migrate(["--dry-run"]))).toMatchObject({
        _tag: "UserError",
        userMessage: expect.stringContaining(yield* fs.realPath(activeWorktree)),
      });
      yield* fs.remove(join(from, "worktrees"), { recursive: true });

      // Active v2 thread worktree (even via a final symlink alias outside source) must refuse cutover.
      const hiddenWorkspace = join(from, "custom-workspace");
      const externalAlias = join(homeDirectory, "external-alias");
      const trackedInside = join(from, "tracked-extra");
      yield* fs.makeDirectory(hiddenWorkspace, { recursive: true });
      yield* fs.makeDirectory(trackedInside, { recursive: true });
      yield* fs.symlink(hiddenWorkspace, externalAlias);
      const dbPath = join(source, "statev2.sqlite");
      yield* fs.remove(dbPath);
      seedSqlite(
        dbPath,
        `
        CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, tracked_folders_json TEXT NOT NULL DEFAULT '[]', deleted_at TEXT);
        CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, deleted_at TEXT);
        INSERT INTO projection_projects (project_id, workspace_root, tracked_folders_json, deleted_at)
        VALUES ('p-ext', '${join(homeDirectory, "external-repo")}', '${JSON.stringify([{ path: trackedInside }])}', NULL);
        INSERT INTO orchestration_v2_projection_threads (thread_id, payload_json, deleted_at)
        VALUES ('t1', '${JSON.stringify({ worktreePath: externalAlias })}', NULL);
      `,
      );
      const dbError = yield* Effect.flip(migrate(["--dry-run"]));
      expect(dbError).toMatchObject({
        _tag: "UserError",
        userMessage: expect.stringContaining(externalAlias),
      });
      expect(dbError).toMatchObject({
        _tag: "UserError",
        userMessage: expect.stringContaining(trackedInside),
      });

      // Malformed v2 thread payload_json (syntax error or non-object JSON such as []) must fail closed.
      for (const badPayload of ["{not-json", "[]"]) {
        yield* fs.remove(dbPath);
        seedSqlite(
          dbPath,
          `
          CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, deleted_at TEXT);
          INSERT INTO orchestration_v2_projection_threads (thread_id, payload_json, deleted_at)
          VALUES ('t-bad', '${badPayload}', NULL);
        `,
        );
        expect(yield* Effect.flip(migrate(["--dry-run"]))).toMatchObject({
          _tag: "UserError",
          userMessage: expect.stringContaining("Unable to inspect"),
        });
      }

      // Legacy state.sqlite-only root must also be inspected.
      yield* fs.remove(dbPath);
      seedSqlite(
        join(source, "state.sqlite"),
        `
        CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT);
        INSERT INTO projection_projects (project_id, workspace_root, deleted_at)
        VALUES ('p1', '${join(from, "scratch", "notes")}', NULL);
      `,
      );
      expect(yield* Effect.flip(migrate(["--dry-run"]))).toMatchObject({
        _tag: "UserError",
        userMessage: expect.stringContaining(join(from, "scratch", "notes")),
      });

      // Corrupt/unreadable SQLite database must fail closed.
      yield* fs.writeFileString(join(source, "state.sqlite"), "not-a-sqlite-db");
      expect(yield* Effect.flip(migrate(["--dry-run"]))).toMatchObject({
        _tag: "UserError",
        userMessage: expect.stringContaining("Unable to inspect"),
      });
      expect(yield* fs.exists(to)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("refuses ownership locks and live PIDs on both sides, including development state", () =>
  Effect.gen(function* () {
    const { fs, join, from, to, migrate } = yield* fixture;
    for (const base of [from, to]) {
      for (const name of ["userdata", "dev"]) {
        const stateDir = join(base, name);
        yield* fs.makeDirectory(stateDir, { recursive: true });
        const runtime = join(stateDir, "server.json");
        const locked = yield* Effect.scoped(
          holdServerOwnershipLock(runtime).pipe(Effect.andThen(migrate([])), Effect.flip),
        );
        expect(locked).toMatchObject({
          _tag: "UserError",
          userMessage: expect.stringContaining("Stop the running server first"),
        });
        yield* fs.writeFileString(
          runtime,
          JSON.stringify({
            version: 1,
            pid: process.pid,
            port: 3773,
            origin: "http://localhost:3773",
            startedAt: "2026-01-01",
          }),
        );
        expect(yield* Effect.flip(migrate(["--dry-run"]))).toMatchObject({
          _tag: "UserError",
          userMessage: expect.stringContaining("Stop the running server first"),
        });
        yield* fs.remove(runtime);
      }
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "does not overwrite marked homes, overlap source or upstream state, or copy linked files",
  () =>
    Effect.gen(function* () {
      const { fs, join, homeDirectory, from, source, to, migrate } = yield* fixture;
      const marked = join(homeDirectory, "marked");
      ensureProductHome(marked, { claim: true, homeDirectory });
      for (const [destination, message] of [
        [marked, "empty directory"],
        [from, "overlap"],
        [join(from, "child"), "overlap"],
        [homeDirectory, "overlap"],
        [join(homeDirectory, ".t3", "other"), "upstream"],
      ] as const) {
        expect(yield* Effect.flip(migrate(["--dry-run"], destination))).toMatchObject({
          _tag: "UserError",
          userMessage: expect.stringContaining(message),
        });
      }
      yield* fs.makeDirectory(join(source, "attachments"));
      const linked = join(source, "attachments", "linked");
      const database = join(source, "statev2.sqlite");
      for (const link of [fs.symlink, fs.link]) {
        yield* link(database, linked);
        expect(yield* Effect.flip(migrate([]))).toMatchObject({
          _tag: "UserError",
          userMessage: expect.stringMatching(/linked or unexpected/),
        });
        expect(yield* fs.exists(to)).toBe(false);
        yield* fs.remove(linked);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

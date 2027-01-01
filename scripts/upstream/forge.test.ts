import { assert, it } from "@effect/vitest";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { testCase } from "./fixtures.ts";
import { checks, checksStatus, url } from "./forge.ts";

const matrix = Schema.Struct({
  include: Schema.Array(Schema.Struct({ installable: Schema.String })),
});
const build = Schema.Struct({ name: Schema.String, strategy: Schema.Struct({ matrix }) });
const decodeWorkflow = Schema.decodeEffect(
  fromYaml(Schema.Struct({ jobs: Schema.Struct({ build }) })),
);

it("requires the five protected checks and every formatting job emitted by the Nix matrix", () =>
  testCase(({ fs }) =>
    Effect.gen(function* () {
      const yaml = yield* fs.readFileString(
        `${import.meta.dirname}/../../.github/workflows/nix-builds.yaml`,
      );
      const { jobs } = yield* decodeWorkflow(yaml);
      const formatting = jobs.build.strategy.matrix.include
        .filter(({ installable }) => installable.endsWith(".formatting"))
        .map(({ installable }) =>
          jobs.build.name.replace("${{ matrix.installable }}", installable),
        );
      const required = [
        "guardrails",
        "TypeScript verification",
        "Agent context budget",
        "Native sidecar (arm64)",
        "Native sidecar (x64)",
        ...formatting,
      ];
      assert.sameMembers(checks, required);
      const items = required.map((name, id) => ({
        name,
        id,
        head_sha: "head",
        status: "completed",
        conclusion: "success",
        app: { id: 15368 },
        html_url: url,
      }));
      assert.equal(yield* checksStatus(items, "head", false), "passed");
      for (const item of items) {
        const rest = items.filter((other) => other !== item);
        assert.equal(yield* checksStatus(rest, "head", false), "waiting", item.name);
        const substitutes = [rest[0]!, { ...item, head_sha: "old" }, { ...item, app: { id: 1 } }];
        assert.equal(
          yield* checksStatus([...rest, ...substitutes], "head", false),
          "waiting",
          item.name,
        );
        for (const conclusion of ["failure", "cancelled"]) {
          const runs = [...rest, { ...item, conclusion }];
          assert.equal(yield* checksStatus(runs, "head", false), "failed", item.name);
        }
      }
      const running = { ...items[0]!, status: "in_progress", conclusion: null };
      const failed = { ...items[1]!, conclusion: "failure" };
      assert.equal(yield* checksStatus([running, failed], "head", false), "waiting");
      assert.equal(yield* checksStatus([failed, running], "head", false), "failed");
    }),
  ));

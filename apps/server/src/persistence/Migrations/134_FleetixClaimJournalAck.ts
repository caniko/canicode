import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { restoreTaskOnlyFleetixClaims } from "../ThreadRetention.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(fleetix_claim_journal)`;
  if (!columns.some(({ name }) => name === "hub_acknowledged")) {
    yield* sql`ALTER TABLE fleetix_claim_journal ADD COLUMN hub_acknowledged INTEGER NOT NULL DEFAULT 0`;
  }
  yield* sql`ALTER TABLE fleetix_claim_journal ADD COLUMN release_attempted INTEGER NOT NULL DEFAULT 0`;
  yield* restoreTaskOnlyFleetixClaims(sql);
});

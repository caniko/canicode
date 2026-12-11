import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE fleetix_claim_journal (
      claim_id TEXT PRIMARY KEY NOT NULL,
      parent_thread_id TEXT NOT NULL,
      host TEXT NOT NULL CHECK (host IN ('atlas', 'nomad')),
      holder TEXT NOT NULL,
      confirmed_stopped INTEGER NOT NULL DEFAULT 0,
      hub_acknowledged INTEGER NOT NULL DEFAULT 0
    )
  `;
});

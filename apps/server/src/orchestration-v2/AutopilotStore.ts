import {
  AutopilotSnapshot,
  RunId,
  type CommandId,
  type MessageId,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { deadlineMillis, occupied } from "./Autopilot.ts";

// Only the snapshot crosses the wire. The binding is fixed at enrollment, not on resume.
const Shift = Schema.Struct({
  snapshot: AutopilotSnapshot,
  digest: Schema.String,
  bindings: Schema.Array(
    Schema.NullOr(
      Schema.Struct({
        baseline: Schema.NullOr(RunId),
        workspace: Schema.String,
        identity: Schema.String,
        lastAdmission: Schema.Int,
      }),
    ),
  ),
});
export type Shift = typeof Shift.Type;
export type StoredShift = Shift & { readonly revision: number };
const json = Schema.fromJsonString(Shift);
const decode = Schema.decodeEffect(json);
const encode = Schema.encodeEffect(json);

export const load = Effect.fn("Autopilot.load")(function* (sql: SqlClient.SqlClient) {
  const [row] = yield* sql<{ revision: number; payload_json: string }>`
    SELECT revision, payload_json FROM autopilot_shift WHERE slot = 1
  `;
  if (!row) return null;
  return { revision: row.revision, ...(yield* decode(row.payload_json)) };
});

export const save = Effect.fn("Autopilot.save")(function* (
  sql: SqlClient.SqlClient,
  revision: number,
  { snapshot, digest, bindings }: Shift,
) {
  const payload = yield* encode({ snapshot, digest, bindings });
  const rows =
    revision === 0
      ? yield* sql`INSERT INTO autopilot_shift (slot, revision, payload_json)
          VALUES (1, 1, ${payload}) ON CONFLICT(slot) DO NOTHING RETURNING revision`
      : yield* sql`UPDATE autopilot_shift SET revision = revision + 1, payload_json = ${payload}
          WHERE slot = 1 AND revision = ${revision} RETURNING revision`;
  return rows.length === 1;
});

export interface Admission {
  readonly commandId: CommandId;
  readonly messageId: MessageId;
  readonly threadId: ThreadId;
  readonly expectedRunId: RunId | null;
  readonly sequence: number;
  readonly shiftId: string;
  readonly revision: number;
  readonly recheck: Effect.Effect<boolean>;
}

// Never infer ownership from a message or its client-controlled command ID.
export const AutopilotAdmission = Context.Reference<Admission | undefined>(
  "t3/orchestration-v2/AutopilotAdmission",
  { defaultValue: () => undefined },
);

export function nextMember({ snapshot, bindings }: Shift): number {
  const busy = new Set<string>();
  let used = 0;
  for (const [i, member] of snapshot.members.entries()) {
    if (!occupied(member)) continue;
    if (++used >= snapshot.concurrency) return -1;
    const binding = bindings[i];
    if (!binding) return -1;
    busy.add(binding.workspace);
  }
  let selected = -1;
  let turns = Infinity;
  let order = Infinity;
  for (const [i, member] of snapshot.members.entries()) {
    const binding = bindings[i];
    if (!binding || member.status !== "ready" || busy.has(binding.workspace)) continue;
    if (member.turns < turns || (member.turns === turns && binding.lastAdmission < order)) {
      selected = i;
      turns = member.turns;
      order = binding.lastAdmission;
    }
  }
  return selected;
}

/** Runs inside the same writer transaction as the command receipt, events and provider outbox. */
export const claim = Effect.fn("Autopilot.claim")(function* (
  sql: SqlClient.SqlClient,
  admission: Admission,
  events: readonly OrchestrationV2DomainEvent[],
) {
  const created = events.filter((event) => event.type === "run.created");
  const run = created[0]?.payload;
  if (
    created.length !== 1 ||
    !run ||
    run.threadId !== admission.threadId ||
    run.autopilotShiftId !== admission.shiftId ||
    run.status !== "starting" ||
    run.userMessageId !== admission.messageId
  )
    return false;
  const shift = yield* load(sql);
  if (!shift || shift.revision !== admission.revision) return false;
  const { snapshot, bindings } = shift;
  if (
    snapshot.shiftId !== admission.shiftId ||
    snapshot.status !== "running" ||
    !(deadlineMillis(snapshot.deadline) > (yield* Clock.currentTimeMillis))
  )
    return false;
  const index = nextMember(shift);
  const member = snapshot.members[index];
  const binding = bindings[index];
  if (
    !member ||
    !binding ||
    member.threadId !== admission.threadId ||
    (member.runId ?? binding.baseline) !== admission.expectedRunId
  )
    return false;
  return yield* save(sql, shift.revision, {
    digest: shift.digest,
    snapshot: {
      ...snapshot,
      members: snapshot.members.with(index, {
        ...member,
        status: "running",
        runId: run.id,
        turns: member.turns + 1,
      }),
    },
    bindings: bindings.with(index, { ...binding, lastAdmission: shift.revision }),
  });
});

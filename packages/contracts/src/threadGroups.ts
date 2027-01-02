import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ThreadGroupId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ThreadGroupTitle = TrimmedNonEmptyString.check(
  Schema.isMaxLength(120),
  Schema.makeFilter((value) =>
    /[\p{Cc}]/u.test(value) ? "A thread group title must be a single line of text." : true,
  ),
);
export type ThreadGroupTitle = typeof ThreadGroupTitle.Type;

export const OrchestrationV2ThreadGroup = Schema.Struct({
  id: ThreadGroupId,
  title: Schema.NullOr(ThreadGroupTitle),
});
export type OrchestrationV2ThreadGroup = typeof OrchestrationV2ThreadGroup.Type;

/** Group read back from storage or a peer. Lenient so a later rule never fails a whole thread. */
export const StoredThreadGroup = Schema.NullOr(
  Schema.Struct({
    id: ThreadGroupId,
    title: Schema.NullOr(Schema.String).pipe(Schema.catchDecoding(() => Effect.succeedSome(null))),
  }),
).pipe(Schema.catchDecoding(() => Effect.succeedSome(null)));

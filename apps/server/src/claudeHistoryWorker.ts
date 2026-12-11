import {
  forkSession,
  getSessionMessages,
  getSubagentMessages,
} from "@anthropic-ai/claude-agent-sdk";
import * as Schema from "effect/Schema";

// Bundled import.meta.main is always true; imports must have no side effects.
const decodeHistoryOptions = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      dir: Schema.optionalKey(Schema.String),
      agentId: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Number),
      includeSystemMessages: Schema.optionalKey(Schema.Boolean),
      upToMessageId: Schema.optionalKey(Schema.String),
    }),
  ),
);

export async function runClaudeHistoryWorker(
  method: string | undefined,
  sessionId: string | undefined,
  rawOptions: string | undefined,
): Promise<void> {
  const options = decodeHistoryOptions(rawOptions ?? "{}");
  if (!sessionId) throw new Error("Claude history session id is required.");
  const result =
    method === "getSessionMessages"
      ? await getSessionMessages(sessionId, options)
      : method === "getSubagentMessages"
        ? await (() => {
            if (!options.agentId) {
              throw new Error("Claude history agent id is required.");
            }
            return getSubagentMessages(sessionId, options.agentId, {
              ...(options.dir === undefined ? {} : { dir: options.dir }),
              ...(options.limit === undefined ? {} : { limit: options.limit }),
            });
          })()
        : method === "getSubagentModel"
          ? await (async () => {
              if (!options.agentId) {
                throw new Error("Claude history agent id is required.");
              }
              const messages = await getSubagentMessages(
                sessionId,
                options.agentId,
                options.dir === undefined ? {} : { dir: options.dir },
              );
              for (let index = messages.length - 1; index >= 0; index -= 1) {
                const entry = messages[index];
                if (entry?.type !== "assistant") continue;
                const message = entry.message;
                if (typeof message === "object" && message !== null) {
                  const model = Reflect.get(message, "model");
                  if (typeof model === "string" && model.trim().length > 0) {
                    return model.trim();
                  }
                }
              }
              return null;
            })()
          : method === "forkSession"
            ? await forkSession(sessionId, options).then(async (forked) => {
                const headMessageId = await getSessionMessages(forked.sessionId, options)
                  .then((messages) => messages.at(-1)?.uuid)
                  .catch(() => undefined);
                return headMessageId === undefined ? forked : { ...forked, headMessageId };
              })
            : (() => {
                throw new Error("Unknown Claude history operation.");
              })();
  process.stdout.write(JSON.stringify(result));
}

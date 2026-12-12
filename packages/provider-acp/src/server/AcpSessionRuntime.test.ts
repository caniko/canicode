import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";

const agent = String.raw`
const { createInterface } = require('node:readline');
const [effort, drift] = process.argv.slice(1);
const sessionId = 'test-session';
const option = (id, category, currentValue, values) => ({
  type: 'select', id, category, name: id, currentValue,
  options: values.map(value => ({ value, name: value })),
});
const config = (state) => [
  ...(state === 'legacy' ? [] : [option('model', 'model', state === 'model' ? 'other' : 'chosen', ['chosen', 'other'])]),
  ...(state === 'missing' ? [] : [option(effort, 'thought_level', state === 'effort' ? 'low' : 'high', state === 'unlisted' ? ['low'] : ['low', 'high'])]),
  { type: 'boolean', id: 'fast', name: 'Fast', currentValue: state !== 'fast' },
];
const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
let changed = false;
let finishDispatch;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  switch (method) {
    case 'initialize':
      send({ id, result: { protocolVersion: 1 } });
      break;
    case 'session/new':
      send({ id, result: { sessionId, configOptions: config(drift === 'legacy' ? 'legacy' : 'exact') } });
      break;
    case '_test/drift':
      send({
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: config(drift) } },
      });
      send({ id, result: {} });
      break;
    case 'session/set_model':
      send({ id, result: {} });
      break;
    case 'session/set_config_option':
      if (drift === 'concurrent') {
        changed = true;
        send({ id, result: { configOptions: config('effort') } });
        finishDispatch?.();
        break;
      }
      send({ id, result: { configOptions: config(drift) } });
      break;
    case 'session/prompt':
    case '_session/steering': {
      const result = method === 'session/prompt' ? { stopReason: 'end_turn' } : { outcome: 'injected' };
      if (drift !== 'concurrent') {
        send({ id, result });
      } else if (changed) {
        send({ id, error: { code: -32602, message: 'Dispatch arrived after config changed' } });
      } else {
        finishDispatch = () => send({ id, result });
      }
      break;
    }
    default:
      send({ id, error: { code: -32601, message: 'Unexpected method: ' + method } });
  }
});
`;

it.live(
  "C3-01 C3-03 C3-04 negotiate operations, authenticate by method and cancel the tracked prompt",
  () =>
    Effect.gen(function* () {
      const endpoint = String.raw`
      let authenticated = false, active;
      const reply = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:'2.0', id, result})+'\n');
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const {id,method,params} = JSON.parse(line);
        switch (method) {
          case 'initialize': return reply(id, {protocolVersion:1,agentInfo:{name:'fixture',version:'2.1.3'},
            agentCapabilities:{loadSession:false,promptCapabilities:{image:true,audio:false}},
            authMethods:[{id:'stored',name:'Existing account'}]});
          case 'authenticate':
            authenticated = params.methodId === 'stored' && !!process.env.TEST_AGENT_ACCOUNT;
            return reply(id, {});
          case 'session/new':
            if (!authenticated) throw Error('missing authentication');
            return reply(id, {sessionId:'tracked'});
          case 'session/prompt':
            if (line.includes(process.env.TEST_AGENT_ACCOUNT)) throw Error('credential in prompt');
            active=id;
            break;
          case 'session/cancel':
            if (params.sessionId !== 'tracked' || active === undefined) throw Error('wrong session');
            return reply(active, {stopReason:'cancelled'});
        }
      });`;
      const requests: string[] = [];
      const runtime = yield* AcpSessionRuntime.make({
        spawn: {
          command: process.execPath,
          args: ["--input-type=commonjs", "-e", endpoint],
          env: { TEST_AGENT_ACCOUNT: "fixture-account" },
        },
        cwd: process.cwd(),
        clientInfo: { name: "contract", version: "1.1" },
        authenticateEagerly: true,
        authMethodId: "stored",
        cancelBehavior: "wait-for-prompt",
        requestLogger: (request) =>
          Effect.sync(() => {
            requests.push(JSON.stringify(request));
          }),
      });
      const { initializeResult, sessionId } = yield* runtime.start();
      assert.equal(initializeResult.agentInfo?.version, "2.1.3");
      assert.equal(initializeResult.agentCapabilities?.loadSession, false);
      assert.equal(initializeResult.agentCapabilities?.promptCapabilities?.image, true);
      assert.equal(initializeResult.agentCapabilities?.promptCapabilities?.audio, false);
      assert.equal(sessionId, "tracked");
      yield* runtime.getEvents().pipe(
        Stream.runForEach((event) =>
          event._tag === "EventStreamBarrier"
            ? Deferred.succeed(event.acknowledge, undefined)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      const dispatched = yield* Deferred.make<void>();
      const response = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "read" }] }, { dispatched })
        .pipe(Effect.forkChild);
      yield* Deferred.await(dispatched);
      yield* runtime.cancel;
      assert.equal((yield* Fiber.join(response)).stopReason, "cancelled");
      assert.ok(requests.some((entry) => entry.includes("authenticate")));
      assert.ok(requests.every((entry) => !entry.includes("fixture-account")));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live.each([
  { effort: "thought_level", drift: "legacy", dispatch: "prompt", missing: "model" },
  { effort: "thought_level", drift: "model", dispatch: "/compact", missing: "model" },
  { effort: "thought_level", drift: "effort", dispatch: "/compact", missing: "thought_level" },
  { effort: "thinking", drift: "missing", dispatch: "prompt", missing: "thinking" },
  { effort: "thinking", drift: "unlisted", dispatch: "steer", missing: "thinking" },
  { effort: "thinking", drift: "fast", dispatch: "steer", missing: "fast" },
  { effort: "thinking", drift: "exact", dispatch: "steer", missing: undefined },
] as const)(
  "checks the live $effort selection before $dispatch ($drift)",
  ({ effort, drift, dispatch, missing }) =>
    Effect.gen(function* () {
      const sent: string[] = [];
      const runtime = yield* AcpSessionRuntime.make({
        spawn: {
          command: process.execPath,
          args: ["--input-type=commonjs", "-e", agent, effort, drift],
        },
        cwd: process.cwd(),
        clientInfo: { name: "exact-selection-test", version: "0.0.0" },
        requestLogger: ({ method, status }) =>
          Effect.sync(() => {
            if (
              status === "started" &&
              (method === "session/prompt" || method === "_session/steering")
            ) {
              sent.push(method);
            }
          }),
      });
      const { sessionId } = yield* runtime.start();
      const strict = {
        requiredSelection: {
          model: "chosen",
          options: [
            { id: effort, value: "high" },
            { id: "fast", value: true },
          ],
        },
      };
      const prompt = [{ type: "text" as const, text: dispatch }];
      if (drift === "legacy") {
        yield* runtime.setSessionModel("chosen");
      } else {
        assert.equal((yield* runtime.prompt({ prompt }, strict)).stopReason, "end_turn");
        if (drift === "effort") {
          yield* runtime.request("_test/drift", {});
          yield* runtime.configOptionChanges.pipe(
            Stream.filter((options) =>
              options.some((option) => option.id === effort && option.currentValue === "low"),
            ),
            Stream.runHead,
          );
        } else {
          yield* runtime.setConfigOption(effort, "high", { resendCurrentValue: true });
        }
        sent.length = 0;
      }
      if (dispatch === "steer") {
        const request = runtime.request("_session/steering", { sessionId, prompt }, strict);
        if (missing === undefined) {
          assert.deepEqual(yield* request, { outcome: "injected" });
          assert.deepEqual(sent, ["_session/steering"]);
          return;
        }
        const error = yield* request.pipe(Effect.asVoid, Effect.flip);
        assert.include(error.message, missing);
      } else {
        const error = yield* runtime.prompt({ prompt }, strict).pipe(Effect.flip);
        assert.include(error.message, missing!);
      }
      assert.deepEqual(sent, []);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live.each(["session/prompt", "_session/steering"] as const)(
  "queues strict %s before a concurrent config write without waiting for the dispatch response",
  (method) =>
    Effect.gen(function* () {
      const dispatchLogging = yield* Deferred.make<void>();
      const releaseLogging = yield* Deferred.make<void>();
      const configLogging = yield* Deferred.make<void>();
      const runtime = yield* AcpSessionRuntime.make({
        spawn: {
          command: process.execPath,
          args: ["--input-type=commonjs", "-e", agent, "thinking", "concurrent"],
        },
        cwd: process.cwd(),
        clientInfo: { name: "exact-selection-test", version: "0.0.0" },
        requestLogger: (event) => {
          if (event.status !== "started") return Effect.void;
          if (event.method === method) {
            return Deferred.succeed(dispatchLogging, undefined).pipe(
              Effect.andThen(Deferred.await(releaseLogging)),
            );
          }
          return event.method === "session/set_config_option"
            ? Deferred.succeed(configLogging, undefined).pipe(Effect.asVoid)
            : Effect.void;
        },
      });
      const { sessionId } = yield* runtime.start();
      const prompt = [{ type: "text" as const, text: "hello" }];
      const strict = {
        requiredSelection: {
          model: "chosen",
          options: [{ id: "thinking", value: "high" }],
        },
      };
      const dispatch = yield* (
        method === "session/prompt"
          ? runtime.prompt({ prompt }, strict)
          : runtime.request(method, { sessionId, prompt }, strict)
      ).pipe(Effect.forkChild);
      yield* Deferred.await(dispatchLogging);
      const write = yield* runtime
        .setConfigOption("thinking", "low")
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.isFalse(yield* Deferred.isDone(configLogging));
      yield* Deferred.succeed(releaseLogging, undefined);
      const updated = yield* Fiber.join(write);
      assert.equal(
        updated.configOptions.find((option) => option.id === "thinking")?.currentValue,
        "low",
      );
      assert.deepEqual(
        yield* Fiber.join(dispatch),
        method === "session/prompt" ? { stopReason: "end_turn" } : { outcome: "injected" },
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["non-strict", "strict"] as const)(
  "can cancel a %s prompt whose transport enqueue stalls",
  (selection) =>
    Effect.gen(function* () {
      const enqueueStalled = yield* Deferred.make<void>();
      const releaseEnqueue = yield* Deferred.make<void>();
      const runtime = yield* AcpSessionRuntime.make({
        spawn: {
          command: process.execPath,
          args: ["--input-type=commonjs", "-e", agent, "thinking", "exact"],
        },
        cwd: process.cwd(),
        clientInfo: { name: "cancel-enqueue-test", version: "0.0.0" },
        interruptPromptOnCancel: false,
        cancelTimeout: "1 second",
        requestLogger: ({ method, status }) =>
          method === "session/prompt" && status === "started"
            ? Deferred.succeed(enqueueStalled, undefined).pipe(
                Effect.andThen(Deferred.await(releaseEnqueue)),
              )
            : Effect.void,
      });
      yield* runtime.start();
      const prompt = yield* runtime
        .prompt(
          { prompt: [{ type: "text", text: "hello" }] },
          selection === "strict"
            ? { requiredSelection: { model: "chosen", options: [] } }
            : undefined,
        )
        .pipe(Effect.forkChild);
      const cancellation = yield* Effect.gen(function* () {
        yield* Deferred.await(enqueueStalled);
        const cancel = yield* runtime.cancel.pipe(Effect.forkChild({ startImmediately: true }));
        assert.isUndefined(cancel.pollUnsafe());
        yield* TestClock.adjust("1 second");
        return cancel.pollUnsafe();
      }).pipe(Effect.ensuring(Deferred.succeed(releaseEnqueue, undefined)));
      assert.equal(cancellation?._tag, "Success");
      yield* Fiber.join(prompt);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

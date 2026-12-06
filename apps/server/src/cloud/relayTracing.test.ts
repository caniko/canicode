import { assert, it } from "@effect/vitest";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { allowedFor, layerNoop } from "./relayTracing.ts";

it.effect("disables relay tracing even if telemetry is explicitly enabled", () =>
  Effect.gen(function* () {
    assert.isFalse(allowedFor({ T3CODE_TELEMETRY_ENABLED: "true" }, undefined));
    const tracer = yield* RelayTracing.RelayClientTracer;
    assert.isTrue(Option.isNone(tracer));
  }).pipe(Effect.provide(layerNoop)),
);

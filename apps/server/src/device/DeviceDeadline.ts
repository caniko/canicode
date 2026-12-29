import * as Effect from "effect/Effect";

/** A native callback owns its deadline until receipt, exit or revocation. */
export function deviceDeadline(milliseconds: number, expire: () => void) {
  const timer = Effect.runFork(
    Effect.sleep(Math.max(0, milliseconds)).pipe(Effect.andThen(Effect.sync(expire))),
  );
  return () => timer.interruptUnsafe();
}

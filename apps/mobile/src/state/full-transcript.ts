import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { mobilePreferencesAtom } from "./preferences";
import { serverEnvironment } from "./server";

const localFullTranscript = Atom.make(
  (get) => AsyncResult.getOrElse(get(mobilePreferencesAtom), () => null)?.fullTranscript === true,
);

const environmentFullTranscript = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const result = get(serverEnvironment.clientSettingsLive({ environmentId, input: {} }));
    const snapshot = AsyncResult.getOrElse(result, () => null);
    return snapshot?.seeded ? snapshot.settings.fullTranscript : get(localFullTranscript);
  }),
);

export function useFullTranscript(environmentId?: EnvironmentId): boolean {
  return useAtomValue(
    environmentId === undefined ? localFullTranscript : environmentFullTranscript(environmentId),
  );
}

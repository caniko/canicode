import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  type AuthSessionState,
  BANKED_RESET_ISSUER,
  type EnvironmentId,
  type OperatorRequestAnswerInput,
  type OperatorRequestListPendingResult,
  sessionGrantsScope,
} from "@t3tools/contracts";
import { type AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

interface Prompt {
  readonly title: string;
  readonly message: string;
  readonly approve: string;
  readonly decline: string;
}

interface Offer extends Prompt {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly requestId: string;
  readonly expiresAt: number;
}

export type BankedResetChoice = "use-one" | "not-now" | null;

export interface BankedResetHost {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly presentations: Atom.Atom<
    ReadonlyMap<
      EnvironmentId,
      {
        readonly connection: { readonly phase: string };
        readonly entry: { readonly target: { readonly label: string } };
      }
    >
  >;
  readonly currentState: () => string | null;
  readonly onStateChange: (listener: (state: string) => void) => () => void;
  readonly ask: (prompt: Prompt) => Promise<BankedResetChoice>;
  readonly onFailure: () => void;
}

interface ResetRequests {
  readonly session: (id: EnvironmentId) => Atom.Atom<AuthSessionState | null>;
  readonly pending: (
    id: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OperatorRequestListPendingResult, unknown>>;
  readonly answer: (id: EnvironmentId, input: OperatorRequestAnswerInput) => Promise<boolean>;
}

export function watchBankedResetPrompts(host: BankedResetHost, requests: ResetRequests) {
  const { registry } = host;
  const active = Atom.make(host.currentState() === "active");
  const offers = Atom.make((get) => {
    const pending: Offer[] = [];
    if (!get(active)) return pending;
    for (const [environmentId, { connection, entry }] of get(host.presentations)) {
      if (connection.phase !== "connected") continue;
      const session = get(requests.session(environmentId));
      if (
        !session ||
        !sessionGrantsScope(session, AuthProvidersManageScope) ||
        !sessionGrantsScope(session, AuthOrchestrationReadScope) ||
        !sessionGrantsScope(session, AuthOrchestrationOperateScope)
      ) {
        continue;
      }
      const result = get(requests.pending(environmentId));
      if (result._tag !== "Success") continue;
      for (const request of result.value.requests) {
        if (
          request.issuerNamespace !== BANKED_RESET_ISSUER ||
          request.kind !== "custom" ||
          request.threadId !== undefined ||
          request.status !== "pending" ||
          !request.expiresAt
        ) {
          continue;
        }
        const actions = request.surfaces?.inlineForm?.quickActions;
        const approve = actions?.find((action) => action.id === "use-one");
        const decline = actions?.find((action) => action.id === "not-now");
        if (!approve || !decline) continue;
        pending.push({
          key: JSON.stringify([environmentId, request.requestId]),
          environmentId,
          requestId: request.requestId,
          expiresAt: Date.parse(request.expiresAt),
          title: request.title,
          message: [entry.target.label, request.reason].filter(Boolean).join("\n\n"),
          approve: approve.label,
          decline: decline.label,
        });
      }
    }
    return pending;
  });

  // Native alerts share one slot. Read the next offer from the latest snapshot, not a stale queue.
  const shown = new Map<string, number>();
  let disposed = false;
  let presenting = false;
  async function present() {
    if (presenting) return;
    presenting = true;
    try {
      for (;;) {
        if (disposed) return;
        // @effect-diagnostics-next-line globalDate:off - A native alert can outlive the consent window.
        const time = Date.now();
        for (const [key, expiresAt] of shown) if (expiresAt <= time) shown.delete(key);
        const offer = registry
          .get(offers)
          .find(({ key, expiresAt }) => expiresAt > time && !shown.has(key));
        if (!offer) return;
        shown.set(offer.key, offer.expiresAt);
        const actionId = await host.ask(offer);
        if (disposed) return;
        if (!actionId || !registry.get(offers).some(({ key }) => key === offer.key)) continue;
        // @effect-diagnostics-next-line globalDate:off - Check again after the user responds.
        if (offer.expiresAt <= Date.now()) continue;
        const answered = await requests.answer(offer.environmentId, {
          requestId: offer.requestId,
          actionId,
          status: actionId === "use-one" ? "submitted" : "declined",
          decidedVia: "inline",
        });
        if (!answered && !disposed) {
          host.onFailure();
          return;
        }
      }
    } finally {
      presenting = false;
    }
  }
  const stop = registry.subscribe(offers, () => void present(), { immediate: true });
  const stopState = host.onStateChange((state) => registry.set(active, state === "active"));
  return () => {
    disposed = true;
    stopState();
    stop();
  };
}

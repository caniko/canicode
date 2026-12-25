import {
  type AuthSessionState,
  BANKED_RESET_ISSUER,
  EnvironmentId,
  type OperatorRequestRecord,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  type BankedResetChoice,
  type BankedResetHost,
  watchBankedResetPrompts,
} from "./bankedResetPrompts.ts";

const id = EnvironmentId.make("phone-host");
const connected = { connection: { phase: "connected" }, entry: { target: { label: "Home" } } };
const manager: AuthSessionState = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "t3_session",
  },
  permissions: ["providers:manage", "orchestration:read", "orchestration:operate"],
};
const request: OperatorRequestRecord = {
  requestId: "reset-one",
  issuerNamespace: BANKED_RESET_ISSUER,
  title: "Use one banked Codex reset?",
  reason: "The weekly limit blocks all chats.",
  privilege: "user",
  kind: "custom",
  status: "pending",
  waitPolicy: { mode: "sync", onTimeout: "cancel" },
  createdAt: "2026-03-01T00:00:00.000Z",
  updatedAt: "2026-03-01T00:00:00.000Z",
  expiresAt: "2026-03-01T00:03:00.000Z",
  surfaces: {
    inlineForm: {
      quickActions: [
        { id: "use-one", label: "Use one reset" },
        { id: "not-now", label: "Not now" },
      ],
    },
  },
};

function setup(initial: OperatorRequestRecord[] = [request], state = "active") {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(request.createdAt));
  const registry = AtomRegistry.make();
  const hosts = Atom.make(new Map([[id, connected]]));
  const session = Atom.make(manager);
  const pending = Atom.make(AsyncResult.success({ requests: initial }));
  const first = Promise.withResolvers<BankedResetChoice>();
  const ask = vi
    .fn<BankedResetHost["ask"]>()
    .mockResolvedValue("not-now")
    .mockReturnValueOnce(first.promise);
  const answer = vi.fn(async () => true);
  const onFailure = vi.fn();
  let changeState: (state: string) => void;
  const stop = watchBankedResetPrompts(
    {
      registry,
      presentations: hosts,
      currentState: () => state,
      onStateChange: (listener) => {
        changeState = listener;
        return vi.fn();
      },
      ask,
      onFailure,
    },
    { session: () => session, pending: () => pending, answer },
  );
  onTestFinished(() => {
    stop();
    registry.dispose();
    clock.mockRestore();
  });
  return {
    ask,
    answer,
    onFailure,
    clock,
    stop,
    changeState: (next: string) => changeState(next),
    setSession: (value: AuthSessionState) => registry.set(session, value),
    setHosts: (ids: EnvironmentId[]) =>
      registry.set(hosts, new Map(ids.map((key) => [key, connected]))),
    refresh: (requests: OperatorRequestRecord[]) =>
      registry.set(pending, AsyncResult.success({ requests })),
    respond: async (choice: BankedResetChoice) => {
      first.resolve(choice);
      await first.promise;
    },
  };
}

it("shows one app-wide alert despite refreshes and posts only the selected global answer", async () => {
  const inbox = setup([
    { ...request, issuerNamespace: "other", requestId: "ordinary" },
    { ...request, threadId: ThreadId.make("thread"), requestId: "chat" },
    { ...request, status: "declined", requestId: "answered" },
    { ...request, expiresAt: request.createdAt, requestId: "expired" },
    request,
  ]);
  expect(inbox.ask).toHaveBeenCalledWith(
    expect.objectContaining({
      title: request.title,
      message: `Home\n\n${request.reason}`,
      approve: "Use one reset",
      decline: "Not now",
    }),
  );
  inbox.refresh([request]);
  await inbox.respond("use-one");
  inbox.refresh([request]);
  expect(inbox.ask).toHaveBeenCalledTimes(1);
  expect(inbox.answer.mock.calls).toEqual([
    [
      id,
      {
        requestId: request.requestId,
        actionId: "use-one",
        status: "submitted",
        decidedVia: "inline",
      },
    ],
  ]);
});

it("serializes hosts, keeping a decline local to its request and allowing the next event", async () => {
  const inbox = setup();
  const other = EnvironmentId.make("second-host");
  inbox.setHosts([id, other]);
  expect(inbox.ask).toHaveBeenCalledTimes(1);
  await inbox.respond("not-now");
  await vi.waitFor(() => expect(inbox.answer).toHaveBeenCalledTimes(2));
  const decline = {
    requestId: request.requestId,
    actionId: "not-now",
    status: "declined",
    decidedVia: "inline",
  };
  expect(inbox.answer.mock.calls).toEqual([
    [id, decline],
    [other, decline],
  ]);
  inbox.setHosts([id]);
  inbox.refresh([{ ...request, requestId: "new-window" }]);
  await vi.waitFor(() =>
    expect(inbox.answer).toHaveBeenLastCalledWith(id, { ...decline, requestId: "new-window" }),
  );
});

it("only alerts in the foreground with provider and orchestration permissions", async () => {
  const inbox = setup([request], "background");
  expect(inbox.ask).not.toHaveBeenCalled();
  inbox.setSession({ ...manager, permissions: ["orchestration:operate", "orchestration:read"] });
  inbox.changeState("active");
  expect(inbox.ask).not.toHaveBeenCalled();
  inbox.setSession({ ...manager, permissions: ["providers:manage", "orchestration:read"] });
  expect(inbox.ask).not.toHaveBeenCalled();
  inbox.setSession(manager);
  expect(inbox.ask).toHaveBeenCalledTimes(1);
  await inbox.respond(null);
  inbox.refresh([request]);
  expect(inbox.answer).not.toHaveBeenCalled();
  expect(inbox.ask).toHaveBeenCalledTimes(1);
});

it.each(["answered elsewhere", "expired", "disconnected", "revoked", "disposed"])(
  "ignores a stale tap: %s",
  async (reason) => {
    const inbox = setup();
    expect(inbox.ask).toHaveBeenCalledTimes(1);
    if (reason === "answered elsewhere") inbox.refresh([]);
    if (reason === "expired") inbox.clock.mockReturnValue(Date.parse(request.expiresAt!));
    if (reason === "disconnected") inbox.setHosts([]);
    if (reason === "revoked") inbox.setSession({ ...manager, permissions: [] });
    if (reason === "disposed") inbox.stop();
    await inbox.respond("use-one");
    expect(inbox.answer).not.toHaveBeenCalled();
  },
);

it("never replays an approval after a failed submit", async () => {
  const inbox = setup();
  inbox.answer.mockResolvedValue(false);
  await inbox.respond("use-one");
  await vi.waitFor(() => expect(inbox.onFailure).toHaveBeenCalledTimes(1));
  inbox.refresh([request]);
  expect(inbox.ask).toHaveBeenCalledTimes(1);
  expect(inbox.answer).toHaveBeenCalledTimes(1);
});

import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { disableWebPush, enableWebPush, isWebPushActive } from "./webPush";

const rpc = vi.hoisted(() => ({
  run: vi.fn(),
  publicKey: Symbol("public key"),
  subscribe: Symbol("subscribe"),
  unsubscribe: Symbol("unsubscribe"),
}));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: rpc.run,
}));
vi.mock("./state/webPush", () => ({
  webPushGetPublicKey: rpc.publicKey,
  webPushSubscribe: rpc.subscribe,
  webPushUnsubscribe: rpc.unsubscribe,
}));

const environmentId = EnvironmentId.make("local-environment");
const endpoint = "https://push.example.invalid/subscription";

afterEach(() => {
  vi.unstubAllGlobals();
  rpc.run.mockReset();
});

it("rotates a stale browser key, registers the new endpoint, and removes it when disabled", async () => {
  const stale = {
    options: { applicationServerKey: Uint8Array.of(9).buffer },
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
  const current = {
    endpoint,
    toJSON: () => ({ endpoint, keys: { p256dh: "public", auth: "auth" } }),
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
  const pushManager = {
    getSubscription: vi.fn().mockResolvedValueOnce(stale).mockResolvedValueOnce(current),
    subscribe: vi.fn().mockResolvedValue(current),
  };
  vi.stubGlobal("navigator", {
    serviceWorker: {
      register: vi.fn().mockResolvedValue(undefined),
      ready: Promise.resolve({ pushManager }),
      getRegistration: vi.fn().mockResolvedValue({ pushManager }),
    },
  });
  rpc.run.mockImplementation(async (_registry, operation: symbol) => ({
    _tag: "Success",
    value: operation === rpc.publicKey ? { publicKey: "AQID" } : undefined,
  }));

  await expect(enableWebPush(environmentId)).resolves.toBeNull();
  expect(isWebPushActive()).toBe(true);
  expect(stale.unsubscribe).toHaveBeenCalledOnce();
  expect(pushManager.subscribe).toHaveBeenCalledWith({
    userVisibleOnly: true,
    applicationServerKey: Uint8Array.of(1, 2, 3),
  });
  expect(rpc.run).toHaveBeenCalledWith(
    expect.anything(),
    rpc.subscribe,
    { environmentId, input: { endpoint, keys: { p256dh: "public", auth: "auth" } } },
    { reportFailure: false },
  );

  await disableWebPush(environmentId);
  expect(isWebPushActive()).toBe(false);
  expect(current.unsubscribe).toHaveBeenCalledOnce();
  expect(rpc.run).toHaveBeenCalledWith(
    expect.anything(),
    rpc.unsubscribe,
    { environmentId, input: { endpoint } },
    { reportFailure: false },
  );
});

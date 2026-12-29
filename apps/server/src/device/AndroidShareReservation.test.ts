import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  makeAndroidShareReservations,
  type AndroidShareRequest,
  type HoldMobileLease,
} from "./AndroidShareReservation.ts";
import { identifyPhysicalDevice, identifyPhysicalDevices } from "./PhysicalDeviceIdentity.ts";

const hardware = "USB-71a";
const usb = {
  transport: "usb" as const,
  transportId: 1,
  serial: hardware,
  state: "device",
  model: "Pixel 8",
  abi: "arm64-v8a",
  locked: false,
  busy: false,
  properties: { transportId: 1, "ro.serialno": hardware },
};
const wifi = {
  ...usb,
  transport: "wifi" as const,
  transportId: 2,
  serial: "192.0.2.1:5555",
  properties: { transportId: 2, "ro.boot.serialno": hardware },
};
const other = {
  ...usb,
  serial: "USB-71b",
  transportId: 3,
  properties: { transportId: 3, "ro.serialno": "USB-71b" },
};

describe("physical Android identity", () => {
  it("keeps USB and wireless routes under one opaque, transport-independent lease key", () => {
    const id = identifyPhysicalDevice(usb)!;
    expect(id.hardwareId).toMatch(/^[a-f0-9]{64}$/);
    expect(id.resourceId).toBe(`android:hw:${id.hardwareId}`);
    expect(identifyPhysicalDevice(wifi)).toEqual(id);
    const phones = identifyPhysicalDevices([wifi, usb]);
    expect(phones).toEqual({ complete: true, devices: [{ ...id, usb: 1, wifi: 2 }] });
    expect(JSON.stringify(phones)).not.toMatch(/USB-71a|192\.0\.2|Pixel/);
  });

  it("does not collapse two phones of the same model", () => {
    const { devices } = identifyPhysicalDevices([usb, other]);
    expect(new Set(devices.map((phone) => phone.resourceId)).size).toBe(2);
  });

  it.each([
    { properties: null },
    { properties: { transportId: 1 } },
    { properties: { transportId: 2, "ro.serialno": hardware } },
    { properties: { ...usb.properties, "ro.boot.serialno": other.serial } },
    { properties: { ...usb.properties, "ro.kernel.qemu": "1" } },
    { serial: "unknown", properties: { transportId: 1, "ro.serialno": "unknown" } },
    { serial: "Pixel_8", properties: { transportId: 1, "ro.serialno": "Pixel_8" } },
    { serial: other.serial },
    { state: "unauthorized" },
  ])("omits unverified transport %# and marks discovery incomplete", (change) => {
    expect(identifyPhysicalDevices([{ ...usb, ...change }])).toEqual({
      complete: false,
      devices: [],
    });
  });

  it("rejects ambiguous routes and conflicting views instead of choosing the first", () => {
    for (const conflict of [
      { ...wifi, busy: true },
      { ...wifi, model: "Different" },
      { ...wifi, transportId: usb.transportId },
      { ...wifi, serial: usb.serial },
    ]) {
      expect(() => identifyPhysicalDevices([usb, conflict])).toThrow("identity_conflict");
    }
    const alias = {
      ...wifi,
      serial: "192.0.2.2:5555",
      transportId: 3,
      properties: { ...wifi.properties, transportId: 3 },
    };
    expect(() => identifyPhysicalDevices([wifi, alias])).toThrow("identity_conflict");
  });
});

const policy = {
  enabled: true,
  peerId: "phone",
  phoneAddress: "10.20.1.3",
  projectRoot: "/project/allowed",
  sessionDurationSeconds: 1800,
};
const target = { deviceId: policy.peerId, threadId: "owner", reservationId: "generation" };
const share = { ...policy, reservationId: target.reservationId };
const adbEndpoint = { host: "127.0.0.1", port: 12345, serial: "127.0.0.1:12345" };
const relay = { ...wifi, serial: adbEndpoint.serial };
const rows = [usb, wifi, other].map((route) => ({
  ...identifyPhysicalDevice(route)!,
  platform: "android",
  kind: "physical",
  busy: false,
  blockers: [] as string[],
}));
const blocked = { busy: true, blockers: ["reservation_unreconciled"] };

const now = Date.UTC(2026, 0, 1);

function fixture() {
  const events: string[] = [];
  const lost = new AbortController();
  const revoked = new AbortController();
  const expiresAt = "2026-01-01T00:10:00.000Z";
  const hold: HoldMobileLease = async (resourceId) => {
    events.push(`hold ${resourceId}`);
    return {
      resourceId,
      lost: lost.signal,
      release: async () => {
        events.push("unlock");
      },
    };
  };
  const request: AndroidShareRequest<string> = {
    policy,
    session: {
      deviceId: policy.peerId,
      peerIp: policy.phoneAddress,
      proofKeyThumbprint: "private-proof",
      expiresAt,
      adbEndpoint,
      readPhone: async () => relay,
    },
    target: { ...target, projectRoot: policy.projectRoot },
    offer: { ...target, claimExpiresAt: "2026-01-01T00:00:30.000Z" },
    revoked: revoked.signal,
    claim: async () => {
      events.push("claim");
      return { ...target, expiresAt };
    },
    use: async () => {
      events.push("use");
      return "done";
    },
    cleanup: async (_, reason) => {
      events.push(reason);
    },
  };
  return { ...makeAndroidShareReservations(hold), hold, request, lost, revoked, events };
}

describe("Android Share reservations", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now });
    return () => {
      vi.useRealTimers();
    };
  });
  it("excludes both routes before use and through awaited cleanup, even after policy removal", async () => {
    const { withReservation, reconcile, request, events } = fixture();
    const entered = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    const drain = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<string>();
    const session = withReservation({
      ...request,
      use: async () => {
        entered.resolve();
        return finish.promise;
      },
      cleanup: async (_, reason) => {
        events.push(reason);
        closing.resolve();
        await drain.promise;
      },
    });
    expect(reconcile(rows, [share])).toMatchObject([blocked, blocked, blocked]);
    await entered.promise;
    const matched = { busy: true, blockers: ["android_share_reserved"] };
    const inventory = reconcile(rows, [share]);
    expect(inventory).toMatchObject([matched, matched, rows[2]]);
    expect(JSON.stringify(inventory)).not.toMatch(/10\.20|127\.0|private|USB-|generation|allowed/);
    expect(reconcile(rows.slice(2), [share])).toMatchObject([blocked]);
    expect(reconcile(rows, [{ ...share, reservationId: "stale" }])).toMatchObject([
      blocked,
      blocked,
      blocked,
    ]);
    await expect(withReservation(request)).rejects.toThrow("device_busy");
    finish.resolve("done");
    await closing.promise;
    expect(events).toEqual([`hold ${rows[0]!.resourceId}`, "claim", "released"]);
    expect(reconcile(rows, [])).toMatchObject([matched, matched, rows[2]]);
    drain.resolve();
    await expect(session).resolves.toBe("done");
    expect(events.at(-1)).toBe("unlock");
    expect(reconcile(rows, []).map((row) => row.busy)).toEqual([false, false, false]);
  });

  it("fails closed if a second route rewrites both identity fields despite a valid USB match", async () => {
    const { request, withReservation, reconcile } = fixture();
    const wireless = rows[1]!;
    const result = await withReservation({
      ...request,
      use: async () =>
        [wireless.hardwareId.toUpperCase(), rows[2]!.hardwareId].map((hardwareId) => {
          const altered = { ...wireless, hardwareId, resourceId: `android:hw:${hardwareId}` };
          return reconcile([rows[0]!, altered, rows[2]!], [share]);
        }),
    });
    for (const inventory of result) {
      expect(inventory).toMatchObject([blocked, blocked, blocked]);
    }
  });

  it("fails closed for an enabled share without a binding, preserving blockers and virtual rows", () => {
    const { reconcile } = fixture();
    const emulator = {
      platform: "android",
      kind: "emulator",
      resourceId: "avd:lab:a",
      busy: false,
      blockers: [],
    };
    const locked = { ...rows[2]!, blockers: ["locked"] };
    const input = [...rows, locked, emulator];
    const result = reconcile(input, [share]);
    expect(result).toMatchObject([
      blocked,
      blocked,
      blocked,
      { busy: true, blockers: ["locked", "reservation_unreconciled"] },
      emulator,
    ]);
    expect(reconcile(result, [share])).toEqual(result);
    expect(reconcile(input, [{ ...share, enabled: false }])).toEqual(input);
  });

  it("rejects a foreign owner, project, generation, expired offer or mismatched peer before leasing", async () => {
    const { withReservation, request, events } = fixture();
    for (const change of [
      { target: { ...request.target, threadId: "other" } },
      { target: { ...request.target, projectRoot: "/other" } },
      { target: { ...request.target, reservationId: "old" } },
      { offer: { ...request.offer, claimExpiresAt: "1970-01-01T00:00:00.000Z" } },
      { session: { ...request.session, peerIp: "10.20.1.4" } },
      { session: { ...request.session, readPhone: async () => wifi } },
    ]) {
      await expect(withReservation({ ...request, ...change })).rejects.toThrow(
        /unavailable|reservation_unreconciled/,
      );
    }
    expect(events).toEqual([]);
  });

  it("does not use, release or requeue a different generation returned by claim", async () => {
    const { request, withReservation, events } = fixture();
    const session = withReservation({
      ...request,
      claim: async () => ({
        ...target,
        reservationId: "replacement",
        expiresAt: request.session.expiresAt,
      }),
    });
    await expect(session).rejects.toThrow("unavailable");
    expect(events).toEqual([`hold ${rows[0]!.resourceId}`, "unlock"]);
  });

  it("cleans up a matching claim even if revoked before claim returns", async () => {
    const { request, withReservation, events, revoked } = fixture();
    const session = withReservation({
      ...request,
      claim: async () => {
        revoked.abort();
        return { ...target, expiresAt: request.session.expiresAt };
      },
    });
    await expect(session).rejects.toThrow("device_disconnected");
    expect(events).toEqual([`hold ${rows[0]!.resourceId}`, "interrupted", "unlock"]);
  });

  it("never claims on contention or a changed phone under lease", async () => {
    const { withReservation, request, events } = fixture();
    const busy = makeAndroidShareReservations(async () => null);
    await expect(busy.withReservation(request)).rejects.toThrow("device_busy");
    let reads = 0;
    const readPhone = async () =>
      ++reads === 1
        ? relay
        : { ...relay, properties: { transportId: 2, "ro.serialno": other.serial } };
    await expect(
      withReservation({ ...request, session: { ...request.session, readPhone } }),
    ).rejects.toThrow("reservation_unreconciled");
    expect(events).toEqual([`hold ${rows[0]!.resourceId}`, "unlock"]);
  });

  it("does not propagate ADB diagnostics or accept a receipt for another device", async () => {
    const { request, withReservation, events, hold } = fixture();
    const readPhone = async () => {
      throw new Error(`adb -s ${hardware} via ${policy.phoneAddress}`);
    };
    await expect(
      withReservation({ ...request, session: { ...request.session, readPhone } }),
    ).rejects.toThrow(/^unavailable$/);
    const wrong = makeAndroidShareReservations(() => hold(rows[2]!.resourceId));
    await expect(wrong.withReservation(request)).rejects.toThrow("unavailable");
    expect(events).toEqual([`hold ${rows[2]!.resourceId}`, "unlock"]);
  });

  it.each(["lost", "revoked"] as const)(
    "invalidates late results on %s and cleans up before unlock",
    async (reason) => {
      const f = fixture();
      const session = f.withReservation({
        ...f.request,
        use: async (_, signal) => {
          f[reason].abort();
          f.events.push(signal.aborted ? "aborted" : "live");
          return "late";
        },
      });
      await expect(session).rejects.toThrow("device_disconnected");
      expect(f.events.slice(1)).toEqual(["claim", "aborted", "interrupted", "unlock"]);
    },
  );

  it("aborts a running owner at the claim deadline", async () => {
    const { request, withReservation, events } = fixture();
    const session = withReservation({
      ...request,
      claim: async () => ({ ...target, expiresAt: "2026-01-01T00:00:00.100Z" }),
      use: async (_, signal) => {
        vi.advanceTimersByTime(100);
        events.push(signal.aborted ? "expired" : "live");
        return "late";
      },
    });
    await expect(session).rejects.toThrow("device_disconnected");
    expect(events.slice(1)).toEqual(["expired", "interrupted", "unlock"]);
  });

  it("retains the lock after cleanup failure until the same generation completes cleanup", async () => {
    const { withReservation, retryCleanup, reconcile, request, events } = fixture();
    let attempts = 0;
    const session = withReservation({
      ...request,
      cleanup: async () => {
        if (++attempts === 1) throw new Error(`private: ${hardware}`);
        events.push("clean");
      },
    });
    await expect(session).rejects.toThrow(/^cleanup_required$/);
    await expect(retryCleanup({ ...share, reservationId: "old" })).rejects.toThrow("unavailable");
    expect(reconcile(rows, [])[0]?.busy).toBe(true);
    expect(events).not.toContain("unlock");
    await retryCleanup(share);
    expect(events.slice(-2)).toEqual(["clean", "unlock"]);
    expect(reconcile(rows, [])[0]?.busy).toBe(false);
  });
});

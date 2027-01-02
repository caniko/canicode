import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import contractSnapshot from "../contract-snapshot.v0.1.14.json" with { type: "json" };
import * as AndroidShare from "./androidShare.ts";
import {
  ANDROID_SHARE_AUTO_RENEWAL_ALLOWED,
  ANDROID_SHARE_CLAIM_TIMEOUT_SECONDS,
  ANDROID_SHARE_DEFAULT_SESSION_DURATION_SECONDS,
  ANDROID_SHARE_ELIGIBILITY_BLOCKER_MESSAGES,
  ANDROID_SHARE_ELIGIBILITY_BLOCKERS,
  ANDROID_SHARE_LIFECYCLE_STATES,
  ANDROID_SHARE_WRONG_ORIGIN_ACTION_LABEL,
  AndroidShareAdvertisedState,
  AndroidShareEligibilityBlocker,
  AndroidShareLifecycleState,
  AndroidSharePolicySchema,
  AndroidShareSanitizedReason,
  DeviceToolCancelWaitInput,
  DeviceToolCancelWaitResult,
  DeviceToolWaitInput,
  DeviceToolWaitResult,
} from "./androidShare.ts";
import { DeviceServiceState } from "./device.ts";

const decodePolicy = Schema.decodeUnknownSync(AndroidSharePolicySchema);
const decodePolicyJson = Schema.decodeUnknownSync(Schema.fromJsonString(AndroidSharePolicySchema));
const encodePolicy = Schema.encodeSync(AndroidSharePolicySchema);
const decodeLifecycle = Schema.decodeUnknownSync(AndroidShareLifecycleState);
const decodeBlocker = Schema.decodeUnknownSync(AndroidShareEligibilityBlocker);
const decodeSanitizedReason = Schema.decodeUnknownSync(AndroidShareSanitizedReason);
const decodeAdvertisedState = Schema.decodeUnknownSync(AndroidShareAdvertisedState);
const decodeWaitInput = Schema.decodeUnknownSync(DeviceToolWaitInput);
const decodeWaitResult = Schema.decodeUnknownSync(DeviceToolWaitResult);
const decodeCancelWaitInput = Schema.decodeUnknownSync(DeviceToolCancelWaitInput);
const decodeCancelWaitResult = Schema.decodeUnknownSync(DeviceToolCancelWaitResult);
const encodeDeviceState = Schema.encodeSync(DeviceServiceState);
const decodeDeviceState = Schema.decodeUnknownSync(DeviceServiceState);

const VALID_POLICY_BASE = {
  peerId: "can-phone",
  phoneAddress: "10.42.7.3",
  proxyAddress: "10.42.7.1",
  serverAddress: "10.42.7.2",
  origin: "https://server.vpn.example.org",
  projectRoot: "/srv/fixture/canix/projects/owned/sample",
  projectLabel: "Veyr",
  model: "Pixel 10 Pro XL",
} as const;

const VALID_POLICY_SUMMARY = {
  origin: VALID_POLICY_BASE.origin,
  projectLabel: VALID_POLICY_BASE.projectLabel,
  model: VALID_POLICY_BASE.model,
  enabled: true,
  disabledReason: null,
  sessionDurationSeconds: 1_800,
} as const;

describe("AndroidSharePolicySchema", () => {
  it("parses a valid policy and defaults sessionDurationSeconds to 1800s without auto-renewal", () => {
    const parsed = decodePolicy(VALID_POLICY_BASE);
    expect(parsed).toEqual({
      ...VALID_POLICY_BASE,
      sessionDurationSeconds: ANDROID_SHARE_DEFAULT_SESSION_DURATION_SECONDS,
    });
    expect(parsed.sessionDurationSeconds).toBe(1_800);
    expect(ANDROID_SHARE_AUTO_RENEWAL_ALLOWED).toBe(false);
    expect(ANDROID_SHARE_CLAIM_TIMEOUT_SECONDS).toBe(90);

    const parsedUndefinedDuration = decodePolicy({
      ...VALID_POLICY_BASE,
      sessionDurationSeconds: undefined,
    });
    expect(parsedUndefinedDuration.sessionDurationSeconds).toBe(1_800);

    const roundTrip = decodePolicy(encodePolicy(parsed));
    expect(roundTrip).toEqual(parsed);
  });

  it("accepts explicit bounded sessionDurationSeconds and canonical ULA IPv6 addresses", () => {
    const parsed = decodePolicy({
      ...VALID_POLICY_BASE,
      phoneAddress: "fd12:3456::3",
      proxyAddress: "fd12:3456::1",
      serverAddress: "fd12:3456::2",
      sessionDurationSeconds: 900,
    });
    expect(parsed.sessionDurationSeconds).toBe(900);
    expect(parsed.phoneAddress).toBe("fd12:3456::3");
  });

  it("rejects unknown/excess policy keys by default without extra parse options", () => {
    expect(() => decodePolicy({ ...VALID_POLICY_BASE, autoRenew: true })).toThrow();
    expect(() => decodePolicy({ ...VALID_POLICY_BASE, sessionDuration: 60 })).toThrow();
    expect(() => decodePolicy({ ...VALID_POLICY_BASE, autoRenew: undefined })).toThrow();
    expect(() =>
      decodePolicyJson(JSON.stringify({ ...VALID_POLICY_BASE, sessionDuration: 60 })),
    ).toThrow();
    expect(decodePolicyJson(JSON.stringify(VALID_POLICY_BASE)).sessionDurationSeconds).toBe(1_800);
  });

  it.each([
    ["blank peerId", { peerId: "   " }],
    ["peerId with slash", { peerId: "can/phone" }],
    ["peerId with leading hyphen", { peerId: "-can-phone" }],
    ["phoneAddress with CIDR", { phoneAddress: "10.42.7.3/32" }],
    ["phoneAddress with port", { phoneAddress: "10.42.7.3:5555" }],
    ["phoneAddress with leading zero", { phoneAddress: "010.42.7.3" }],
    ["phoneAddress octet > 255", { phoneAddress: "10.42.7.256" }],
    ["unspecified phoneAddress", { phoneAddress: "0.0.0.0" }],
    ["loopback phoneAddress", { phoneAddress: "127.0.0.1" }],
    ["link-local phoneAddress", { phoneAddress: "169.254.1.2" }],
    ["multicast phoneAddress", { phoneAddress: "224.0.0.1" }],
    ["broadcast phoneAddress", { phoneAddress: "255.255.255.255" }],
    ["loopback IPv6 phoneAddress", { phoneAddress: "::1" }],
    ["IPv4-mapped IPv6 phoneAddress", { phoneAddress: "::ffff:10.42.7.3" }],
    ["uppercase IPv6 phoneAddress", { phoneAddress: "FD12:3456::3" }],
    ["phoneAddress equals proxyAddress", { phoneAddress: "10.42.7.1" }],
    ["phoneAddress equals serverAddress", { phoneAddress: "10.42.7.2" }],
    [
      "IPv6 phoneAddress equals expanded proxyAddress",
      {
        phoneAddress: "fd12:3456::1",
        proxyAddress: "fd12:3456:0:0:0:0:0:1",
        serverAddress: "fd12:3456::2",
      },
    ],
    ["plain http origin", { origin: "http://server.vpn.example.org" }],
    ["origin with trailing slash", { origin: "https://server.vpn.example.org/" }],
    ["origin with path", { origin: "https://server.vpn.example.org/api" }],
    ["origin with query", { origin: "https://server.vpn.example.org?x=1" }],
    ["origin with fragment", { origin: "https://server.vpn.example.org#top" }],
    ["origin with credentials", { origin: "https://user:pass@server.vpn.example.org" }],
    ["origin with default port", { origin: "https://server.vpn.example.org:443" }],
    ["localhost origin", { origin: "https://localhost:3794" }],
    ["loopback IP origin", { origin: "https://127.0.0.1:3794" }],
    ["IPv4-mapped IPv6 loopback origin", { origin: "https://[::ffff:7f00:1]" }],
    ["IPv6 link-local origin", { origin: "https://[fe80::1]" }],
    ["IPv4 link-local origin", { origin: "https://169.254.169.254" }],
    ["IPv4 multicast origin", { origin: "https://224.0.0.1" }],
    ["relative projectRoot", { projectRoot: "projects/owned/sample" }],
    ["root-only projectRoot", { projectRoot: "/" }],
    ["trailing slash projectRoot", { projectRoot: "/srv/fixture/sample/" }],
    ["double slash projectRoot", { projectRoot: "/data//sample" }],
    ["traversal projectRoot", { projectRoot: "/data/local/../sample" }],
    ["dot segment projectRoot", { projectRoot: "/data/./sample" }],
    ["control char in projectRoot", { projectRoot: "/data/sample\n" }],
    ["blank projectLabel", { projectLabel: "   " }],
    ["control char in model", { model: "Pixel\x0010" }],
    ["zero sessionDurationSeconds", { sessionDurationSeconds: 0 }],
    ["negative sessionDurationSeconds", { sessionDurationSeconds: -60 }],
    ["below-minimum sessionDurationSeconds", { sessionDurationSeconds: 59 }],
    ["above-maximum sessionDurationSeconds", { sessionDurationSeconds: 3_601 }],
    ["non-integer sessionDurationSeconds", { sessionDurationSeconds: 1_800.5 }],
    ["string sessionDurationSeconds", { sessionDurationSeconds: "1800" }],
  ])("rejects malformed policy (%s)", (_label, override) => {
    expect(() => decodePolicy({ ...VALID_POLICY_BASE, ...override })).toThrow();
  });
});

describe("AndroidShareLifecycleState & AndroidShareEligibilityBlocker", () => {
  it("accepts all frozen lifecycle states and rejects unknown states", () => {
    expect(ANDROID_SHARE_LIFECYCLE_STATES).toEqual([
      "not_sharing",
      "pairing",
      "ready",
      "reserved",
      "in_use",
      "released",
      "interrupted",
      "cleanup_required",
    ]);
    for (const state of ANDROID_SHARE_LIFECYCLE_STATES) {
      expect(decodeLifecycle(state)).toBe(state);
    }
    expect(() => decodeLifecycle("active")).toThrow();
    expect(() => decodeLifecycle("")).toThrow();
  });

  it("covers all required eligibility blockers with sanitized messages", () => {
    expect(ANDROID_SHARE_ELIGIBILITY_BLOCKERS).toHaveLength(18);
    for (const blocker of ANDROID_SHARE_ELIGIBILITY_BLOCKERS) {
      expect(decodeBlocker(blocker)).toBe(blocker);
      const message = ANDROID_SHARE_ELIGIBILITY_BLOCKER_MESSAGES[blocker];
      expect(decodeSanitizedReason(message)).toBe(message);
    }
    expect(ANDROID_SHARE_ELIGIBILITY_BLOCKER_MESSAGES.wrong_https_origin).toContain(
      ANDROID_SHARE_WRONG_ORIGIN_ACTION_LABEL,
    );
    expect(() => decodeBlocker("wifi_slow")).toThrow();
    for (const safeReason of [
      "Connect via wg-home",
      "Device support and agent device access must both be enabled.",
      "Android SDK Platform-Tools 30 or later are required.",
      "Wi-Fi/VPN mismatch; session ends at 23:30.",
    ]) {
      expect(decodeSanitizedReason(safeReason)).toBe(safeReason);
    }
  });
});

describe("AndroidShareAdvertisedState", () => {
  it("parses valid states across the full lifecycle", () => {
    const notSharing = decodeAdvertisedState({
      deviceId: "pixel-10-pro-xl",
      policy: {
        ...VALID_POLICY_SUMMARY,
        enabled: false,
        disabledReason: "Connect via wg-home",
      },
      lifecycleState: "not_sharing",
      eligibilityBlockers: ["wrong_https_origin", "session_ungranted"],
      activeSessionExpiresAt: null,
      owner: null,
      reservation: null,
      queue: [],
      updatedAt: "2026-12-25T23:00:00Z",
    });
    expect(notSharing.lifecycleState).toBe("not_sharing");

    const ready = decodeAdvertisedState({
      deviceId: "pixel-10-pro-xl",
      policy: VALID_POLICY_SUMMARY,
      lifecycleState: "ready",
      eligibilityBlockers: [],
      activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      owner: null,
      reservation: null,
      queue: [],
      updatedAt: "2026-12-25T23:00:00Z",
    });
    expect(ready.lifecycleState).toBe("ready");

    const reserved = decodeAdvertisedState({
      deviceId: "pixel-10-pro-xl",
      policy: VALID_POLICY_SUMMARY,
      lifecycleState: "reserved",
      eligibilityBlockers: [],
      activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      owner: { threadId: "thread-2", threadLabel: "MQ-04 drain" },
      reservation: null,
      queue: [
        {
          threadId: "thread-2",
          threadLabel: "MQ-04 drain",
          position: 1,
          requestedAt: "2026-12-25T23:05:00Z",
          claimExpiresAt: "2026-12-25T23:06:30Z",
        },
        {
          threadId: "thread-3",
          threadLabel: null,
          position: 2,
          requestedAt: "2026-12-25T23:05:30Z",
          claimExpiresAt: null,
        },
      ],
      updatedAt: "2026-12-25T23:05:00Z",
    });
    expect(reserved.queue[0]?.claimExpiresAt).toBe("2026-12-25T23:06:30Z");

    const inUse = decodeAdvertisedState({
      deviceId: "pixel-10-pro-xl",
      policy: VALID_POLICY_SUMMARY,
      lifecycleState: "in_use",
      eligibilityBlockers: [],
      activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      owner: { threadId: "thread-1", threadLabel: "Veyr MQ-01" },
      reservation: {
        reservationId: "res-001",
        threadId: "thread-1",
        claimedAt: "2026-12-25T23:01:00Z",
        expiresAt: "2026-12-25T23:30:00Z",
        revokedAt: null,
      },
      queue: [
        {
          threadId: "thread-2",
          position: 1,
          requestedAt: "2026-12-25T23:02:00Z",
          claimExpiresAt: null,
        },
      ],
      updatedAt: "2026-12-25T23:02:00Z",
    });
    expect(inUse.reservation?.reservationId).toBe("res-001");

    const interrupted = decodeAdvertisedState({
      deviceId: "pixel-10-pro-xl",
      policy: VALID_POLICY_SUMMARY,
      lifecycleState: "interrupted",
      eligibilityBlockers: ["phone_locked"],
      activeSessionExpiresAt: null,
      owner: null,
      reservation: {
        reservationId: "res-001",
        threadId: "thread-1",
        claimedAt: "2026-12-25T23:01:00Z",
        expiresAt: "2026-12-25T23:30:00Z",
        revokedAt: "2026-12-25T23:10:00Z",
      },
      queue: [],
      updatedAt: "2026-12-25T23:10:00Z",
    });
    expect(interrupted.lifecycleState).toBe("interrupted");
  });

  it("rejects inconsistent lifecycle, queue, blocker, and timestamp states", () => {
    const validInUse = {
      deviceId: "pixel-10-pro-xl",
      policy: VALID_POLICY_SUMMARY,
      lifecycleState: "in_use" as const,
      eligibilityBlockers: [] as const,
      activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      owner: { threadId: "thread-1", threadLabel: "Veyr MQ-01" },
      reservation: {
        reservationId: "res-001",
        threadId: "thread-1",
        claimedAt: "2026-12-25T23:01:00Z",
        expiresAt: "2026-12-25T23:30:00Z",
        revokedAt: null,
      },
      queue: [],
      updatedAt: "2026-12-25T23:02:00Z",
    };

    // Policy enabled/disabledReason consistency
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        policy: { ...VALID_POLICY_SUMMARY, disabledReason: "stale reason" },
      }),
    ).toThrow();
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        lifecycleState: "not_sharing",
        activeSessionExpiresAt: null,
        owner: null,
        reservation: null,
        policy: { ...VALID_POLICY_SUMMARY, enabled: false, disabledReason: null },
      }),
    ).toThrow();

    // Duplicate blockers
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        lifecycleState: "interrupted",
        eligibilityBlockers: ["phone_locked", "phone_locked"],
        owner: null,
        reservation: null,
      }),
    ).toThrow();

    // Owner cannot simultaneously wait in queue
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        queue: [
          {
            threadId: "thread-1",
            position: 1,
            requestedAt: "2026-12-25T23:02:00Z",
            claimExpiresAt: null,
          },
        ],
      }),
    ).toThrow();

    // Duplicate thread in queue & non-contiguous FIFO position
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        queue: [
          {
            threadId: "thread-2",
            position: 1,
            requestedAt: "2026-12-25T23:02:00Z",
            claimExpiresAt: null,
          },
          {
            threadId: "thread-2",
            position: 2,
            requestedAt: "2026-12-25T23:03:00Z",
            claimExpiresAt: null,
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        queue: [
          {
            threadId: "thread-2",
            position: 2,
            requestedAt: "2026-12-25T23:02:00Z",
            claimExpiresAt: null,
          },
        ],
      }),
    ).toThrow();

    // Reservation expiry exceeding activeSessionExpiresAt
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        reservation: {
          ...validInUse.reservation,
          expiresAt: "2026-12-25T23:45:00Z",
        },
      }),
    ).toThrow();

    // Invalid calendar timestamp
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        updatedAt: "2026-02-30T23:00:00Z",
      }),
    ).toThrow();

    // Reserved owner cannot appear behind another entry in the queue
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        lifecycleState: "reserved",
        queue: [
          {
            threadId: "thread-2",
            position: 1,
            requestedAt: "2026-12-25T23:02:00Z",
            claimExpiresAt: null,
          },
          {
            threadId: "thread-1",
            position: 2,
            requestedAt: "2026-12-25T23:03:00Z",
            claimExpiresAt: null,
          },
        ],
      }),
    ).toThrow();

    // Interrupted and cleanup_required states cannot retain an unrevoked reservation
    for (const state of ["interrupted", "cleanup_required"] as const) {
      expect(() =>
        decodeAdvertisedState({
          ...validInUse,
          lifecycleState: state,
        }),
      ).toThrow();
    }

    // Expired sessions and reservations cannot remain valid live states (P1)
    for (const updatedAt of ["2026-12-25T23:30:00Z", "2026-12-25T23:31:00Z"]) {
      expect(() =>
        decodeAdvertisedState({
          ...validInUse,
          updatedAt,
        }),
      ).toThrow();
      expect(() =>
        decodeAdvertisedState({
          ...validInUse,
          lifecycleState: "ready",
          owner: null,
          reservation: null,
          updatedAt,
        }),
      ).toThrow();
    }
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        reservation: {
          ...validInUse.reservation,
          expiresAt: "2026-12-25T23:02:00Z",
        },
      }),
    ).toThrow();

    // 90-second claim bound in reserved state (P2)
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        lifecycleState: "reserved",
        owner: { threadId: "thread-2", threadLabel: "MQ-04 drain" },
        reservation: null,
        queue: [
          {
            threadId: "thread-2",
            position: 1,
            requestedAt: "2026-12-25T23:05:00Z",
            claimExpiresAt: "2026-12-25T23:20:00Z",
          },
        ],
        updatedAt: "2026-12-25T23:05:00Z",
      }),
    ).toThrow();
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        lifecycleState: "reserved",
        owner: { threadId: "thread-2", threadLabel: "MQ-04 drain" },
        reservation: null,
        queue: [
          {
            threadId: "thread-2",
            position: 1,
            requestedAt: "2026-12-25T23:05:00Z",
            claimExpiresAt: "2026-12-25T23:06:31Z",
          },
        ],
        updatedAt: "2026-12-25T23:05:00Z",
      }),
    ).toThrow();
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        lifecycleState: "reserved",
        owner: { threadId: "thread-2", threadLabel: "MQ-04 drain" },
        reservation: null,
        queue: [
          {
            threadId: "thread-2",
            position: 1,
            requestedAt: "2026-12-25T23:05:00Z",
            claimExpiresAt: "2026-12-25T23:06:30Z",
          },
        ],
        updatedAt: "2026-12-25T23:06:30Z",
      }),
    ).toThrow();
    expect(() =>
      decodeAdvertisedState({
        ...validInUse,
        lifecycleState: "reserved",
        reservation: {
          ...validInUse.reservation,
          claimedAt: "2026-12-25T23:05:00Z",
          expiresAt: "2026-12-25T23:20:00Z",
        },
        updatedAt: "2026-12-25T23:05:00Z",
      }),
    ).toThrow();
    // Waiter promoted after waiting >90s is valid while remaining claim window is <= 90s
    expect(
      decodeAdvertisedState({
        ...validInUse,
        lifecycleState: "reserved",
        owner: { threadId: "thread-2", threadLabel: "MQ-04 drain" },
        reservation: null,
        queue: [
          {
            threadId: "thread-2",
            position: 1,
            requestedAt: "2026-12-25T23:00:00Z",
            claimExpiresAt: "2026-12-25T23:11:30Z",
          },
        ],
        updatedAt: "2026-12-25T23:10:00Z",
      }).lifecycleState,
    ).toBe("reserved");

    // Sanitized disabledReason rejects excluded policy paths, IPs, URLs, and credentials (P2)
    for (const leakedReason of [
      "Project unavailable: /workspace/demo",
      "/srv/fixture/canix/projects/owned/sample",
      "Missing ~/Android/Sdk",
      "Invalid ../secret directory",
      "Path C:\\Users\\tester\\sample denied",
      "Peer 10.42.7.3 rejected",
      "Peer fd12:3456::3 rejected",
      "Peer [fd12:3456::3]:443 rejected",
      "Origin https://server.vpn.example.org failed",
      "Auth failed: Bearer secret-token",
      "Bad wsTicket=abc123",
    ]) {
      expect(() =>
        decodeAdvertisedState({
          ...validInUse,
          lifecycleState: "not_sharing",
          activeSessionExpiresAt: null,
          owner: null,
          reservation: null,
          policy: {
            ...VALID_POLICY_SUMMARY,
            enabled: false,
            disabledReason: leakedReason,
          },
        }),
      ).toThrow();
    }
  });
});

describe("MCP device_wait and device_cancel_wait schemas", () => {
  it("parses valid wait and cancel inputs/results", () => {
    expect(decodeWaitInput({ deviceId: "pixel-10-pro-xl" })).toEqual({
      deviceId: "pixel-10-pro-xl",
    });
    expect(
      decodeWaitInput({ deviceId: "pixel-10-pro-xl", reason: "Run Vulkan MQ-01 check" }),
    ).toEqual({
      deviceId: "pixel-10-pro-xl",
      reason: "Run Vulkan MQ-01 check",
    });

    expect(
      decodeWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "queued",
        position: 2,
        queueLength: 2,
        lifecycleState: "in_use",
        claimExpiresAt: null,
        activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      }).position,
    ).toBe(2);

    expect(
      decodeWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "ready_to_claim",
        position: 1,
        queueLength: 1,
        lifecycleState: "reserved",
        claimExpiresAt: "2026-12-25T23:06:30Z",
        activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      }).status,
    ).toBe("ready_to_claim");

    expect(
      decodeWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "already_owner",
        position: null,
        queueLength: 1,
        lifecycleState: "in_use",
        claimExpiresAt: null,
        activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      }).position,
    ).toBeNull();

    expect(decodeCancelWaitInput({ deviceId: "pixel-10-pro-xl" })).toEqual({
      deviceId: "pixel-10-pro-xl",
    });
    expect(
      decodeCancelWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "cancelled",
        cancelled: true,
        queueLength: 0,
        lifecycleState: "in_use",
      }).cancelled,
    ).toBe(true);
    expect(
      decodeCancelWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "not_queued",
        cancelled: false,
        queueLength: 1,
        lifecycleState: "in_use",
      }).cancelled,
    ).toBe(false);
  });

  it("rejects malformed MCP wait/cancel payloads", () => {
    expect(() => decodeWaitInput({ deviceId: "   " })).toThrow();
    expect(() => decodeWaitInput({ deviceId: "pixel-10", reason: "bad\nreason" })).toThrow();
    expect(() =>
      decodeWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "ready_to_claim",
        position: 1,
        queueLength: 1,
        lifecycleState: "reserved",
        claimExpiresAt: null,
        activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      }),
    ).toThrow();
    expect(() =>
      decodeWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "already_owner",
        position: 1,
        queueLength: 1,
        lifecycleState: "in_use",
        claimExpiresAt: null,
        activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      }),
    ).toThrow();
    // MCP wait results must align with advertised lifecycle constraints (P2)
    expect(() =>
      decodeWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "ready_to_claim",
        position: 1,
        queueLength: 1,
        lifecycleState: "not_sharing",
        claimExpiresAt: "2026-12-25T23:06:30Z",
        activeSessionExpiresAt: null,
      }),
    ).toThrow();
    expect(() =>
      decodeWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "ready_to_claim",
        position: 1,
        queueLength: 1,
        lifecycleState: "in_use",
        claimExpiresAt: "2026-12-25T23:06:30Z",
        activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      }),
    ).toThrow();
    expect(() =>
      decodeWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "ready_to_claim",
        position: 1,
        queueLength: 1,
        lifecycleState: "reserved",
        claimExpiresAt: "2026-12-25T23:45:00Z",
        activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      }),
    ).toThrow();
    expect(() =>
      decodeWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "already_owner",
        position: null,
        queueLength: 0,
        lifecycleState: "not_sharing",
        claimExpiresAt: null,
        activeSessionExpiresAt: null,
      }),
    ).toThrow();
    expect(() =>
      decodeWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "already_queued",
        position: 1,
        queueLength: 1,
        lifecycleState: "reserved",
        claimExpiresAt: "2026-12-25T23:06:30Z",
        activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      }),
    ).toThrow();
    expect(() =>
      decodeWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "queued",
        position: 1,
        queueLength: 1,
        lifecycleState: "in_use",
        claimExpiresAt: null,
        activeSessionExpiresAt: null,
      }),
    ).toThrow();
    expect(() =>
      decodeWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "queued",
        position: 1,
        queueLength: 1,
        lifecycleState: "not_sharing",
        claimExpiresAt: null,
        activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      }),
    ).toThrow();
    expect(() =>
      decodeCancelWaitResult({
        deviceId: "pixel-10-pro-xl",
        status: "cancelled",
        cancelled: false,
        queueLength: 0,
        lifecycleState: "ready",
      }),
    ).toThrow();
  });
});

describe("mobile contract guardrail compatibility", () => {
  it("stays strictly additive against contract-snapshot.v0.1.14.json", () => {
    expect(contractSnapshot.tag).toBe("v0.1.14");
    expect(contractSnapshot.effectVersion.catalog).toBe("4.2.0");

    const pinnedNames = new Set([
      ...Object.keys(contractSnapshot.schemas),
      ...Object.keys(contractSnapshot.methods),
      ...Object.keys(contractSnapshot.constants),
      ...Object.keys(contractSnapshot.protocol),
    ]);
    const collisions = Object.keys(AndroidShare).filter((name) => pinnedNames.has(name));
    expect(collisions).toEqual([]);
  });

  it("keeps DeviceServiceState wire encoding compatible when additive share metadata is attached", () => {
    const advertised = decodeAdvertisedState({
      deviceId: "pixel-10-pro-xl",
      policy: VALID_POLICY_SUMMARY,
      lifecycleState: "ready",
      eligibilityBlockers: [],
      activeSessionExpiresAt: "2026-12-25T23:30:00Z",
      owner: null,
      reservation: null,
      queue: [],
      updatedAt: "2026-12-25T23:00:00Z",
    });

    const wire = encodeDeviceState({
      hosts: [
        {
          id: "local",
          kind: "local",
          label: "This machine",
          platforms: [],
          hubInstalled: true,
          agentDeviceInstalled: true,
        },
      ],
      hostStatus: "ready",
      hostStatuses: {},
      devices: [],
      sessions: [],
      onboardingCompleted: true,
      agentAccessEnabled: true,
      hubBasePath: "/api/device-hub",
      revision: 1,
    });

    // Older clients ignore unknown optional top-level keys on DeviceServiceStateWire.
    const decoded = decodeDeviceState({
      ...wire,
      androidShareStates: [advertised],
    });
    expect(decoded.hosts).toHaveLength(1);
    expect(decoded.revision).toBe(1);
  });
});

import type { AuthSessionId, DeviceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import type {
  AndroidShareAdvertisedState,
  AndroidShareEligibilityBlocker,
  AndroidShareIpAddress,
  AndroidShareIsoDateTime,
  AndroidShareLifecycleState,
  AndroidSharePolicy,
  AndroidShareProjectRoot,
  AndroidShareQueueEntryId,
  AndroidShareReservationId,
} from "../../../../packages/contracts/src/androidShare.ts";
import type * as DeviceHost from "./DeviceHost.ts";

/**
 * Internal server contracts for shared physical Android devices.
 *
 * Pure interface / service-tag definitions only; implementations live in Waves 1–3.
 */

export const ANDROID_SHARE_CLOSE_REASONS = [
  "released",
  "expired",
  "session_invalidated",
  "eligibility_lost",
  "thread_settled",
  "user_revoked",
  "claim_timeout",
  "transport_closed",
  "peer_mismatch",
  "replaced",
  "server_shutdown",
] as const;

export const AndroidShareCloseReason = Schema.Literals(ANDROID_SHARE_CLOSE_REASONS);
export type AndroidShareCloseReason = typeof AndroidShareCloseReason.Type;

export const ANDROID_SHARE_QUEUE_ENTRY_STATUSES = [
  "waiting",
  "claiming",
  "claimed",
  "cancelled",
  "expired",
  "skipped_settled",
] as const;

export const AndroidShareQueueEntryStatus = Schema.Literals(ANDROID_SHARE_QUEUE_ENTRY_STATUSES);
export type AndroidShareQueueEntryStatus = typeof AndroidShareQueueEntryStatus.Type;

/**
 * Exclusive server-side reservation binding one shared Android phone to one thread and project root.
 *
 * Invariants:
 * - At most 1 active (`revokedAt === null`) reservation per `deviceId`.
 * - `expiresAt` never exceeds the active transport session's expiry (no auto-renewal).
 */
export interface AndroidShareReservation {
  readonly reservationId: AndroidShareReservationId;
  readonly deviceId: DeviceId;
  readonly threadId: ThreadId;
  /** Canonical absolute workspace root authorized by the active share policy. */
  readonly projectRoot: AndroidShareProjectRoot;
  readonly claimedAt: AndroidShareIsoDateTime;
  readonly expiresAt: AndroidShareIsoDateTime;
  readonly revokedAt: AndroidShareIsoDateTime | null;
}

/**
 * Loopback-only ADB endpoint exposed on the Canicode server for an active phone transport tunnel.
 *
 * Must never bind to non-loopback interfaces (`0.0.0.0`, LAN, or `wg-home`).
 */
export interface AndroidShareAdbEndpoint {
  readonly host: "127.0.0.1" | "::1";
  readonly port: number;
  /** Authoritative ADB target serial (`127.0.0.1:<port>` or `[::1]:<port>`) for `adb -s` / `agent-device`. */
  readonly serial: `127.0.0.1:${number}` | `[::1]:${number}`;
}

/**
 * Live DPoP-bound transport tunnel (`peerIp === policy.phoneAddress`).
 * Hard-bounded by `expiresAt` (no auto-renewal); `close` is idempotent and infallible.
 */
export interface AndroidShareTransportSession {
  readonly deviceId: DeviceId;
  readonly sessionId: AuthSessionId;
  /** Required DPoP JWK thumbprint; sessions without proof-of-possession must be rejected at admission. */
  readonly proofKeyThumbprint: string;
  /** Verified WireGuard tunnel peer IP matching `policy.phoneAddress`. */
  readonly peerIp: AndroidShareIpAddress;
  readonly expiresAt: AndroidShareIsoDateTime;
  readonly adbEndpoint: AndroidShareAdbEndpoint;
  readonly close: (reason: AndroidShareCloseReason) => Effect.Effect<void>;
}

/**
 * Persisted FIFO wait-queue entry (`1` outstanding per `(threadId, deviceId)`, `1` claiming per
 * `deviceId` bounded by the 90-second `claimExpiresAt` window).
 */
export interface AndroidShareQueueEntry {
  readonly entryId: AndroidShareQueueEntryId;
  readonly deviceId: DeviceId;
  readonly threadId: ThreadId;
  readonly projectRoot: AndroidShareProjectRoot;
  readonly reason: string | null;
  readonly status: AndroidShareQueueEntryStatus;
  readonly fifoOrder: number;
  /** 1-based FIFO position among currently outstanding entries, or null once terminal. */
  readonly position: number | null;
  readonly requestedAt: AndroidShareIsoDateTime;
  readonly claimExpiresAt: AndroidShareIsoDateTime | null;
  readonly resolvedAt: AndroidShareIsoDateTime | null;
}

export class AndroidShareQueueStoreError extends Schema.TaggedError<
  AndroidShareQueueStoreError,
  { readonly brand: unique symbol }
>()("AndroidShareQueueStoreError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Android share queue storage failed during ${this.operation}.`;
  }
}

export class AndroidSharePolicyMismatchError extends Schema.TaggedError<
  AndroidSharePolicyMismatchError,
  { readonly brand: unique symbol }
>()("AndroidSharePolicyMismatchError", {
  deviceId: Schema.String,
  expectedProjectLabel: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `Device ${this.deviceId} is scoped to project ${this.expectedProjectLabel}: ${this.reason}`;
  }
}

export class AndroidShareDeviceUnavailableError extends Schema.TaggedError<
  AndroidShareDeviceUnavailableError,
  { readonly brand: unique symbol }
>()("AndroidShareDeviceUnavailableError", {
  deviceId: Schema.String,
  lifecycleState: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `Shared Android device ${this.deviceId} is unavailable (${this.lifecycleState}): ${this.reason}`;
  }
}

export class AndroidShareReservationConflictError extends Schema.TaggedError<
  AndroidShareReservationConflictError,
  { readonly brand: unique symbol }
>()("AndroidShareReservationConflictError", {
  deviceId: Schema.String,
  ownerThreadId: Schema.NullOr(Schema.String),
  reason: Schema.String,
}) {
  override get message(): string {
    return this.ownerThreadId === null
      ? `Reservation conflict for shared Android device ${this.deviceId}: ${this.reason}`
      : `Shared Android device ${this.deviceId} is currently reserved by thread ${this.ownerThreadId}: ${this.reason}`;
  }
}

export type AndroidShareQueueError =
  | AndroidShareQueueStoreError
  | AndroidSharePolicyMismatchError
  | AndroidShareDeviceUnavailableError
  | AndroidShareReservationConflictError;

export type AndroidShareEnqueueResult =
  | {
      readonly status: "queued";
      readonly entry: AndroidShareQueueEntry;
      readonly position: number;
      readonly queueLength: number;
    }
  | {
      readonly status: "already_queued";
      readonly entry: AndroidShareQueueEntry;
      readonly position: number;
      readonly queueLength: number;
    }
  | {
      readonly status: "ready_to_claim";
      readonly entry: AndroidShareQueueEntry;
      readonly position: 1;
      readonly queueLength: number;
      readonly claimExpiresAt: AndroidShareIsoDateTime;
    }
  | {
      readonly status: "already_owner";
      readonly reservation: AndroidShareReservation;
      readonly queueLength: number;
    };

export interface AndroidShareCancelWaitResult {
  readonly cancelled: boolean;
  readonly entry: AndroidShareQueueEntry | null;
  readonly queueLength: number;
}

export interface AndroidSharePromotionResult {
  readonly deviceId: DeviceId;
  readonly promoted: AndroidShareQueueEntry | null;
  readonly expired: ReadonlyArray<AndroidShareQueueEntry>;
  readonly skippedSettled: ReadonlyArray<AndroidShareQueueEntry>;
}

/**
 * Callback supplied by orchestration integration to filter out settled, archived, or deleted
 * threads during FIFO promotion so stale waiters are marked `skipped_settled`.
 */
export type AndroidShareThreadEligibilityCheck = (threadId: ThreadId) => Effect.Effect<boolean>;

export interface AndroidShareQueueServiceShape {
  /**
   * Enqueues `(threadId, deviceId)` in FIFO order.
   * Enforces at most 1 outstanding entry per `(threadId, deviceId)` and returns `already_owner`
   * when `threadId` already holds the active reservation.
   */
  readonly enqueue: (input: {
    readonly deviceId: DeviceId;
    readonly threadId: ThreadId;
    readonly projectRoot: AndroidShareProjectRoot;
    readonly reason?: string | undefined;
  }) => Effect.Effect<AndroidShareEnqueueResult, AndroidShareQueueError>;

  /** Cancels the caller's outstanding wait entry for `(threadId, deviceId)` (idempotent). */
  readonly cancel: (input: {
    readonly deviceId: DeviceId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<AndroidShareCancelWaitResult, AndroidShareQueueStoreError>;

  /**
   * Claims exclusive access (`1 active per phone`) when the device is ready or reserved for
   * `threadId` within its 90-second claim window. Fails closed on project mismatch or conflict.
   */
  readonly claim: (input: {
    readonly deviceId: DeviceId;
    readonly threadId: ThreadId;
    readonly projectRoot: AndroidShareProjectRoot;
    readonly sessionExpiresAt: AndroidShareIsoDateTime;
  }) => Effect.Effect<AndroidShareReservation, AndroidShareQueueError>;

  /** Releases the active reservation held by `threadId` (e.g. `device_close` or settlement). */
  readonly release: (input: {
    readonly deviceId: DeviceId;
    readonly threadId: ThreadId;
    readonly reservationId?: AndroidShareReservationId | undefined;
    readonly reason: AndroidShareCloseReason;
  }) => Effect.Effect<AndroidShareReservation | null, AndroidShareQueueStoreError>;

  /** Revokes any active reservation and clears any open claim window for `deviceId`. */
  readonly revokeDevice: (input: {
    readonly deviceId: DeviceId;
    readonly reason: AndroidShareCloseReason;
  }) => Effect.Effect<
    {
      readonly revokedReservation: AndroidShareReservation | null;
      readonly clearedClaimEntry: AndroidShareQueueEntry | null;
    },
    AndroidShareQueueStoreError
  >;

  /**
   * Expires timed-out 90s claim windows, skips cancelled/expired/settled threads, and promotes
   * the next eligible FIFO waiter for `deviceId` when no active reservation holds the device.
   */
  readonly promoteNext: (input: {
    readonly deviceId: DeviceId;
    /** Active session expiry; caps `claimExpiresAt` so claim windows never outlive the session. */
    readonly sessionExpiresAt: AndroidShareIsoDateTime;
    readonly isThreadEligible: AndroidShareThreadEligibilityCheck;
  }) => Effect.Effect<AndroidSharePromotionResult, AndroidShareQueueStoreError>;

  /** Sweeps expired 90-second claim windows across all devices and advances eligible queues. */
  readonly sweepExpiredClaims: (input: {
    readonly isThreadEligible: AndroidShareThreadEligibilityCheck;
    readonly getSessionExpiresAt: (
      deviceId: DeviceId,
    ) => Effect.Effect<AndroidShareIsoDateTime | null>;
  }) => Effect.Effect<ReadonlyArray<AndroidSharePromotionResult>, AndroidShareQueueStoreError>;

  readonly getActiveReservation: (
    deviceId: DeviceId,
  ) => Effect.Effect<AndroidShareReservation | null, AndroidShareQueueStoreError>;

  /** Lists currently outstanding (`waiting` | `claiming`) entries for `deviceId` in FIFO order. */
  readonly listQueue: (
    deviceId: DeviceId,
  ) => Effect.Effect<ReadonlyArray<AndroidShareQueueEntry>, AndroidShareQueueStoreError>;
}

export class AndroidShareQueueService extends Context.Service<
  AndroidShareQueueService,
  AndroidShareQueueServiceShape
>()("t3/device/androidShareContracts/AndroidShareQueueService") {}

export type PhysicalDeviceHostService = DeviceHost.DeviceHost["Service"];

/**
 * Physical Android share host conforming to `DeviceHost.DeviceHost["Service"]`.
 * Advertised `HostDevice` entries must set `platform: "android"`, `physical: true`, `endsDevices: true`.
 */
export interface AndroidShareDeviceHost extends PhysicalDeviceHostService {
  readonly hostKind: "android_share";

  readonly activePolicy: (deviceId: DeviceId) => Effect.Effect<AndroidSharePolicy | null>;

  readonly activeSession: (
    deviceId: DeviceId,
  ) => Effect.Effect<AndroidShareTransportSession | null>;

  readonly attachTransportSession: (
    policy: AndroidSharePolicy,
    session: AndroidShareTransportSession,
  ) => Effect.Effect<void, DeviceHost.DeviceHostError>;

  readonly detachTransportSession: (
    deviceId: DeviceId,
    reason: AndroidShareCloseReason,
  ) => Effect.Effect<void>;

  readonly advertisedState: (
    deviceId: DeviceId,
  ) => Effect.Effect<AndroidShareAdvertisedState | null>;

  readonly listAdvertisedStates: Effect.Effect<ReadonlyArray<AndroidShareAdvertisedState>>;

  readonly subscribeAdvertisedStates: Stream.Stream<ReadonlyArray<AndroidShareAdvertisedState>>;

  readonly updateShareStatus: (input: {
    readonly deviceId: DeviceId;
    readonly lifecycleState: AndroidShareLifecycleState;
    readonly eligibilityBlockers: ReadonlyArray<AndroidShareEligibilityBlocker>;
    readonly disabledReason?: string | null | undefined;
    readonly activeSessionExpiresAt?: AndroidShareIsoDateTime | null | undefined;
  }) => Effect.Effect<AndroidShareAdvertisedState | null>;
}

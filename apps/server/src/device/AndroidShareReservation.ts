import * as NodeNet from "node:net";
import { deviceDeadline } from "./DeviceDeadline.ts";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";

import {
  identifyPhysicalDevice,
  isVerifiedPhysicalIdentity,
  type PhysicalAdbRoute,
  type PhysicalDeviceIdentity,
} from "./PhysicalDeviceIdentity.ts";

type ResourceId = PhysicalDeviceIdentity["resourceId"];

interface EndpointPolicy {
  readonly enabled: boolean;
  readonly peerId: string;
  readonly phoneAddress: string;
}

/** Private snapshot of an outstanding offer, claim or pending cleanup, not a discovery row. */
export interface AndroidShareSnapshot extends EndpointPolicy {
  readonly reservationId: string | null;
}

interface Owner {
  readonly deviceId: string;
  readonly threadId: string;
  readonly reservationId: string;
}

export interface AndroidShareReservation extends Owner {
  readonly expiresAt: string;
}

interface MobileLease {
  readonly resourceId: string;
  readonly lost: AbortSignal;
  readonly release: () => Promise<void>;
}

/** Grant only a live, exact-key `mobile-lease hold` receipt. Contention returns null.
 * Keep stdin open until release; abort lost on any protocol failure, EOF or premature exit. */
export type HoldMobileLease = (resourceId: ResourceId) => Promise<MobileLease | null>;

export interface AndroidShareRequest<T> {
  readonly policy: EndpointPolicy & {
    readonly projectRoot: string;
    readonly sessionDurationSeconds: number;
  };
  readonly session: {
    readonly deviceId: string;
    readonly peerIp: string;
    readonly proofKeyThumbprint: string;
    readonly expiresAt: string;
    readonly adbEndpoint: { readonly host: string; readonly port: number; readonly serial: string };
    /** Authenticated private relay only. Never connect this route on the public ADB server. */
    readonly readPhone: (signal: AbortSignal) => Promise<PhysicalAdbRoute>;
  };
  readonly offer: Owner & { readonly claimExpiresAt: string };
  readonly target: Owner & { readonly projectRoot: string };
  /** Revoke on transport loss, owner/eligibility change, expiry or shutdown. */
  readonly revoked: AbortSignal;
  /** Atomically claim this FIFO head or reject without taking ownership. */
  readonly claim: (expected: Owner, signal: AbortSignal) => Promise<AndroidShareReservation>;
  /** Run for the whole session; stop and drain in-flight work on abort. */
  readonly use: (owner: AndroidShareReservation, signal: AbortSignal) => Promise<T>;
  /** Close helpers and release or requeue the claim. Must be retryable on failure. */
  readonly cleanup: (
    owner: AndroidShareReservation,
    reason: "released" | "interrupted",
  ) => Promise<void>;
}

interface InventoryRow {
  readonly platform: string;
  readonly kind: string;
  readonly resourceId: string;
  readonly hardwareId?: string;
  readonly busy: boolean;
  readonly blockers: readonly string[];
}

interface Binding {
  readonly phoneAddress: string;
  readonly reservationId: string;
  resourceId: ResourceId | null;
  retry?: () => Promise<void>;
}

// Only these errors may cross the private ADB/queue boundary. Driver errors can include argv.
class ReservationError extends Schema.TaggedError<ReservationError>()("ReservationError", {
  message: Schema.Literals([
    "device_disconnected",
    "reservation_unreconciled",
    "device_busy",
    "unavailable",
  ]),
}) {}
const isReservationError = Schema.is(ReservationError);
const nowMillis = () => DateTime.nowUnsafe().epochMilliseconds;

function isPhone(
  row: InventoryRow,
): row is InventoryRow & { kind: "physical"; platform: "android" } {
  return row.platform === "android" && row.kind === "physical";
}

const sameOwner = (a: Owner, b: Owner) =>
  a.deviceId === b.deviceId && a.threadId === b.threadId && a.reservationId === b.reservationId;

function admit({ policy, session, offer, target, revoked }: AndroidShareRequest<unknown>) {
  const { host, port, serial } = session.adbEndpoint;
  const deadline = Date.parse(session.expiresAt);
  const now = nowMillis();
  if (
    !policy.enabled ||
    revoked.aborted ||
    !policy.peerId.trim() ||
    session.deviceId !== policy.peerId ||
    !session.proofKeyThumbprint.trim() ||
    !NodeNet.isIP(policy.phoneAddress) ||
    session.peerIp !== policy.phoneAddress ||
    !(deadline > now && deadline <= now + policy.sessionDurationSeconds * 1000) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !(
      (host === "127.0.0.1" && serial === `127.0.0.1:${port}`) ||
      (host === "::1" && serial === `[::1]:${port}`)
    ) ||
    !policy.projectRoot ||
    target.projectRoot !== policy.projectRoot ||
    offer.deviceId !== policy.peerId ||
    !offer.threadId.trim() ||
    !offer.reservationId.trim() ||
    !sameOwner(offer, target) ||
    !(Date.parse(offer.claimExpiresAt) > now)
  ) {
    throw new Error("unavailable");
  }
  return deadline;
}

/** One registry per lease authority. Never publish the peer-to-hardware binding. */
export function makeAndroidShareReservations(hold: HoldMobileLease) {
  const active = new Map<string, Binding>();

  function reconcile<T extends InventoryRow>(
    rows: readonly T[],
    shares: readonly AndroidShareSnapshot[],
  ) {
    // The external queue remains authoritative across startup and pending claims. Conversely,
    // removing or disabling a policy cannot unblock a phone while its cleanup is running.
    let unresolved = shares.some((share) => {
      if (!share.enabled) return false;
      const binding = active.get(share.peerId);
      return (
        !binding ||
        binding.phoneAddress !== share.phoneAddress ||
        binding.reservationId !== share.reservationId
      );
    });
    if (!unresolved && !active.size) return rows;
    const discovered = new Set<string>();
    for (const row of rows) {
      if (!isPhone(row)) continue;
      if (!isVerifiedPhysicalIdentity(row)) {
        unresolved = true;
        break;
      }
      discovered.add(row.resourceId);
    }
    const reserved = new Set<string>();
    for (const { resourceId } of active.values()) {
      if (!resourceId || !discovered.has(resourceId)) {
        unresolved = true;
        break;
      }
      reserved.add(resourceId);
    }
    const blocker = unresolved ? "reservation_unreconciled" : "android_share_reserved";
    return rows.map((row) => {
      if (!isPhone(row) || (!unresolved && !reserved.has(row.resourceId))) return row;
      const blockers = row.blockers.includes(blocker) ? row.blockers : [...row.blockers, blocker];
      return { ...row, busy: true, blockers };
    });
  }

  // A failed cleanup is still a reservation. Only its generation can resume cleanup.
  async function retryCleanup({ peerId, phoneAddress, reservationId }: AndroidShareSnapshot) {
    const binding = active.get(peerId);
    if (
      !binding?.retry ||
      binding.phoneAddress !== phoneAddress ||
      binding.reservationId !== reservationId
    ) {
      throw new Error("unavailable");
    }
    const retry = binding.retry;
    delete binding.retry;
    await retry();
  }

  async function withReservation<T>(request: AndroidShareRequest<T>): Promise<T> {
    const deadline = admit(request);
    const { policy, session, offer, revoked } = request;
    const { peerId, phoneAddress } = policy;
    if (active.has(peerId)) throw new Error("device_busy");
    const binding: Binding = { phoneAddress, reservationId: offer.reservationId, resourceId: null };
    active.set(peerId, binding);
    const lifetime = new AbortController();
    let expires = deadline;
    let cancelDeadline = deviceDeadline(expires - nowMillis(), () => lifetime.abort());
    let signal = AbortSignal.any([revoked, lifetime.signal]);
    const check = () => {
      if (signal.aborted || nowMillis() >= expires) {
        throw new ReservationError({ message: "device_disconnected" });
      }
    };
    const read = async () => {
      const route = await session.readPhone(signal);
      check();
      const identity = identifyPhysicalDevice(route);
      if (!identity || route.transport !== "wifi" || route.serial !== session.adbEndpoint.serial) {
        throw new ReservationError({ message: "reservation_unreconciled" });
      }
      return { resourceId: identity.resourceId, transportId: route.transportId };
    };
    let lease: MobileLease | null = null;
    let owner: AndroidShareReservation | undefined;
    let released = false;
    const finish = async () => {
      if (owner) {
        try {
          await request.cleanup(owner, released ? "released" : "interrupted");
        } catch {
          binding.retry = finish;
          throw new Error("cleanup_required");
        }
      }
      const lost = lease?.lost.aborted;
      try {
        await lease?.release();
      } catch {
        throw new Error("unavailable");
      } finally {
        active.delete(peerId);
      }
      if (lost) throw new Error("device_disconnected");
    };
    try {
      const phone = await read();
      lease = await hold(phone.resourceId);
      if (!lease) throw new ReservationError({ message: "device_busy" });
      signal = AbortSignal.any([signal, lease.lost]);
      check();
      if (lease.resourceId !== phone.resourceId)
        throw new ReservationError({ message: "unavailable" });
      const current = await read();
      if (current.resourceId !== phone.resourceId || current.transportId !== phone.transportId) {
        throw new ReservationError({ message: "reservation_unreconciled" });
      }
      binding.resourceId = phone.resourceId;
      check();
      if (!(Date.parse(offer.claimExpiresAt) > nowMillis())) {
        throw new ReservationError({ message: "unavailable" });
      }
      const claimed = await request.claim(offer, signal);
      if (!sameOwner(claimed, request.target))
        throw new ReservationError({ message: "unavailable" });
      // Only a matching claim transfers cleanup responsibility, even if revoked mid-claim.
      owner = claimed;
      check();
      expires = Date.parse(owner.expiresAt);
      if (!(expires > nowMillis() && expires <= deadline)) {
        throw new ReservationError({ message: "unavailable" });
      }
      cancelDeadline();
      cancelDeadline = deviceDeadline(expires - nowMillis(), () => lifetime.abort());
      const result = await request.use(owner, signal);
      check();
      released = true;
      return result;
    } catch (error) {
      // Transport failures may contain raw device diagnostics.
      throw isReservationError(error) ? error : new Error("unavailable");
    } finally {
      cancelDeadline();
      lifetime.abort();
      await finish();
    }
  }

  return { reconcile, withReservation, retryCleanup };
}

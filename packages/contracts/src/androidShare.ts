import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { NonNegativeInt, PositiveInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { DeviceId } from "./device.ts";

/**
 * Frozen cross-layer contracts for sharing a physical Android phone with Canicode over WireGuard.
 *
 * Additive by design: does not modify any v0.1.14 mobile-contract snapshot declaration.
 */

export const ANDROID_SHARE_DEFAULT_SESSION_DURATION_SECONDS = 1_800 as const;
export const ANDROID_SHARE_MIN_SESSION_DURATION_SECONDS = 60 as const;
export const ANDROID_SHARE_MAX_SESSION_DURATION_SECONDS = 3_600 as const;
export const ANDROID_SHARE_AUTO_RENEWAL_ALLOWED = false as const;

export const ANDROID_SHARE_CLAIM_TIMEOUT_SECONDS = 90 as const;
export const ANDROID_SHARE_CLAIM_TIMEOUT_MS = ANDROID_SHARE_CLAIM_TIMEOUT_SECONDS * 1_000;
export const ANDROID_SHARE_MAX_ACTIVE_PER_DEVICE = 1 as const;
export const ANDROID_SHARE_MAX_OUTSTANDING_PER_THREAD_DEVICE = 1 as const;

export const ANDROID_SHARE_WRONG_ORIGIN_ACTION_LABEL = "Connect via wg-home" as const;
export const ANDROID_SHARE_WAIT_REASON_MAX_LENGTH = 256 as const;
export const ANDROID_SHARE_SANITIZED_REASON_MAX_LENGTH = 256 as const;
export const ANDROID_SHARE_POLICY_PARSE_OPTIONS = { onExcessProperty: "error" } as const;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const PEER_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const ENTITY_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const IPV4_PATTERN = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
const IPV6_GROUP_PATTERN = /^[0-9a-f]{1,4}$/;
const ISO_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const POSIX_PATH_PATTERN = /(?:^|[\s:("'=;,[])\/[A-Za-z0-9._~-]/;
const MULTI_SEGMENT_PATH_PATTERN = /\/[^\s/]+\/[^\s/]+/;
const RELATIVE_OR_HOME_PATH_PATTERN = /(?:^|[\s:("'=;,[])(?:~\/|\.\.?\/)/;
const WINDOWS_PATH_PATTERN = /(?:^|[\s:("'=;,[])(?:[A-Za-z]:[/\\]|\\\\[^\s\\]+)/;
const EMBEDDED_URL_PATTERN = /\b(?:https?|wss?|file):\/\//i;
const CREDENTIAL_TOKEN_PATTERN = /\b(?:bearer\s+\S|wsticket=)/i;
const IPV4_CANDIDATE_PATTERN = /(?:^|[^0-9.])(\d{1,3}(?:\.\d{1,3}){3})(?=$|[^0-9.])/g;
function hasNoControlChars(value: string): boolean {
  return !CONTROL_CHAR_PATTERN.test(value);
}

const noControlChars = Schema.makeFilter(hasNoControlChars, {
  expected: "a string without ASCII control characters",
});

const noEdgeWhitespace = Schema.makeFilter((value: string) => value === value.trim(), {
  expected: "a string without leading or trailing whitespace",
});

function parseIpv4Bytes(value: string): readonly [number, number, number, number] | null {
  if (!IPV4_PATTERN.test(value)) return null;
  const parts = value.split(".").map((segment) => Number(segment));
  if (
    parts.length !== 4 ||
    parts.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
  ) {
    return null;
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!] as const;
}

function parseCanonicalIpv6Words(value: string): ReadonlyArray<number> | null {
  if (!value.includes(":") || value !== value.toLowerCase()) return null;
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const parseHalf = (half: string): ReadonlyArray<number> | null => {
    if (half === "") return [];
    const groups = half.split(":");
    const words: Array<number> = [];
    for (const group of groups) {
      if (!IPV6_GROUP_PATTERN.test(group)) return null;
      words.push(Number.parseInt(group, 16));
    }
    return words;
  };
  const left = parseHalf(halves[0]!);
  if (left === null) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseHalf(halves[1]!);
  if (right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function parseTunnelIpKey(value: string): string | null {
  if (value !== value.trim() || !hasNoControlChars(value)) return null;
  const v4 = parseIpv4Bytes(value);
  if (v4 !== null) {
    const [o0, o1] = v4;
    // Reject unspecified (0.0.0.0/8), loopback (127.0.0.0/8), link-local (169.254.0.0/16),
    // and multicast/reserved/broadcast (>= 224.0.0.0).
    if (o0 === 0 || o0 === 127 || (o0 === 169 && o1 === 254) || o0 >= 224) {
      return null;
    }
    return `v4:${v4.join(".")}`;
  }
  const v6 = parseCanonicalIpv6Words(value);
  if (v6 !== null) {
    const isZero = v6.every((word) => word === 0);
    const isLoopback = v6.slice(0, 7).every((word) => word === 0) && v6[7] === 1;
    const isIpv4Mapped = v6.slice(0, 5).every((word) => word === 0) && v6[5] === 0xffff;
    const isLinkLocal = (v6[0]! & 0xffc0) === 0xfe80;
    const isMulticast = (v6[0]! & 0xff00) === 0xff00;
    if (isZero || isLoopback || isIpv4Mapped || isLinkLocal || isMulticast) {
      return null;
    }
    return `v6:${v6.map((word) => word.toString(16).padStart(4, "0")).join(":")}`;
  }
  return null;
}

function isValidHttpsOrigin(value: string): boolean {
  if (value.length === 0 || value !== value.trim() || !hasNoControlChars(value)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.origin !== value ||
    parsed.hostname.length === 0
  ) {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  const isBracketedIpv6 = host.startsWith("[") && host.endsWith("]");
  const bareHost = isBracketedIpv6 ? host.slice(1, -1) : host;
  if (isBracketedIpv6 || parseIpv4Bytes(bareHost) !== null) {
    return parseTunnelIpKey(bareHost) !== null;
  }
  return true;
}

function isValidCanonicalProjectRoot(value: string): boolean {
  if (
    value.length <= 1 ||
    value.length > 4_096 ||
    value !== value.trim() ||
    !hasNoControlChars(value) ||
    !value.startsWith("/") ||
    value.endsWith("/") ||
    value.includes("\\") ||
    value.includes("//")
  ) {
    return false;
  }
  return !value.split("/").some((segment) => segment === "." || segment === "..");
}

function daysInUtcMonth(year: number, month: number): number {
  if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return isLeap ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function isValidIsoDateTime(value: string): boolean {
  const match = ISO_DATETIME_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInUtcMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }
  const tz = match[8]!;
  if (tz !== "Z") {
    const tzHour = Number(match[10]);
    const tzMinute = Number(match[11]);
    if (tzHour > 23 || tzMinute > 59) return false;
  }
  return !Number.isNaN(Date.parse(value));
}

function containsIpLiteral(value: string): boolean {
  for (const match of value.matchAll(IPV4_CANDIDATE_PATTERN)) {
    const octets = match[1]!.split(".").map((segment) => Number(segment));
    if (
      octets.length === 4 &&
      octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)
    ) {
      return true;
    }
  }
  for (const rawToken of value.split(/[\s,;()"'<>=]+/)) {
    if (!rawToken.includes(":")) continue;
    const trimmed = rawToken.replace(/[.!?]+$/, "");
    const bracketed = /^\[([^\]]+)\](?::\d{1,5})?(?:\/\d{1,3})?$/.exec(trimmed);
    const candidate = (bracketed ? bracketed[1]! : trimmed.replace(/\/\d{1,3}$/, "")).toLowerCase();
    if (parseCanonicalIpv6Words(candidate) !== null) return true;
    if (/^::ffff:\d{1,3}(?:\.\d{1,3}){3}$/.test(candidate)) return true;
    const strippedLabel = candidate.replace(/^[^:\s]*[^0-9a-f:\s][^:\s]*:/, "");
    if (strippedLabel !== candidate && parseCanonicalIpv6Words(strippedLabel) !== null) {
      return true;
    }
  }
  return false;
}

function isSanitizedReason(value: string): boolean {
  return !(
    POSIX_PATH_PATTERN.test(value) ||
    MULTI_SEGMENT_PATH_PATTERN.test(value) ||
    RELATIVE_OR_HOME_PATH_PATTERN.test(value) ||
    WINDOWS_PATH_PATTERN.test(value) ||
    EMBEDDED_URL_PATTERN.test(value) ||
    CREDENTIAL_TOKEN_PATTERN.test(value) ||
    containsIpLiteral(value)
  );
}

export const AndroidSharePeerId = Schema.String.check(
  noEdgeWhitespace,
  noControlChars,
  Schema.isPattern(PEER_ID_PATTERN),
);
export type AndroidSharePeerId = typeof AndroidSharePeerId.Type;

export const AndroidShareIpAddress = Schema.String.check(
  Schema.makeFilter((value: string) => parseTunnelIpKey(value) !== null, {
    expected: "a routable unicast IPv4 or lowercase canonical IPv6 address (no CIDR or port)",
  }),
);
export type AndroidShareIpAddress = typeof AndroidShareIpAddress.Type;

export const AndroidShareHttpsOrigin = Schema.String.check(
  Schema.makeFilter(isValidHttpsOrigin, {
    expected: "a canonical non-loopback HTTPS origin without path, query, fragment, or credentials",
  }),
);
export type AndroidShareHttpsOrigin = typeof AndroidShareHttpsOrigin.Type;

export const AndroidShareProjectRoot = Schema.String.check(
  Schema.makeFilter(isValidCanonicalProjectRoot, {
    expected: "a normalized non-root absolute POSIX path without traversal segments",
  }),
);
export type AndroidShareProjectRoot = typeof AndroidShareProjectRoot.Type;

export const AndroidShareIsoDateTime = Schema.String.check(
  Schema.makeFilter(isValidIsoDateTime, {
    expected: "a valid ISO-8601 date-time string with timezone",
  }),
);
export type AndroidShareIsoDateTime = typeof AndroidShareIsoDateTime.Type;

export const AndroidShareReservationId = Schema.String.check(
  noEdgeWhitespace,
  noControlChars,
  Schema.isPattern(ENTITY_ID_PATTERN),
).pipe(Schema.brand("AndroidShareReservationId"));
export type AndroidShareReservationId = typeof AndroidShareReservationId.Type;

export const AndroidShareQueueEntryId = Schema.String.check(
  noEdgeWhitespace,
  noControlChars,
  Schema.isPattern(ENTITY_ID_PATTERN),
).pipe(Schema.brand("AndroidShareQueueEntryId"));
export type AndroidShareQueueEntryId = typeof AndroidShareQueueEntryId.Type;

export const AndroidShareSanitizedReason = TrimmedNonEmptyString.check(
  Schema.isMaxLength(ANDROID_SHARE_SANITIZED_REASON_MAX_LENGTH),
  noControlChars,
  Schema.makeFilter(isSanitizedReason, {
    expected: "a sanitized reason without filesystem paths, IP literals, URLs, or credentials",
  }),
);
export type AndroidShareSanitizedReason = typeof AndroidShareSanitizedReason.Type;

export const AndroidShareSessionDurationSeconds = Schema.Int.check(
  Schema.isBetween({
    minimum: ANDROID_SHARE_MIN_SESSION_DURATION_SECONDS,
    maximum: ANDROID_SHARE_MAX_SESSION_DURATION_SECONDS,
  }),
);
export type AndroidShareSessionDurationSeconds = typeof AndroidShareSessionDurationSeconds.Type;

const AndroidSharePolicyStruct = Schema.Struct({
  peerId: AndroidSharePeerId,
  phoneAddress: AndroidShareIpAddress,
  proxyAddress: AndroidShareIpAddress,
  serverAddress: AndroidShareIpAddress,
  origin: AndroidShareHttpsOrigin,
  projectRoot: AndroidShareProjectRoot,
  projectLabel: TrimmedNonEmptyString.check(Schema.isMaxLength(128), noControlChars),
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(128), noControlChars),
  sessionDurationSeconds: AndroidShareSessionDurationSeconds.pipe(
    Schema.withDecodingDefault(Effect.succeed(ANDROID_SHARE_DEFAULT_SESSION_DURATION_SECONDS)),
  ),
}).check(
  Schema.makeFilter((policy) => {
    const phoneKey = parseTunnelIpKey(policy.phoneAddress);
    const proxyKey = parseTunnelIpKey(policy.proxyAddress);
    const serverKey = parseTunnelIpKey(policy.serverAddress);
    if (phoneKey === null || proxyKey === null || serverKey === null) {
      return "All policy network addresses must be valid tunnel IP addresses.";
    }
    if (phoneKey === proxyKey || phoneKey === serverKey) {
      return "phoneAddress must be distinct from proxyAddress and serverAddress.";
    }
    return true;
  }),
);

const ANDROID_SHARE_POLICY_KEYS = new Set<string>(Object.keys(AndroidSharePolicyStruct.fields));

const AndroidSharePolicyInputObject = Schema.declare(
  (value): value is typeof AndroidSharePolicyStruct.Encoded => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    return Reflect.ownKeys(value).every(
      (key) => typeof key === "string" && ANDROID_SHARE_POLICY_KEYS.has(key),
    );
  },
  { expected: "an AndroidSharePolicy object with no unknown properties" },
);

/**
 * Operator-owned policy governing one shared Android phone over WireGuard.
 * Defaults to 1800s (`ANDROID_SHARE_AUTO_RENEWAL_ALLOWED === false`) and rejects unknown keys.
 */
export const AndroidSharePolicySchema = AndroidSharePolicyInputObject.pipe(
  Schema.decodeTo(AndroidSharePolicyStruct, SchemaTransformation.passthrough()),
);
export type AndroidSharePolicy = typeof AndroidSharePolicySchema.Type;
export type AndroidSharePolicyInput = typeof AndroidSharePolicySchema.Encoded;

export const ANDROID_SHARE_LIFECYCLE_STATES = [
  "not_sharing",
  "pairing",
  "ready",
  "reserved",
  "in_use",
  "released",
  "interrupted",
  "cleanup_required",
] as const;

export const AndroidShareLifecycleState = Schema.Literals(ANDROID_SHARE_LIFECYCLE_STATES);
export type AndroidShareLifecycleState = typeof AndroidShareLifecycleState.Type;

export const ANDROID_SHARE_ELIGIBILITY_BLOCKERS = [
  "airplane_mode_off",
  "non_wifi_physical_network",
  "unvalidated_network",
  "metered_wifi",
  "captive_portal",
  "blocked_or_suspended_network",
  "cellular_or_alternate_upstream_present",
  "multiple_physical_internet_paths",
  "vpn_missing",
  "vpn_missing_phone_address",
  "vpn_routes_missing_proxy_address",
  "conflicting_vpn_underlay",
  "unknown_network_state",
  "phone_locked",
  "notification_visibility_denied",
  "wrong_https_origin",
  "session_ungranted",
  "session_expired",
] as const;

/**
 * Exhaustive fail-closed eligibility blockers evaluated before starting or keeping a share session.
 */
export const AndroidShareEligibilityBlocker = Schema.Literals(ANDROID_SHARE_ELIGIBILITY_BLOCKERS);
export type AndroidShareEligibilityBlocker = typeof AndroidShareEligibilityBlocker.Type;

/** Sanitized operator-facing messages for every eligibility blocker (no IPs, paths, or secrets). */
export const ANDROID_SHARE_ELIGIBILITY_BLOCKER_MESSAGES: Readonly<
  Record<AndroidShareEligibilityBlocker, string>
> = {
  airplane_mode_off: "Enable airplane mode with Wi-Fi on before sharing this phone.",
  non_wifi_physical_network: "Connect over Wi-Fi as the sole physical network.",
  unvalidated_network: "Active Wi-Fi network has not passed internet validation.",
  metered_wifi: "Active Wi-Fi network is marked metered.",
  captive_portal: "Active Wi-Fi network requires captive-portal sign-in.",
  blocked_or_suspended_network: "Active network is blocked or suspended.",
  cellular_or_alternate_upstream_present:
    "Cellular or another non-Wi-Fi upstream network is active.",
  multiple_physical_internet_paths: "Multiple physical internet paths are active.",
  vpn_missing: "WireGuard VPN tunnel is not active.",
  vpn_missing_phone_address: "WireGuard VPN interface is missing the configured phone address.",
  vpn_routes_missing_proxy_address:
    "WireGuard VPN routes do not cover the configured proxy address.",
  conflicting_vpn_underlay: "VPN underlay conflicts with the required Wi-Fi transport.",
  unknown_network_state: "Network eligibility state could not be determined.",
  phone_locked: "Unlock the phone to share it.",
  notification_visibility_denied:
    "Allow persistent sharing notifications so active sessions stay visible.",
  wrong_https_origin: `${ANDROID_SHARE_WRONG_ORIGIN_ACTION_LABEL} to use the required HTTPS origin.`,
  session_ungranted: "Phone sharing has not been granted.",
  session_expired: "Sharing session expired; start a new session manually.",
};

/** Public/client-safe projection of the active share policy (omits `projectRoot` and tunnel IPs). */
export const AndroidSharePolicySummary = Schema.Struct({
  origin: AndroidShareHttpsOrigin,
  projectLabel: TrimmedNonEmptyString.check(Schema.isMaxLength(128), noControlChars),
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(128), noControlChars),
  enabled: Schema.Boolean,
  disabledReason: Schema.NullOr(AndroidShareSanitizedReason),
  sessionDurationSeconds: Schema.optional(AndroidShareSessionDurationSeconds),
}).check(
  Schema.makeFilter((summary) =>
    summary.enabled
      ? summary.disabledReason === null ||
        "An enabled share policy summary must have disabledReason set to null."
      : summary.disabledReason !== null ||
        "A disabled share policy summary must include a sanitized disabledReason.",
  ),
);
export type AndroidSharePolicySummary = typeof AndroidSharePolicySummary.Type;

export const AndroidShareOwnerSummary = Schema.Struct({
  threadId: ThreadId,
  threadLabel: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(256), noControlChars)),
});
export type AndroidShareOwnerSummary = typeof AndroidShareOwnerSummary.Type;

/** Client-safe reservation metadata advertised in `AndroidShareAdvertisedState` (omits `projectRoot`). */
export const AndroidShareReservationMetadata = Schema.Struct({
  reservationId: AndroidShareReservationId,
  threadId: ThreadId,
  claimedAt: AndroidShareIsoDateTime,
  expiresAt: AndroidShareIsoDateTime,
  revokedAt: Schema.NullOr(AndroidShareIsoDateTime),
}).check(
  Schema.makeFilter((reservation) => {
    const claimedMs = Date.parse(reservation.claimedAt);
    const expiresMs = Date.parse(reservation.expiresAt);
    if (expiresMs <= claimedMs) {
      return "Reservation expiresAt must be strictly after claimedAt.";
    }
    if (reservation.revokedAt !== null && Date.parse(reservation.revokedAt) < claimedMs) {
      return "Reservation revokedAt cannot precede claimedAt.";
    }
    return true;
  }),
);
export type AndroidShareReservationMetadata = typeof AndroidShareReservationMetadata.Type;

export const AndroidShareAdvertisedQueueEntry = Schema.Struct({
  threadId: ThreadId,
  threadLabel: Schema.optional(
    Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(256), noControlChars)),
  ),
  position: PositiveInt,
  requestedAt: AndroidShareIsoDateTime,
  claimExpiresAt: Schema.NullOr(AndroidShareIsoDateTime),
}).check(
  Schema.makeFilter(
    (entry) =>
      entry.claimExpiresAt === null ||
      Date.parse(entry.claimExpiresAt) > Date.parse(entry.requestedAt) ||
      "Queue entry claimExpiresAt must be strictly after requestedAt.",
  ),
);
export type AndroidShareAdvertisedQueueEntry = typeof AndroidShareAdvertisedQueueEntry.Type;

export const AndroidShareAdvertisedState = Schema.Struct({
  deviceId: DeviceId,
  policy: AndroidSharePolicySummary,
  lifecycleState: AndroidShareLifecycleState,
  eligibilityBlockers: Schema.Array(AndroidShareEligibilityBlocker),
  activeSessionExpiresAt: Schema.NullOr(AndroidShareIsoDateTime),
  owner: Schema.NullOr(AndroidShareOwnerSummary),
  reservation: Schema.NullOr(AndroidShareReservationMetadata),
  queue: Schema.Array(AndroidShareAdvertisedQueueEntry),
  updatedAt: AndroidShareIsoDateTime,
}).check(
  Schema.makeFilter((state) => {
    if (new Set(state.eligibilityBlockers).size !== state.eligibilityBlockers.length) {
      return "eligibilityBlockers must not contain duplicate entries.";
    }

    const seenThreads = new Set<string>();
    for (const [index, entry] of state.queue.entries()) {
      if (entry.position !== index + 1) {
        return "Queue positions must be contiguous 1-based FIFO ordinals.";
      }
      if (seenThreads.has(entry.threadId)) {
        return "A thread may have at most one outstanding wait entry per device.";
      }
      seenThreads.add(entry.threadId);
      if (entry.claimExpiresAt !== null && (state.lifecycleState !== "reserved" || index !== 0)) {
        return "Only queue position 1 in lifecycleState 'reserved' may carry a claimExpiresAt deadline.";
      }
    }

    const updatedMs = Date.parse(state.updatedAt);
    const activeExpiryMs =
      state.activeSessionExpiresAt === null ? null : Date.parse(state.activeSessionExpiresAt);

    if (state.lifecycleState === "not_sharing" || state.lifecycleState === "pairing") {
      if (
        state.activeSessionExpiresAt !== null ||
        state.owner !== null ||
        state.reservation !== null
      ) {
        return `State '${state.lifecycleState}' must have null activeSessionExpiresAt, owner, and reservation.`;
      }
    }

    if (
      state.lifecycleState === "ready" ||
      state.lifecycleState === "reserved" ||
      state.lifecycleState === "in_use"
    ) {
      if (
        !state.policy.enabled ||
        state.eligibilityBlockers.length > 0 ||
        activeExpiryMs === null
      ) {
        return `Live state '${state.lifecycleState}' requires enabled policy, zero blockers, and activeSessionExpiresAt.`;
      }
      if (activeExpiryMs <= updatedMs) {
        return `Live state '${state.lifecycleState}' cannot advertise an expired activeSessionExpiresAt.`;
      }
    }

    if (state.lifecycleState === "ready") {
      if (state.owner !== null || state.reservation !== null) {
        return "State 'ready' must not have an owner or active reservation.";
      }
    }

    if (state.lifecycleState === "reserved") {
      if (state.owner === null) {
        return "State 'reserved' must name the reserved owner thread.";
      }
      const head = state.queue[0];
      const hasQueueClaim =
        head !== undefined &&
        head.threadId === state.owner.threadId &&
        head.claimExpiresAt !== null;
      const hasLiveReservation =
        state.reservation !== null &&
        state.reservation.threadId === state.owner.threadId &&
        state.reservation.revokedAt === null;
      if (!hasQueueClaim && !hasLiveReservation) {
        return "State 'reserved' must carry an active claim deadline on queue[0] or an unrevoked reservation matching owner.";
      }
      if (state.reservation !== null) {
        if (
          state.reservation.threadId !== state.owner.threadId ||
          state.reservation.revokedAt !== null
        ) {
          return "State 'reserved' reservation must match owner and remain unrevoked.";
        }
        const reservationExpiryMs = Date.parse(state.reservation.expiresAt);
        if (reservationExpiryMs <= updatedMs) {
          return "State 'reserved' cannot advertise an expired reservation.";
        }
        if (activeExpiryMs !== null && reservationExpiryMs > activeExpiryMs) {
          return "Reservation expiresAt cannot exceed activeSessionExpiresAt.";
        }
        if (
          reservationExpiryMs - updatedMs > ANDROID_SHARE_CLAIM_TIMEOUT_MS ||
          reservationExpiryMs - Date.parse(state.reservation.claimedAt) >
            ANDROID_SHARE_CLAIM_TIMEOUT_MS
        ) {
          return `State 'reserved' reservation cannot exceed the ${ANDROID_SHARE_CLAIM_TIMEOUT_SECONDS}s claim window.`;
        }
      }
      if (
        state.queue.some((entry, index) => index > 0 && entry.threadId === state.owner!.threadId)
      ) {
        return "Reserved owner thread cannot appear behind another entry in the queue.";
      }
      if (head?.claimExpiresAt !== null && head !== undefined) {
        if (head.threadId !== state.owner.threadId) {
          return "Claiming queue head must match owner in state 'reserved'.";
        }
        const claimExpiryMs = Date.parse(head.claimExpiresAt);
        if (claimExpiryMs <= updatedMs) {
          return "State 'reserved' cannot advertise an expired queue claimExpiresAt.";
        }
        if (activeExpiryMs !== null && claimExpiryMs > activeExpiryMs) {
          return "Queue claimExpiresAt cannot exceed activeSessionExpiresAt.";
        }
        if (claimExpiryMs - updatedMs > ANDROID_SHARE_CLAIM_TIMEOUT_MS) {
          return `Queue claimExpiresAt cannot exceed ${ANDROID_SHARE_CLAIM_TIMEOUT_SECONDS}s from updatedAt.`;
        }
        if (
          state.reservation !== null &&
          Date.parse(state.reservation.expiresAt) !== claimExpiryMs
        ) {
          return "State 'reserved' reservation expiresAt must match queue[0].claimExpiresAt.";
        }
      }
    }

    if (state.lifecycleState === "in_use") {
      if (state.owner === null || state.reservation === null) {
        return "State 'in_use' requires both owner and reservation.";
      }
      if (
        state.reservation.threadId !== state.owner.threadId ||
        state.reservation.revokedAt !== null
      ) {
        return "State 'in_use' reservation must match owner and remain unrevoked.";
      }
      if (seenThreads.has(state.owner.threadId)) {
        return "Active owner thread cannot simultaneously wait in the same device queue.";
      }
      const reservationExpiryMs = Date.parse(state.reservation.expiresAt);
      if (reservationExpiryMs <= updatedMs) {
        return "State 'in_use' cannot advertise an expired reservation.";
      }
      if (activeExpiryMs !== null && reservationExpiryMs > activeExpiryMs) {
        return "Reservation expiresAt cannot exceed activeSessionExpiresAt.";
      }
    }

    if (
      state.lifecycleState === "released" ||
      state.lifecycleState === "interrupted" ||
      state.lifecycleState === "cleanup_required"
    ) {
      if (state.lifecycleState === "released" && state.owner !== null) {
        return "State 'released' must not retain an active owner.";
      }
      if (state.reservation !== null && state.reservation.revokedAt === null) {
        return `State '${state.lifecycleState}' cannot retain an unrevoked reservation.`;
      }
    }

    if (
      state.owner !== null &&
      state.reservation !== null &&
      state.reservation.threadId !== state.owner.threadId
    ) {
      return "Reservation threadId must match owner threadId.";
    }

    return true;
  }),
);
export type AndroidShareAdvertisedState = typeof AndroidShareAdvertisedState.Type;

export const DeviceToolWaitInput = Schema.Struct({
  deviceId: DeviceId.annotate({
    description: "Shared Android device id from `device_list`.",
  }),
  reason: Schema.optional(
    TrimmedNonEmptyString.check(
      Schema.isMaxLength(ANDROID_SHARE_WAIT_REASON_MAX_LENGTH),
      noControlChars,
    ).annotate({
      description: "Optional short reason why this thread needs the shared Android device.",
    }),
  ),
});
export type DeviceToolWaitInput = typeof DeviceToolWaitInput.Type;

export const DeviceToolWaitStatus = Schema.Literals([
  "queued",
  "already_queued",
  "ready_to_claim",
  "already_owner",
]);
export type DeviceToolWaitStatus = typeof DeviceToolWaitStatus.Type;

export const DeviceToolWaitResult = Schema.Struct({
  deviceId: DeviceId,
  status: DeviceToolWaitStatus,
  position: Schema.NullOr(PositiveInt),
  queueLength: NonNegativeInt,
  lifecycleState: AndroidShareLifecycleState,
  claimExpiresAt: Schema.NullOr(AndroidShareIsoDateTime),
  activeSessionExpiresAt: Schema.NullOr(AndroidShareIsoDateTime),
}).check(
  Schema.makeFilter((result) => {
    if (
      (result.lifecycleState === "not_sharing" || result.lifecycleState === "pairing") &&
      result.activeSessionExpiresAt !== null
    ) {
      return `Wait result in state '${result.lifecycleState}' must have null activeSessionExpiresAt.`;
    }
    if (
      (result.lifecycleState === "ready" ||
        result.lifecycleState === "reserved" ||
        result.lifecycleState === "in_use") &&
      result.activeSessionExpiresAt === null
    ) {
      return `Wait result in live state '${result.lifecycleState}' requires activeSessionExpiresAt.`;
    }
    if (result.status === "already_owner") {
      if (result.lifecycleState !== "in_use") {
        return "An 'already_owner' wait result requires lifecycleState 'in_use'.";
      }
      return (
        (result.position === null && result.claimExpiresAt === null) ||
        "An 'already_owner' wait result must have null position and claimExpiresAt."
      );
    }
    if (result.position === null) {
      return `Wait result with status '${result.status}' must include a 1-based queue position.`;
    }
    if (result.position > result.queueLength) {
      return "Wait result position cannot exceed queueLength.";
    }
    if (result.status === "ready_to_claim") {
      if (result.lifecycleState !== "reserved" || result.activeSessionExpiresAt === null) {
        return "A 'ready_to_claim' wait result requires lifecycleState 'reserved' and activeSessionExpiresAt.";
      }
      if (result.position !== 1 || result.claimExpiresAt === null) {
        return "A 'ready_to_claim' wait result must have position 1 and a non-null claimExpiresAt.";
      }
      if (Date.parse(result.claimExpiresAt) > Date.parse(result.activeSessionExpiresAt)) {
        return "Wait result claimExpiresAt cannot exceed activeSessionExpiresAt.";
      }
      return true;
    }
    if (result.claimExpiresAt !== null) {
      return `A '${result.status}' wait result must have null claimExpiresAt; use 'ready_to_claim' when claiming.`;
    }
    return true;
  }),
);
export type DeviceToolWaitResult = typeof DeviceToolWaitResult.Type;

export const DeviceToolCancelWaitInput = Schema.Struct({
  deviceId: DeviceId.annotate({
    description: "Shared Android device id whose wait entry should be cancelled.",
  }),
});
export type DeviceToolCancelWaitInput = typeof DeviceToolCancelWaitInput.Type;

export const DeviceToolCancelWaitStatus = Schema.Literals(["cancelled", "not_queued"]);
export type DeviceToolCancelWaitStatus = typeof DeviceToolCancelWaitStatus.Type;

export const DeviceToolCancelWaitResult = Schema.Struct({
  deviceId: DeviceId,
  status: DeviceToolCancelWaitStatus,
  cancelled: Schema.Boolean,
  queueLength: NonNegativeInt,
  lifecycleState: AndroidShareLifecycleState,
}).check(
  Schema.makeFilter(
    (result) =>
      result.cancelled === (result.status === "cancelled") ||
      "cancelled must be true if and only if status is 'cancelled'.",
  ),
);
export type DeviceToolCancelWaitResult = typeof DeviceToolCancelWaitResult.Type;

import { requireOptionalNativeModule, type EventSubscription } from "expo";
import { Platform } from "react-native";

import type {
  AndroidShareEligibilityBlocker,
  AndroidShareLifecycleState,
} from "../../../../../packages/contracts/src/androidShare.ts";

export type { AndroidShareEligibilityBlocker, AndroidShareLifecycleState };

export const ANDROID_SHARE_NATIVE_MODULE_NAME = "T3AndroidShare" as const;
export const ANDROID_SHARE_STATE_EVENT_NAME = "onStateChange" as const;

export interface AndroidShareNativePolicy {
  readonly phoneAddress: string;
  readonly proxyAddress: string;
  readonly origin: string;
}

export interface AndroidShareEligibilityQuery {
  readonly policy?: AndroidShareNativePolicy | null;
  readonly pairedOrigin?: string | null;
  readonly granted?: boolean;
  readonly expiresAtEpochMs?: number | null;
}

export interface AndroidShareEligibilityResult {
  readonly eligible: boolean;
  readonly blockers: ReadonlyArray<AndroidShareEligibilityBlocker>;
  readonly physicalWifiNetworkId?: number | null;
  readonly vpnNetworkId?: number | null;
}

export interface AndroidShareStartParams {
  readonly policy: AndroidShareNativePolicy;
  readonly pairedOrigin: string;
  readonly expiresAtEpochMs: number;
  readonly serverWsUrl: string;
  readonly authToken?: string | null;
  readonly deviceId?: string | null;
  readonly sessionId?: string | null;
}

export interface AndroidShareStateEvent {
  readonly lifecycleState: AndroidShareLifecycleState;
  readonly blockers: ReadonlyArray<AndroidShareEligibilityBlocker>;
  readonly activeSessionExpiresAtEpochMs: number | null;
  readonly reason: string | null;
}

export type AndroidShareStateListener = (event: AndroidShareStateEvent) => void;

interface T3AndroidShareNativeModule {
  getEligibility(params?: AndroidShareEligibilityQuery): Promise<AndroidShareEligibilityResult>;
  startSharing(params: AndroidShareStartParams): Promise<AndroidShareStateEvent>;
  stopSharing(reason?: string): Promise<AndroidShareStateEvent>;
  addListener(
    eventName: typeof ANDROID_SHARE_STATE_EVENT_NAME,
    listener: AndroidShareStateListener,
  ): EventSubscription;
}

const nativeModule =
  Platform.OS === "android"
    ? requireOptionalNativeModule<T3AndroidShareNativeModule>(ANDROID_SHARE_NATIVE_MODULE_NAME)
    : null;

const UNAVAILABLE_ELIGIBILITY: AndroidShareEligibilityResult = {
  eligible: false,
  blockers: ["unknown_network_state"],
  physicalWifiNetworkId: null,
  vpnNetworkId: null,
};

const NOOP_SUBSCRIPTION: EventSubscription = {
  remove: () => {},
};

export function isAndroidShareSupported(): boolean {
  return (
    nativeModule !== null &&
    typeof nativeModule.getEligibility === "function" &&
    typeof nativeModule.startSharing === "function" &&
    typeof nativeModule.stopSharing === "function"
  );
}

export async function getEligibility(
  params?: AndroidShareEligibilityQuery,
): Promise<AndroidShareEligibilityResult> {
  if (!nativeModule?.getEligibility) {
    return UNAVAILABLE_ELIGIBILITY;
  }
  return nativeModule.getEligibility(params);
}

export async function startSharing(
  params: AndroidShareStartParams,
): Promise<AndroidShareStateEvent> {
  if (!nativeModule?.startSharing) {
    return {
      lifecycleState: "not_sharing",
      blockers: ["unknown_network_state"],
      activeSessionExpiresAtEpochMs: null,
      reason: "Android sharing native module is unavailable.",
    };
  }
  return nativeModule.startSharing(params);
}

export async function stopSharing(reason?: string): Promise<AndroidShareStateEvent> {
  if (!nativeModule?.stopSharing) {
    return {
      lifecycleState: "not_sharing",
      blockers: [],
      activeSessionExpiresAtEpochMs: null,
      reason: reason ?? null,
    };
  }
  return nativeModule.stopSharing(reason);
}

export function addStateListener(cb: AndroidShareStateListener): EventSubscription {
  if (!nativeModule?.addListener) {
    return NOOP_SUBSCRIPTION;
  }
  return nativeModule.addListener(ANDROID_SHARE_STATE_EVENT_NAME, cb);
}

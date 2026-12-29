// @effect-diagnostics-next-line nodeBuiltinImport:off - Route reconciliation needs a synchronous SHA-256 identity before publishing inventory.
import * as NodeCrypto from "node:crypto";

/** Private discovery input. Read getprop with `adb -t` on this same ADB server. */
export interface PhysicalAdbRoute {
  readonly transport: "usb" | "wifi";
  readonly transportId: number;
  readonly serial: string;
  readonly state: string;
  readonly model: string;
  readonly properties: {
    readonly transportId: number;
    readonly "ro.serialno"?: string;
    readonly "ro.boot.serialno"?: string;
    readonly "ro.kernel.qemu"?: string;
  } | null;
}

// Keep the derived digest across inventory object spreads, never across JSON. A pair
// of self-consistent wire fields is not evidence that this route was verified.
const verifiedHardwareId = Symbol("verifiedHardwareId");

export interface PhysicalDeviceIdentity {
  readonly [verifiedHardwareId]: string;
  readonly hardwareId: string;
  readonly resourceId: `android:hw:${string}`;
}

export function isVerifiedPhysicalIdentity(row: {
  readonly [verifiedHardwareId]?: string;
  readonly hardwareId?: string;
  readonly resourceId: string;
}): row is PhysicalDeviceIdentity {
  const digest = row[verifiedHardwareId];
  return (
    digest !== undefined && row.hardwareId === digest && row.resourceId === `android:hw:${digest}`
  );
}

// A transport serial can corroborate a hardware property, never replace one. IPs,
// mDNS names, transport IDs and models must not participate in the lease key.
export function identifyPhysicalDevice(route: PhysicalAdbRoute): PhysicalDeviceIdentity | null {
  const { properties, transportId, serial, model } = route;
  if (
    route.state !== "device" ||
    !Number.isSafeInteger(transportId) ||
    transportId <= 0 ||
    properties?.transportId !== transportId ||
    properties["ro.kernel.qemu"] === "1" ||
    !serial ||
    serial.trim() !== serial ||
    serial.startsWith("emulator-")
  ) {
    return null;
  }
  const boot = properties["ro.boot.serialno"];
  const hardware = properties["ro.serialno"] || boot;
  const placeholder =
    /^(?:unknown|none|null|default|undefined|0+|f+|0123456789abcdef|emulator-.*)$/i;
  if (
    !hardware ||
    (boot && boot !== hardware) ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(hardware) ||
    placeholder.test(hardware) ||
    hardware.replace(/[-_]/g, "").toLowerCase() === model.replace(/[-_ ]/g, "").toLowerCase() ||
    (route.transport === "usb" ? serial !== hardware : serial === hardware)
  ) {
    return null;
  }
  const hardwareId = NodeCrypto.createHash("sha256").update(hardware).digest("hex");
  return { [verifiedHardwareId]: hardwareId, hardwareId, resourceId: `android:hw:${hardwareId}` };
}

type Sighting = PhysicalAdbRoute & {
  readonly abi: string;
  readonly locked: boolean;
  readonly busy: boolean;
};

/** One phone per key, retaining both transport IDs for explicit route selection. */
export function identifyPhysicalDevices(routes: readonly Sighting[]) {
  const phones = new Map<string, PhysicalDeviceIdentity & { usb?: number; wifi?: number }>();
  const byTransport = new Map<number, Sighting>();
  const serials = new Set<string>();
  let complete = true;
  for (const route of routes) {
    if (byTransport.has(route.transportId) || serials.has(route.serial)) {
      throw new Error("identity_conflict");
    }
    byTransport.set(route.transportId, route);
    serials.add(route.serial);
    const identity = identifyPhysicalDevice(route);
    if (!identity) {
      complete = false;
      continue;
    }
    const phone = phones.get(identity.resourceId);
    if (!phone) {
      phones.set(identity.resourceId, { ...identity, [route.transport]: route.transportId });
      continue;
    }
    const other = byTransport.get((phone.usb ?? phone.wifi)!)!;
    if (
      phone[route.transport] !== undefined ||
      other.model !== route.model ||
      other.abi !== route.abi ||
      other.locked !== route.locked ||
      other.busy !== route.busy
    ) {
      throw new Error("identity_conflict");
    }
    phone[route.transport] = route.transportId;
  }
  return { complete, devices: [...phones.values()] };
}

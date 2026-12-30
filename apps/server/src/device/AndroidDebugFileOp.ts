import * as SecureRandom from "effect/crypto/SecureRandom";
import type { DeviceMobileDebugFile } from "@t3tools/contracts";

/** Trusted session policy, never populated from CLI options. runAs must reject nonzero exits. */
export interface AndroidDebugMarker {
  readonly appId: string;
  readonly debuggable: boolean;
  readonly path: string;
  readonly value: string;
  /** Run sh -c with the script as one argument under Android run-as for this package. */
  runAs(appId: string, script: string): Promise<void>;
}

/** One fixed marker per binding. Keep a second link so a replacement cannot inherit ownership. */
export class AndroidDebugFileOp {
  private ownership: { token: string; fixed: boolean } | undefined;
  private readonly marker: AndroidDebugMarker;
  private readonly directory: string;
  private readonly file: string;

  constructor(marker: AndroidDebugMarker) {
    const { appId, path, value } = marker;
    if (!/^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(appId)) {
      throw new Error("Invalid Android package");
    }
    const parts = path.split("/");
    if (
      parts.shift() !== "files" ||
      !parts.length ||
      path.includes("..") ||
      parts.some((part) => !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))
    ) {
      throw new Error("Expected a relative marker path beneath files/");
    }
    if (!/^[a-zA-Z0-9_.:-]{1,256}$/.test(value)) throw new Error("Invalid debug marker value");
    this.marker = {
      appId,
      path,
      value,
      debuggable: marker.debuggable,
      runAs: marker.runAs.bind(marker),
    };
    this.file = `./${parts.pop()}`;
    // Pin the working directory before accessing either leaf, even during parent renames.
    const dir = ["files", ...parts].join("/");
    this.directory = `set -eu\nbase=$(pwd -P)\ncd -P ./${dir}\n[ "$(pwd -P)" = "$base/${dir}" ]`;
  }

  async execute(
    activeApp: string | null,
    argv: readonly string[],
  ): Promise<DeviceMobileDebugFile & { ownership?: string }> {
    const { appId, path, value, debuggable } = this.marker;
    if (!debuggable || activeApp !== appId)
      throw new Error("Expected the active debuggable package");
    const [action, flag, id, pathFlag, requestedPath, valueFlag, requestedValue] = argv;
    const fixed = argv.length === 3 && flag === "--app-id" && id === appId;
    const explicit =
      argv.length === 7 &&
      flag === "--package" &&
      id === appId &&
      pathFlag === "--path" &&
      requestedPath === path &&
      valueFlag === "--value" &&
      requestedValue === value;
    if (action === "create" && (fixed || explicit)) {
      if (this.ownership) throw new Error("Debug marker already owned");
      const ownership = SecureRandom.uuidV4Unsafe();
      const link = `./.agent-device-${ownership}`;
      // ln -T publishes atomically without replacing an existing file, directory or symlink.
      await this.marker.runAs(
        appId,
        `${this.directory}
umask 077
set -C
printf '%s' '${value}' > '${link}'
ln -T '${link}' '${this.file}' || { rm '${link}'; exit 1; }`,
      );
      this.ownership = { token: ownership, fixed };
      return { schema: 1, appId, present: true, ownership };
    }
    const owned = this.ownership;
    if (
      action !== "remove" ||
      !owned ||
      !(
        (fixed && owned.fixed) ||
        (argv.length === 3 && flag === "--ownership" && id === owned.token)
      )
    ) {
      throw new Error("Invalid debug marker request or ownership");
    }
    const link = `./.agent-device-${owned.token}`;
    await this.marker.runAs(
      appId,
      `${this.directory}
[ ! -L '${this.file}' ] && [ ! -L '${link}' ] && [ '${this.file}' -ef '${link}' ] || exit 1
rm '${this.file}' '${link}'`,
    );
    this.ownership = undefined;
    return { schema: 1, appId, present: false };
  }
}

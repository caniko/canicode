// @effect-diagnostics-next-line nodeBuiltinImport:off - ADB needs a non-PTY stdin pipe and a bounded exit receipt.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Observe the child stdin pipe finishing or failing before accepting the marker receipt.
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeUtil from "node:util";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { DeviceMobileDebugFile, DeviceMobileError } from "@t3tools/contracts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const disconnected = {
  code: "device_disconnected",
  retryable: true,
  sessionEnded: true,
} satisfies DeviceMobileError;
const transportLost =
  /device (?:['"][^'"]+['"] )?(?:not found|offline|disconnected)|no devices?\/emulators? found|transport (?:error|closed)|connection (?:reset|closed)|broken pipe|protocol fault|error: closed|failed to read (?:response from device|command)/i;

function adbFailure(error: unknown) {
  const { code, stderr = "" } = error as { code?: string | number; stderr?: string };
  // adb shell v2 returns 255 if the transport ends without an exit frame.
  if (code === 255 || code === "ECONNRESET" || code === "EPIPE" || transportLost.test(stderr)) {
    return disconnected;
  }
  // Only preserve the exit code: execFile errors include the command and device identifiers.
  if (code === 73) return new Error("Debug marker already exists", { cause: code });
  if (/not debuggable/i.test(stderr))
    return new Error("Package is not debuggable", { cause: code });
  return new Error("Android debug marker operation failed", { cause: code });
}

/** Trusted, immutable device_open policy. No target, executable or policy comes from argv. */
export interface AndroidDebugMarker {
  readonly sessionId: string;
  readonly serial: string;
  readonly signal: AbortSignal;
  readonly adbPath: string;
  /** Selected hosts route through their own SDK and pinned transport, including over SSH. */
  readonly runAdb?: (
    argv: readonly string[],
    options: { signal: AbortSignal; timeout: number; maxBuffer: number; stdin: string },
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly appId: string;
  readonly debuggable: boolean;
  readonly path: string;
  readonly value: string;
}

/** One fixed marker per binding. Keep a second link so a replacement cannot inherit ownership. */
export class AndroidDebugFileOp {
  private ownership: { token: string; fixed: boolean; inode: string } | undefined;
  private busy = false;
  private ended = false;
  private readonly marker: AndroidDebugMarker;
  private readonly directory: string;
  private readonly file: string;

  constructor(marker: AndroidDebugMarker) {
    const { appId, path, value } = marker;
    if (!marker.sessionId.trim() || !marker.serial.trim())
      throw new Error("Missing device binding");
    if (appId.length > 255 || !/^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(appId)) {
      throw new Error("Invalid Android package");
    }
    const parts = path.split("/");
    if (
      parts.shift() !== "files" ||
      !parts.length ||
      path.includes("..") ||
      parts.some((part) => part === "." || !/^[A-Za-z0-9_.-]+$/.test(part))
    ) {
      throw new Error("Expected a relative marker path beneath files/");
    }
    if (!/^[a-zA-Z0-9_.:-]{1,256}$/.test(value)) throw new Error("Invalid debug marker value");
    this.marker = { ...marker };
    this.file = `./${parts.pop()}`;
    // Pin the working directory before accessing either leaf, even during parent renames.
    this.directory = `set -eu
umask 077
base=$(pwd -P)
for part in ${["files", ...parts].join(" ")}; do
  [ ! -L "./$part" ] || exit 1
  if [ "$create" = yes ] && [ ! -d "./$part" ]; then mkdir "./$part"; fi
  cd -P "./$part"
  base="$base/$part"
  [ "$(pwd -P)" = "$base" ] || exit 1
done`;
  }

  private async invoke(args: string[], stdin: string) {
    const { adbPath, signal, runAdb } = this.marker;
    const options = { signal, timeout: 15_000, maxBuffer: 4096 };
    if (runAdb) return runAdb(args, { ...options, stdin });
    const command = exec(adbPath, args, options);
    const stream = command.child.stdin!;
    const written = NodeStreamPromises.finished(stream);
    stream.end(stdin);
    const [result] = await Promise.all([command, written]);
    return result;
  }

  private async runAs(script: string, input: string) {
    const { serial, appId, signal } = this.marker;
    // adb shell joins its arguments into one remote command. Scripts contain only
    // fixed syntax, validated path components and server-generated identifiers.
    const args = ["-s", serial, "shell", "-T", "run-as", appId, "sh", "-c", `'${script}'`];
    this.busy = true;
    try {
      const { stdout, stderr } = await this.invoke(args, input);
      if (signal.aborted || transportLost.test(stderr)) throw disconnected;
      return stdout.trim();
    } catch (error) {
      const failure = signal.aborted || error === disconnected ? disconnected : adbFailure(error);
      if (failure === disconnected) this.ended = true;
      throw failure;
    } finally {
      this.busy = false;
    }
  }

  async execute(
    activeApp: string | null,
    argv: readonly string[],
  ): Promise<DeviceMobileDebugFile & { ownership?: string; ownershipId?: string }> {
    const { appId, path, value, debuggable, signal } = this.marker;
    if (this.ended || signal.aborted) throw disconnected;
    if (this.busy) throw new Error("Debug marker operation in progress");
    // Smoke creates before launch and may clean up after process exit. run-as checks
    // the bound installed package's actual debuggability on every operation.
    if (!debuggable || (activeApp !== null && activeApp !== appId))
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
      const inode = await this.runAs(
        `create=yes
${this.directory}
file=${this.file}
link=${link}
[ ! -e "$file" ] && [ ! -L "$file" ] || exit 73
[ ! -e "$link" ] && [ ! -L "$link" ] || exit 73
IFS= read -r payload
set -C
printf %s "$payload" > "$link"
inode=$(stat -c %d:%i "$link")
ln -T "$link" "$file" || { rm "$link"; exit 73; }
echo "$inode"`,
        `${value}\n`,
      );
      if (!/^[0-9]+:[0-9]+$/.test(inode)) throw new Error("Missing debug marker receipt");
      this.ownership = { token: ownership, fixed, inode };
      return { schema: 1, appId, present: true, ownership, ownershipId: ownership };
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
    // Never unlink the public path after a stat. Move both entries out of the
    // app's way, then verify what actually moved. Restore races without clobbering.
    const stage = `./.agent-device-${SecureRandom.uuidV4Unsafe()}`;
    const receipt = await this.runAs(
      `create=no
${this.directory}
file=${this.file}
link=${link}
stage=${stage}
owned() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %d:%i "$1")" = "${owned.inode}" ]
}
owned "$file" && owned "$link" || exit 1
mkdir "$stage"
if ! mv -n "$file" "$link" "$stage/" || ! owned "$stage/$file" || ! owned "$stage/$link"; then
  for entry in "$file" "$link"; do
    if [ -e "$stage/$entry" ] || [ -L "$stage/$entry" ]; then
      mv -nT "$stage/$entry" "$entry"
    fi
  done
  rmdir "$stage"
  exit 1
fi
rm "$stage/$file" "$stage/$link"
rmdir "$stage"
for entry in "$file" "$link"; do
  [ ! -e "$entry" ] && [ ! -L "$entry" ] || exit 1
done
echo removed`,
      "",
    );
    if (receipt !== "removed") throw new Error("Missing debug marker cleanup receipt");
    this.ownership = undefined;
    return { schema: 1, appId, present: false };
  }
}

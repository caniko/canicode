export interface AndroidLaunch {
  readonly launchId: string;
  readonly packageId: string;
  readonly pid: number;
  /** Linux start ticks (field 22 of /proc/PID/stat), scoped to this PID. */
  readonly processGeneration: string;
  /** Device realtime, in logcat's seconds.nanoseconds format. */
  readonly logBoundary: string;
  /** Host epoch milliseconds at the start of the boundary sample. */
  readonly startedAt: number;
}

const MAX_LINES = 2048;
const MAX_BYTES = 512 * 1024;

// logcat -v usec truncates nanoseconds. Discard the whole boundary microsecond.
function micros(seconds: string, fraction: string) {
  return Number(seconds) * 1_000_000 + Number(fraction.slice(0, 6));
}

export async function captureAndroidLogs(
  launch: AndroidLaunch,
  adb: (args: readonly string[], maxBytes: number) => Promise<string>,
) {
  const { pid, logBoundary, startedAt } = launch;
  const boundary = /^(\d{10})\.(\d{9})$/.exec(logBoundary);
  if (!boundary || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new RangeError("Invalid Android log scope");
  }
  const start = micros(boundary[1]!, boundary[2]!);
  const dump = await adb(
    ["logcat", "-d", "-T", logBoundary, `--pid=${pid}`, "-v", "threadtime,epoch,usec"],
    MAX_BYTES,
  );
  const lines: { pid: number; timestampMs: number; text: string }[] = [];
  let complete = true;
  for (const [row] of dump.matchAll(/[^\r\n]+/g)) {
    if (/^--------- (?:beginning of|switch to) /.test(row)) continue;
    if (lines.length === MAX_LINES) return { complete: false, lines };
    const entry = /^\s*(\d{10})\.(\d{6})\s+(\d+)\s+\d+\s+[VDIWEFAS]\s+.*?: (.*)$/.exec(row);
    if (!entry) {
      complete = false;
      continue;
    }
    const time = micros(entry[1]!, entry[2]!);
    if (Number(entry[3]) !== pid || time <= start) continue;
    // The shim compares against the host clock. Filter in device time first.
    lines.push({
      pid,
      timestampMs: startedAt + Math.floor((time - start) / 1000),
      text: entry[4]!,
    });
  }
  return { complete, lines };
}

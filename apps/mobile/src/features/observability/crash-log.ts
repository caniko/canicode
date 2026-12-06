import { File, Paths } from "expo-file-system";

import type { StartupCrashRecord } from "../diagnostics/crash-log-model";

const MAX_RECORDS = 20;
const MAX_DETAIL_LENGTH = 16_384;
export const CRASH_LOG_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const CRASH_LOG_FILENAME = "canicode-crash-log.json";
// App cache stays out of OS backups; the system may evict these diagnostics.
const crashLogFile = () => new File(Paths.cache, CRASH_LOG_FILENAME);

export function readLocalCrashRecords(now = Date.now()): readonly StartupCrashRecord[] {
  const file = crashLogFile();
  if (!file.exists) return [];
  const records = JSON.parse(file.textSync()) as StartupCrashRecord[];
  return records.filter((record) => record.timestamp >= now - CRASH_LOG_WINDOW_MS);
}

export function recordLocalCrash(error: unknown, componentStack?: string): void {
  try {
    const timestamp = Date.now();
    const description = String(error).slice(0, MAX_DETAIL_LENGTH);
    const stack = error instanceof Error ? (error.stack ?? description) : description;
    const detail = `${stack}${componentStack ? `\nComponent stack:${componentStack}` : ""}`.slice(
      0,
      MAX_DETAIL_LENGTH,
    );
    const frames = detail
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("at "));
    let previous: readonly StartupCrashRecord[] = [];
    try {
      previous = readLocalCrashRecords(timestamp);
    } catch {
      // A stopped write must not prevent the next crash from being recorded.
    }
    const records = [
      { timestamp, description, frames, detail },
      ...previous.slice(0, MAX_RECORDS - 1),
    ];
    // React Native may terminate the process as soon as its original handler returns.
    crashLogFile().writeSync(JSON.stringify(records));
  } catch (cause) {
    console.warn("[diagnostics] could not write the local crash log", cause);
  }
}

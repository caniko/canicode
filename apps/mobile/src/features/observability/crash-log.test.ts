import { afterEach, expect, it, vi } from "vite-plus/test";

import { CRASH_LOG_WINDOW_MS, readLocalCrashRecords, recordLocalCrash } from "./crash-log";

const disk = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///sandbox" },
  File: class {
    get exists() {
      return disk.value !== undefined;
    }
    textSync() {
      return disk.value;
    }
    writeSync(value: string) {
      disk.value = value;
    }
  },
}));

afterEach(() => {
  disk.value = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("stores fatal JavaScript errors before the original React Native handler takes over", async () => {
  const timestamp = new Date("2026-03-10T00:00:00Z").getTime();
  vi.useFakeTimers({ now: timestamp });
  const original = vi.fn(() => {
    expect(readLocalCrashRecords(timestamp)[0]?.description).toBe("Error: boot failure");
  });
  const install = vi.fn<(handler: (error: Error, isFatal: boolean) => void) => void>();
  // The entry installs its handler at import time, after the test supplies React Native's global.
  vi.stubGlobal("ErrorUtils", { getGlobalHandler: () => original, setGlobalHandler: install });
  await import("./observe");
  const handler = install.mock.calls[0]![0];
  const error = new Error("boot failure");
  handler(error, true);
  expect(original).toHaveBeenCalledWith(error, true);
  expect(readLocalCrashRecords(timestamp + CRASH_LOG_WINDOW_MS + 1)).toEqual([]);
});

it("replaces an interrupted crash-log write and retains the most recent errors", () => {
  const timestamp = new Date("2026-03-10T00:00:00Z").getTime();
  vi.useFakeTimers({ now: timestamp });
  disk.value = '{"timestamp":';
  for (let index = 0; index < 21; index++) {
    recordLocalCrash(new Error(`render failure ${index}`), "\n  at ConnectionScreen");
  }
  const records = readLocalCrashRecords(timestamp);
  expect(records.map((record) => record.description)).toEqual(
    Array.from({ length: 20 }, (_, index) => `Error: render failure ${20 - index}`),
  );
  expect(records[0]?.detail).toContain("Component stack:\n  at ConnectionScreen");
});

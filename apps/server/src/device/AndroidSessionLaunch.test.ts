import { describe, expect, it, vi } from "vite-plus/test";
import { AndroidSessionLaunch, type AndroidSessionBinding } from "./AndroidSessionLaunch.ts";

const app = "com.veyr.pandaclimber.smoke";
const serial = "emulator-5556";
const boundary = "1798650100.123456789";
const disconnected = { code: "device_disconnected", retryable: true, sessionEnded: true };

function device() {
  const state = {
    pid: "411",
    nextPid: "521",
    ticks: "89342",
    resumed: app,
    focused: app,
    locked: false,
    lockKey: "isKeyguardShowing",
    held: true,
    logcat: "",
    sample: boundary,
    disconnectOn: "",
  };
  const lifetime = new AbortController();
  const runAdb = vi.fn<NonNullable<AndroidSessionBinding["runAdb"]>>(async (argv) => {
    const command = argv.slice(2).join(" ");
    if (command === state.disconnectOn) {
      throw Object.assign(new Error("adb failed"), {
        code: 1,
        stderr: `adb: device '${serial}' not found`,
      });
    }
    let stdout: string;
    switch (command) {
      case `shell pidof ${app}`:
        if (!state.pid)
          throw Object.assign(new Error("pidof"), { code: 1, stderr: "", stdout: "" });
        stdout = `${state.pid}\n`;
        break;
      case `shell cat /proc/${state.pid}/stat`:
        stdout = `${state.pid} (main ) thread) S ${"0 ".repeat(18)}${state.ticks} 42\n`;
        break;
      case "shell date +%s.%N":
        stdout = `${state.sample}\n`;
        break;
      case `shell am force-stop --user current ${app}`:
        state.pid = "";
        stdout = "";
        break;
      case `shell am start --user current -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p ${app}`:
        state.pid = state.nextPid;
        stdout = `Starting: Intent { pkg=${app} }`;
        break;
      case "shell dumpsys activity activities":
        stdout = `topResumedActivity=ActivityRecord{abcd u0 ${state.resumed}/.MainActivity t2}\n`;
        break;
      case "shell dumpsys window":
        stdout = `mCurrentFocus=Window{cafe u0 ${state.focused}/.MainActivity}\n ${state.lockKey}=${state.locked}`;
        break;
      default:
        if (argv[3] === "cat") {
          throw Object.assign(new Error("cat"), { code: 1, stderr: "No such file or directory" });
        }
        if (argv[2] !== "logcat") throw new Error(`Unexpected command: ${command}`);
        stdout = state.logcat;
    }
    return { stdout, stderr: "" };
  });
  const session = new AndroidSessionLaunch({
    serial,
    hostId: "local",
    sessionId: "bound-session",
    signal: lifetime.signal,
    leaseHeld: () => state.held,
    runAdb,
  });
  return { session, state, runAdb, lifetime };
}

describe("bound Android launch", () => {
  it("samples device time before force-stop and publishes only a fresh PID and generation", async () => {
    const { session, state, runAdb } = device();
    expect(await session.status()).toMatchObject({
      appId: null,
      pid: null,
      running: false,
      locked: false,
    });
    session.installed(app);
    expect(await session.status()).toMatchObject({
      appId: app,
      pid: 411,
      running: true,
      launchId: null,
    });
    const first = await session.relaunch(app);
    expect(first).toEqual({
      schema: 1,
      appId: app,
      packageId: app,
      launchId: expect.stringMatching(/\S/),
      pid: 521,
      processGeneration: "521:89342",
      logBoundary: boundary,
      startedAt: expect.any(Number),
    });
    const commands = runAdb.mock.calls.map(([args]) => args.slice(2, 4).join(" "));
    expect(
      commands.slice(commands.indexOf("shell date"), commands.indexOf("shell date") + 4),
    ).toEqual(["shell date", "shell am", "shell am", "shell pidof"]);
    state.nextPid = "618";
    state.sample = "1798650102.899000000";
    const second = await session.relaunch(app);
    expect(second).toMatchObject({ pid: 618, logBoundary: state.sample });
    expect(second.launchId).not.toBe(first.launchId);
    expect(second.processGeneration).not.toBe(first.processGeneration);
    await expect(session.mobileLogs(first.launchId)).rejects.toMatchObject({
      code: "invalid_request",
    });
    expect(await session.status()).toMatchObject({
      launchId: second.launchId,
      pid: 618,
      running: true,
    });
    for (const [argv] of runAdb.mock.calls) expect(argv.slice(0, 2)).toEqual(["-s", serial]);
  });

  it("waits through the old PID and an absent process instead of attributing either to open", async () => {
    const { session, runAdb } = device();
    const invoke = runAdb.getMockImplementation()!;
    let polls = 0;
    runAdb.mockImplementation(async (args, options) => {
      if (args[3] === "pidof") {
        polls++;
        if (polls === 2) return { stdout: "411\n", stderr: "" };
        if (polls === 3) return { stdout: "", stderr: "" };
      }
      return invoke(args, options);
    });
    expect((await session.relaunch(app)).pid).toBe(521);
    expect(polls).toBe(4);
  });

  it("does not reuse a session PID from before the immediately preceding launch", async () => {
    const { session, state, runAdb } = device();
    expect((await session.relaunch(app)).pid).toBe(521);
    state.nextPid = "618";
    expect((await session.relaunch(app)).pid).toBe(618);
    state.nextPid = "521";
    state.ticks = "97500";
    const invoke = runAdb.getMockImplementation()!;
    let reused = false;
    runAdb.mockImplementation(async (args, options) => {
      if (args[3] === "pidof" && state.pid === "521") {
        if (reused) state.pid = "705";
        reused = true;
      }
      return invoke(args, options);
    });
    expect((await session.relaunch(app)).pid).toBe(705);
  });

  it("probes generation and pidof concurrently within one sub-second status budget", async () => {
    const { session, runAdb } = device();
    await session.relaunch(app);
    const invoke = runAdb.getMockImplementation()!;
    const ready = Promise.withResolvers<void>();
    runAdb.mockClear();
    runAdb.mockImplementation(async (args, options) => {
      if (args[3] === "pidof" || args[3] === "cat") await ready.promise;
      return invoke(args, options);
    });
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const sample = session.status();
      vi.advanceTimersByTime(600);
      ready.resolve();
      expect(await sample).toMatchObject({ running: true, foreground: true });
      expect(runAdb.mock.calls.map(([, options]) => options.timeout)).toEqual([900, 900, 900, 900]);

      const late = session.status();
      vi.advanceTimersByTime(1000);
      await expect(late).rejects.toMatchObject({ code: "internal" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["mShowingLockscreen", "showingLockscreen"])("reads %s on every status", async (key) => {
    const { session, state } = device();
    await session.relaunch(app);
    state.lockKey = key;
    expect(await session.status()).toMatchObject({ locked: false, foreground: true });
    state.locked = true;
    expect(await session.status()).toMatchObject({ locked: true, foreground: false });
  });

  it("rechecks focus, lock, top resumed activity and liveness for every sample", async () => {
    const { session, state } = device();
    const opened = await session.relaunch(app);
    expect(await session.status()).toEqual({
      schema: 1,
      platform: "android",
      hostId: "local",
      sessionId: "bound-session",
      leaseHeld: true,
      sessionOwned: true,
      healthy: true,
      locked: false,
      renderer: null,
      appId: app,
      launchId: opened.launchId,
      pid: opened.pid,
      launchedAtMs: opened.startedAt,
      running: true,
      foreground: true,
    });
    state.focused = "com.android.permissioncontroller";
    expect(await session.status()).toMatchObject({ running: true, foreground: false });
    state.focused = app;
    state.locked = true;
    expect(await session.status()).toMatchObject({ locked: true, foreground: false });
    state.locked = false;
    expect((await session.status()).foreground).toBe(true);
    state.resumed = `${app}.other`;
    expect(await session.status()).toMatchObject({ running: true, foreground: false });
    state.pid = "";
    expect(await session.status()).toMatchObject({ pid: null, running: false, foreground: false });
    state.held = false;
    await expect(session.status()).rejects.toMatchObject({ code: "device_busy" });
  });

  it("does not adopt a restart or a recycled PID", async () => {
    const { session, state } = device();
    const { launchId } = await session.relaunch(app);
    state.pid = "811";
    expect(await session.status()).toMatchObject({ running: false, foreground: false });
    state.pid = "521";
    state.ticks = "91201";
    expect(await session.status()).toMatchObject({ running: false, foreground: false });
    await expect(session.mobileLogs(launchId)).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("excludes pre-boundary, same-microsecond and foreign PID lines even when adb returns them", async () => {
    const { session, state, runAdb } = device();
    const { launchId, pid, startedAt } = await session.relaunch(app);
    state.logcat = [
      "--------- beginning of main",
      "1798650099.999999 521 523 I Veyr: VEYR_READY ms=9 profile=stale",
      "1798650100.123456 521 521 I Veyr: VEYR_READY ms=7 profile=equal",
      "1798650100.123457 411 521 I Veyr: VEYR_READY ms=8 profile=foreign",
      "1798650100.123457 521 522 I Veyr    : renderer=Vulkan",
      "1798650100.127456 521 523 I Veyr: VEYR_READY ms=4 profile=smoke",
      "",
    ].join("\r\n");
    expect(await session.mobileLogs(launchId)).toEqual({
      schema: 1,
      launchId,
      complete: true,
      lines: ["renderer=Vulkan", "VEYR_READY ms=4 profile=smoke"],
    });
    expect(await session.logs({ launchId, pid, launchedAtMs: startedAt })).toEqual({
      complete: true,
      lines: [
        { pid, timestampMs: startedAt, text: "renderer=Vulkan" },
        { pid, timestampMs: startedAt + 4, text: "VEYR_READY ms=4 profile=smoke" },
      ],
    });
    expect(runAdb).toHaveBeenCalledWith(
      ["-s", serial, "logcat", "-d", "-T", boundary, "--pid=521", "-v", "threadtime,epoch,usec"],
      expect.objectContaining({ maxBuffer: 512 * 1024, timeout: 3000 }),
    );
  });

  it("never reports truncated or malformed output as complete", async () => {
    const { session, state } = device();
    const { launchId } = await session.relaunch(app);
    state.logcat =
      "--------- beginning of main\n" + "1798650101.111111 521 521 I Tag: message\n".repeat(2050);
    const logs = await session.mobileLogs(launchId);
    expect(logs.complete).toBe(false);
    expect(logs.lines).toHaveLength(2048);
    state.logcat = "VEYR_READY ms=1 profile=unscoped\n";
    expect(await session.mobileLogs(launchId)).toMatchObject({ complete: false, lines: [] });
  });

  it("rejects an unknown or mismatched launch without reading any logs", async () => {
    const { session, runAdb } = device();
    const { launchId, startedAt } = await session.relaunch(app);
    runAdb.mockClear();
    await expect(session.mobileLogs("other")).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      session.logs({ launchId, pid: 411, launchedAtMs: startedAt }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(runAdb).not.toHaveBeenCalled();
  });

  it("rejects shell syntax and malformed PID output before invoking further shell commands", async () => {
    const { session, state, runAdb } = device();
    for (const id of [`${app}; echo x`, `${app} --serial other`, `-s`, `${app}\n`]) {
      await expect(session.relaunch(id)).rejects.toMatchObject({ code: "invalid_request" });
    }
    expect(runAdb).not.toHaveBeenCalled();
    state.pid = "521; echo x";
    await expect(session.relaunch(app)).rejects.toMatchObject({ code: "internal" });
    expect(runAdb).toHaveBeenCalledTimes(1);
  });

  it("ends the session on transport loss mid-status, not a false process death", async () => {
    const { session, state, runAdb } = device();
    await session.relaunch(app);
    state.disconnectOn = "shell dumpsys window";
    await expect(session.status()).rejects.toEqual(disconnected);
    runAdb.mockClear();
    await expect(session.status()).rejects.toEqual(disconnected);
    expect(runAdb).not.toHaveBeenCalled();
  });

  it.each([
    { code: 1, stderr: "adb: error: write failed: Broken pipe" },
    { code: "EPIPE", stderr: "" },
  ])("maps a broken ADB pipe ($code) to a terminal disconnect", async (failure) => {
    const { session, runAdb } = device();
    await session.relaunch(app);
    runAdb.mockRejectedValueOnce(failure);
    await expect(session.status()).rejects.toEqual(disconnected);
    await expect(session.status()).rejects.toEqual(disconnected);
  });

  it("does not return captured logs after revocation while adb is reading", async () => {
    const { session, runAdb, lifetime } = device();
    const { launchId } = await session.relaunch(app);
    runAdb.mockImplementationOnce(async () => {
      lifetime.abort();
      return { stdout: "1798650101.000000 521 521 I Tag: secret", stderr: "" };
    });
    await expect(session.mobileLogs(launchId)).rejects.toEqual(disconnected);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The health check asks the slicer for `--help` to read its version. Run
// synchronously, that blocked the event loop for up to 5 s on every probe and
// stalled every slice the sidecar was serving; a farm under load then took
// the stall for a sidecar that did not answer. These pin the check as an
// asynchronous child with a short memory.

const execFileMock = vi.fn();

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const execFile = (...args: unknown[]) => execFileMock(...args);
  return { ...actual, default: { ...actual, execFile }, execFile };
});

// The setup file has loaded the service with the real child_process already.
vi.resetModules();
const { checkHealth, forgetSlicerCheck } = await import(
  "../../src/routes/health/health.service"
);
const { SIDECAR_VERSION } = await import("../../src/version");

const ORIGINAL_ENV = { ...process.env };

type Callback = (error: Error | null, stdout: string, stderr: string) => void;

function answerAfter(ms: number, stdout = "BambuStudio-02.09.02.62:\nUsage: ...") {
  execFileMock.mockImplementation(
    (_file: string, _args: string[], _opts: unknown, cb: Callback) => {
      setTimeout(() => cb(null, stdout, ""), ms);
    },
  );
}

beforeEach(() => {
  execFileMock.mockReset();
  forgetSlicerCheck();
  // Any file that exists and may be run: the child itself is the mock.
  process.env.ORCASLICER_PATH = process.execPath;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("the slicer check of GET /health", () => {
  it("reads the version from an asynchronous child", async () => {
    answerAfter(1);
    const health = await checkHealth();
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0][1]).toEqual(["--help"]);
    expect(health.checks.orcaslicer).toMatchObject({ available: true, version: "02.09.02.62" });
  });

  it("leaves the event loop free while the slicer answers", async () => {
    answerAfter(50);
    let ranMeanwhile = false;
    setImmediate(() => {
      ranMeanwhile = true;
    });
    const pending = checkHealth();
    await new Promise((r) => setTimeout(r, 10));
    expect(ranMeanwhile).toBe(true);
    await pending;
  });

  it("runs --help once for two checks within 30 s", async () => {
    answerAfter(1);
    await checkHealth();
    await checkHealth();
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("asks again once the memory is older than 30 s", async () => {
    answerAfter(1);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await checkHealth();
    clock.mockReturnValue(now + 30_001);
    await checkHealth();
    clock.mockRestore();
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it("a --help that ran out of time is unhealthy and still names the wrapper", async () => {
    execFileMock.mockImplementation(
      (_file: string, _args: string[], _opts: unknown, cb: Callback) => {
        const err = Object.assign(new Error("spawn timed out"), { killed: true, signal: "SIGTERM" });
        setTimeout(() => cb(err, "", ""), 1);
      },
    );
    const health = await checkHealth();
    expect(health.status).toBe("unhealthy");
    expect(health.sidecarVersion).toBe(SIDECAR_VERSION);
    expect(health.checks.orcaslicer.available).toBe(false);
    expect(health.checks.orcaslicer.error).toContain("timed out");
  });

  it("a slicer that exits non-zero says so", async () => {
    execFileMock.mockImplementation(
      (_file: string, _args: string[], _opts: unknown, cb: Callback) => {
        const err = Object.assign(new Error("Command failed"), { code: 3 });
        setTimeout(() => cb(err, "", ""), 1);
      },
    );
    const health = await checkHealth();
    expect(health.checks.orcaslicer.error).toMatch(/exited with code 3/);
  });
});

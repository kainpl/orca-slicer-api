import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { SlicerEnded, endAllSlicers, runSlicer, signedExitCode, slicersGiveWay } from "../../src/routes/slicing/slicer-process";

// The stand-in slicer is Node itself with a script, so these run everywhere.
let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "slicer-process-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const script = async (body: string) => {
  const file = path.join(dir, "slicer.cjs");
  await fs.writeFile(file, body);
  return [file];
};

const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((done) => setTimeout(done, 25));
  expect(condition()).toBe(true);
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Writes its pid once it runs, then never ends by itself.
const ENDLESS = `
  require("fs").writeFileSync(__dirname + "/pid.tmp", String(process.pid));
  require("fs").renameSync(__dirname + "/pid.tmp", __dirname + "/pid");
  setInterval(() => {}, 1000);
`;

describe("runSlicer", () => {
  it("answers what the slicer wrote and how it ended", async () => {
    const args = await script(`
      process.stdout.write("out");
      process.stderr.write("Мій кубик");
      process.exitCode = 7;
    `);
    const run = await runSlicer(process.execPath, args, { tmpDir: dir });
    expect(run).toEqual({ stdout: "out", stderr: "Мій кубик", exitCode: 7, signal: null });
  });

  it("gives the slicer a temporary folder that goes with the slice", async () => {
    const tmpDir = path.join(dir, "own");
    const args = await script(`process.stdout.write(JSON.stringify([require("os").tmpdir(), process.env.TMPDIR]))`);
    const run = await runSlicer(process.execPath, args, { tmpDir });
    expect(JSON.parse(run.stdout)).toEqual([tmpDir, tmpDir]);
    expect(existsSync(tmpDir)).toBe(true);
  });

  it("ends the slicer when the caller goes away", async () => {
    const args = await script(ENDLESS);
    const caller = new AbortController();
    const run = runSlicer(process.execPath, args, { tmpDir: dir, signal: caller.signal });
    await waitFor(() => existsSync(path.join(dir, "pid")));
    const pid = Number(await fs.readFile(path.join(dir, "pid"), "utf-8"));
    expect(alive(pid)).toBe(true);
    caller.abort();
    await expect(run).rejects.toBeInstanceOf(SlicerEnded);
    expect(alive(pid)).toBe(false);
  });

  it("starts nothing for a caller that is gone already", async () => {
    const args = await script(ENDLESS);
    await expect(
      runSlicer(process.execPath, args, { tmpDir: dir, signal: AbortSignal.abort() }),
    ).rejects.toBeInstanceOf(SlicerEnded);
    expect(existsSync(path.join(dir, "pid"))).toBe(false);
  });

  it("ends every slicer when the wrapper stops", async () => {
    const args = await script(ENDLESS);
    const run = runSlicer(process.execPath, args, { tmpDir: dir });
    await waitFor(() => existsSync(path.join(dir, "pid")));
    endAllSlicers();
    await expect(run).rejects.toBeInstanceOf(SlicerEnded);
  });

  it("gives way to the other programs of the computer when told to", async () => {
    // Asked a moment after the start: the priority is set once the process exists.
    const args = await script(`setTimeout(() => process.stdout.write(String(require("os").getPriority())), 300)`);
    const usual = await runSlicer(process.execPath, args, { tmpDir: dir });
    slicersGiveWay();
    try {
      const lowered = await runSlicer(process.execPath, args, { tmpDir: dir });
      expect(Number(usual.stdout)).toBe(os.getPriority());
      expect(Number(lowered.stdout)).toBe(os.constants.priority.PRIORITY_BELOW_NORMAL);
    } finally {
      slicersGiveWay(false);
    }
    // Two programs started one after the other: seconds each on a busy computer.
  }, 30_000);

  it("a program that is not there is its own failure", async () => {
    await expect(runSlicer(path.join(dir, "nothing"), [], { tmpDir: dir })).rejects.toThrow(/ENOENT/);
  });
});

describe("signedExitCode", () => {
  it("reads a Windows exit code as the number the slicer returned", () => {
    // Windows keeps all 32 bits: -50 (CLI_NO_SUITABLE_OBJECTS) comes back as 4294967246.
    expect(signedExitCode(4294967246)).toBe(-50);
    expect(signedExitCode(0)).toBe(0);
    expect(signedExitCode(1)).toBe(1);
    expect(signedExitCode(0xc0000005)).toBe(-1073741819);
    expect(signedExitCode(null)).toBeNull();
  });
});

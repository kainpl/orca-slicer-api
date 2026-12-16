import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";

// The progress FIFO's read end cannot be opened (here: no descriptors left).
// The slicer must then not be told of the pipe: both slicers would retry the
// open for about a second against a FIFO nobody reads.
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  const openSync: typeof actual.openSync = (file, flags, mode) => {
    if (String(file).endsWith("progress.fifo") && flags === (actual.constants.O_RDONLY | actual.constants.O_NONBLOCK)) {
      throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
    }
    return actual.openSync(file, flags, mode);
  };
  return { ...actual, default: { ...actual, openSync }, openSync };
});

// The setup file has loaded the service with the real fs already.
vi.resetModules();
const { sliceModel } = await import("../../src/routes/slicing/slicing.service");
const { fifoOpenBlocks } = await import("./fifo-open-guard");

// Linux only, the sidecar's platform (FIFOs; the stand-in slicer is a Node
// script run as a program). A blocking FIFO open would hang this file; the
// reader's spec names that failure.
describe.runIf(process.platform === "linux" && !fifoOpenBlocks())("a progress FIFO that cannot be read", () => {
  let dir: string;
  let savedPath: string | undefined;
  let savedFlavor: string | undefined;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "progress-fallback-"));
    const fake = path.join(dir, "fake-slicer.js");
    await fs.writeFile(
      fake,
      [
        "#!/usr/bin/env node",
        'const fs = require("fs");',
        "const args = process.argv.slice(2);",
        'const out = args[args.indexOf("--outputdir") + 1];',
        'fs.writeFileSync(out + "/plate_1.gcode", args.includes("--pipe") ? "pipe" : "no-pipe");',
      ].join("\n"),
      { mode: 0o755 },
    );
    savedPath = process.env.ORCASLICER_PATH;
    savedFlavor = process.env.SLICER_FLAVOR;
    process.env.ORCASLICER_PATH = fake;
    process.env.SLICER_FLAVOR = "orca";
  });
  afterEach(async () => {
    if (savedPath === undefined) delete process.env.ORCASLICER_PATH;
    else process.env.ORCASLICER_PATH = savedPath;
    if (savedFlavor === undefined) delete process.env.SLICER_FLAVOR;
    else process.env.SLICER_FLAVOR = savedFlavor;
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("slices without --pipe", async () => {
    const result = await sliceModel(Buffer.from("solid cube\nendsolid cube\n"), "cube.stl", {
      requestId: "no-reader",
    });
    try {
      expect(await fs.readFile(result.gcodes[0], "utf-8")).toBe("no-pipe");
    } finally {
      await fs.rm(result.workdir, { recursive: true, force: true });
    }
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { AppError } from "../../src/middleware/error";
import { sliceModel } from "../../src/routes/slicing/slicing.service";

// A refusal through the whole slice path: the CLI exits non-zero after
// writing result.json and, when it is OrcaSlicer, its journal to --logfile.
// The answer keeps its message and details and adds the coded fields; only
// OrcaSlicer is handed --logfile.
//
// Linux only, the sidecar's platform: the stand-in slicer is a Node script
// run as a program.
describe.runIf(process.platform === "linux")("a coded CLI refusal", () => {
  let dir: string;
  let savedPath: string | undefined;
  let savedFlavor: string | undefined;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "cli-refused-"));
    const fake = path.join(dir, "fake-slicer.js");
    await fs.writeFile(
      fake,
      [
        "#!/usr/bin/env node",
        'const fs = require("fs");',
        "const args = process.argv.slice(2);",
        'const out = args[args.indexOf("--outputdir") + 1];',
        'const log = args.indexOf("--logfile");',
        'if (log >= 0) fs.writeFileSync(args[log + 1], "invalid plate id 2, total 1\\n");',
        "fs.writeFileSync(out + \"/result.json\", JSON.stringify({",
        "  return_code: -2, plate_index: 0,",
        '  error_string: log >= 0 ? "Invalid parameters" : "argv " + args.join(" "),',
        "}));",
        'process.stdout.write("run found error, return -2, exit...\\n");',
        "process.exit(254);",
      ].join("\n"),
      { mode: 0o755 },
    );
    savedPath = process.env.ORCASLICER_PATH;
    savedFlavor = process.env.SLICER_FLAVOR;
    process.env.ORCASLICER_PATH = fake;
  });

  afterEach(async () => {
    if (savedPath === undefined) delete process.env.ORCASLICER_PATH;
    else process.env.ORCASLICER_PATH = savedPath;
    if (savedFlavor === undefined) delete process.env.SLICER_FLAVOR;
    else process.env.SLICER_FLAVOR = savedFlavor;
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function refusal(): Promise<AppError> {
    try {
      await sliceModel(Buffer.from("solid cube\nendsolid cube\n"), "cube.stl", {
        exportType: "3mf",
        plate: "2",
      });
    } catch (error) {
      return error as AppError;
    }
    throw new Error("the slice did not fail");
  }

  it("answers OrcaSlicer's journal as the slicer's words", async () => {
    process.env.SLICER_FLAVOR = "orca";
    const error = await refusal();
    expect(error).toBeInstanceOf(AppError);
    expect(error.status).toBe(500);
    expect(error.message).toBe("Slicing failed with error from slicer: Invalid parameters");
    expect(error.causeMessage).toBe(
      "Slicer process failed (exit code 254)\nstdout: run found error, return -2, exit...",
    );
    expect(error.code).toBe("cli_refused");
    expect(error.fields).toEqual({
      return_code: "-2",
      plate_index: "0",
      slicer: "orca",
      error_string: "Invalid parameters",
      diagnostic: "invalid plate id 2, total 1",
    });
  });

  it("hands BambuStudio no --logfile", async () => {
    process.env.SLICER_FLAVOR = "bambu";
    const error = await refusal();
    expect(error.message).not.toContain("--logfile");
    expect(error.fields).toMatchObject({ slicer: "bambu", diagnostic: null });
  });
});

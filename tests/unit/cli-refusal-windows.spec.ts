import { describe, expect, it } from "vitest";
import { cleanSlicerText, cliRefusal, type CliRun } from "../../src/routes/slicing/cli-refusal";

const WORKDIR = String.raw`C:\ProgramData\BamDude\data\slicer-local\run\1a2b\tmp\slice-AbC123`;

// What OrcaSlicer 2.5.4 answers on Windows for a plate too big for the bed:
// no result.json, the exit code whole, the reason on stderr.
const run = (over: Partial<CliRun> = {}): CliRun => ({
  slicer: "orca",
  stdout: "",
  stderr: "Nothing to be sliced, Either the print is empty or no object is fully inside the print volume before apply.\n",
  cliLog: null,
  resultJson: null,
  exitCode: -50,
  workdir: WORKDIR,
  ...over,
});

describe("a refusal of a Windows slicer without result.json", () => {
  it("is coded by the exit", () => {
    const refusal = cliRefusal(run(), "m", "d");
    expect(refusal).toMatchObject({
      status: 500,
      message: "m",
      code: "cli_refused",
      fields: { return_code: "-50", plate_index: "0", slicer: "orca", error_string: "" },
    });
    expect(refusal?.fields?.diagnostic).toMatch(/^Nothing to be sliced/);
  });

  it.each([
    ["a crash (0xC0000005)", -1073741819],
    ["an answer any program gives", 1],
    ["no exit code", null],
  ])("%s is no refusal", (_name, exitCode) => {
    expect(cliRefusal(run({ exitCode }), "m", "d")).toBeNull();
  });

  it("result.json, where there is one, has the word", () => {
    const resultJson = { return_code: -6, error_string: "x", plate_index: 2 };
    expect(cliRefusal(run({ resultJson }), "m", "d")?.fields).toMatchObject({ return_code: "-6", plate_index: "2" });
  });
});

describe("Windows paths in the slicer's words", () => {
  it.each([
    [String.raw`can not open ${WORKDIR}\input\Мій кубик.stl`, "can not open Мій кубик.stl"],
    [`can not open ${WORKDIR.replaceAll("\\", "/")}/input/a.stl`, "can not open a.stl"],
    [`can not open ${WORKDIR.replaceAll("\\", "\\\\").toLowerCase()}\\\\output\\\\a.3mf`, "can not open a.3mf"],
    [String.raw`log ${WORKDIR}\cli.log`, "log cli.log"],
    ["C:\\other\\a.stl", "C:\\other\\a.stl"],
  ])("%s", (text, expected) => {
    expect(cleanSlicerText(text, WORKDIR)).toBe(expected);
  });
});

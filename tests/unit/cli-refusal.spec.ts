import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "fs";
import * as path from "path";
import {
  CLI_REFUSED,
  cleanSlicerText,
  cliDiagnostic,
  cliLogPath,
  cliRefusal,
  cliSlicer,
  type CliRun,
} from "../../src/routes/slicing/cli-refusal";

// The slicer's own words about a refusal: stderr first, then the plate's
// warning in result.json, then the last error record of the CLI's journal
// (BambuStudio's stdout, OrcaSlicer's --logfile). The fixtures are cut from
// live answers of both sidecar images (the spec consilium's evidence,
// slicer-cli-refusals-2026-12-18); each names its source and the words a
// person should read, or null when the slicer said nothing worth showing.

const FIXTURES = path.join(__dirname, "..", "files", "cli-refusals");

interface Fixture extends CliRun {
  source: string;
  expected: string | null;
}

const fixtures: [string, Fixture][] = readdirSync(FIXTURES)
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => [
    name.replace(/\.json$/, ""),
    JSON.parse(readFileSync(path.join(FIXTURES, name), "utf8")) as Fixture,
  ]);

const W = "/tmp/slice-AbCdEf";

function run(over: Partial<CliRun>): CliRun {
  return {
    slicer: "orca",
    stdout: "run found error, return -100, exit...\n",
    stderr: "",
    cliLog: null,
    resultJson: { return_code: -100, plate_index: 0, error_string: "x" },
    workdir: W,
    ...over,
  };
}

describe("cliDiagnostic", () => {
  it("has a fixture for every case the spec names", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(23);
  });

  it.each(fixtures)("%s", (_name, fixture) => {
    expect(cliDiagnostic(fixture)).toBe(fixture.expected);
  });

  it("keeps the END of a long text, marked at the start", () => {
    const words = `${"a".repeat(800)} END`;
    const said = cliDiagnostic(run({ stderr: `${words}\n` }));
    expect(said).not.toBeNull();
    expect(said!.length).toBe(500);
    expect(said!.startsWith("…")).toBe(true);
    expect(said!.endsWith("END")).toBe(true);
  });

  it("never cuts a character in half at the start of the kept end", () => {
    // 600 UTF-16 units; keeping the last 499 by unit would start on the emoji's
    // low surrogate, which a JSON reader turns into text no one can send.
    const words = `${"a".repeat(100)}\u{1F600}${"b".repeat(498)}`;
    const said = cliDiagnostic(run({ stderr: `${words}\n` }));
    expect(said).not.toBeNull();
    expect(() => encodeURIComponent(said!)).not.toThrow();
    expect(Array.from(said!).length).toBe(500);
    expect(said!.startsWith("…")).toBe(true);
  });

  it("drops a stderr line with no letter in it (Arachne's coordinates)", () => {
    expect(cliDiagnostic(run({ stderr: "12.5, -3.25 : 7\n" }))).toBeNull();
  });
});

describe("cleanSlicerText", () => {
  it("drops the CLI's function prefixes and source line numbers", () => {
    expect(cleanSlicerText("operator(): x", W)).toBe("x");
    expect(cleanSlicerText("run: x", W)).toBe("x");
    expect(cleanSlicerText("run:x", W)).toBe("x");
    expect(cleanSlicerText("run 3013 : x", W)).toBe("x");
    expect(cleanSlicerText("run 3026: x", W)).toBe("x");
  });

  it("drops a leading line number only in a cli.log record", () => {
    expect(cleanSlicerText("12, x", W, true)).toBe("x");
    expect(cleanSlicerText("12, x", W)).toBe("12, x");
  });

  it("names a file of the sidecar's workdir by its name alone", () => {
    expect(cleanSlicerText(`load ${W}/input/printer.json and ${W}/output/result.3mf`, W)).toBe(
      "load printer.json and result.3mf",
    );
  });

  it("joins lines with spaces", () => {
    expect(cleanSlicerText("a\n\nrun: b\n", W)).toBe("a b");
  });
});

describe("cliRefusal", () => {
  const MESSAGE = "Slicing failed with error from slicer: Filaments are not compatible with the plate type.";
  const DETAILS = "Slicer process failed (exit code 195)\nstderr: Plate 1: Cool Plate does not support filament 1";

  function refused(resultJson: unknown, slicer: CliRun["slicer"] = "orca") {
    return cliRefusal(
      run({
        slicer,
        stderr: "Plate 1: Cool Plate does not support filament 1\n",
        resultJson,
      }),
      MESSAGE,
      DETAILS,
    );
  }

  it.each([
    ["no return_code", { plate_index: 1, error_string: "x" }],
    ["return_code 0", { return_code: 0, plate_index: 1, error_string: "x" }],
    ["a return_code that is no number", { return_code: "x", plate_index: 1, error_string: "x" }],
    ["a return_code that is no integer", { return_code: 1.5, plate_index: 1, error_string: "x" }],
    ["no result.json object", null],
  ])("is no coded refusal with %s", (_why, resultJson) => {
    expect(refused(resultJson)).toBeNull();
  });

  it("answers the number, plate, slicer and words beside message and details", () => {
    const error = refused({
      return_code: -61,
      plate_index: 1,
      error_string: "Filaments are not compatible with the plate type.",
    });
    expect(error).not.toBeNull();
    expect(error!.status).toBe(500);
    expect(error!.message).toBe(MESSAGE);
    expect(error!.causeMessage).toBe(DETAILS);
    expect(error!.code).toBe(CLI_REFUSED);
    expect(CLI_REFUSED).toBe("cli_refused");
    expect(error!.fields).toEqual({
      return_code: "-61",
      plate_index: "1",
      slicer: "orca",
      error_string: "Filaments are not compatible with the plate type.",
      diagnostic: "Plate 1: Cool Plate does not support filament 1",
    });
  });

  it("names plate 0, the whole project, when result.json names none", () => {
    const error = refused({ return_code: -5, error_string: "x" }, "bambu");
    expect(error!.fields).toMatchObject({ plate_index: "0", slicer: "bambu" });
  });

  it("answers diagnostic null when the slicer said nothing", () => {
    const error = cliRefusal(
      run({ resultJson: { return_code: -13, plate_index: 0, error_string: "x" } }),
      MESSAGE,
      DETAILS,
    );
    expect(error!.fields!.diagnostic).toBeNull();
  });
});

describe("cliSlicer and cliLogPath", () => {
  it("reads an unset flavor as BambuStudio", () => {
    expect(cliSlicer(undefined)).toBe("bambu");
    expect(cliSlicer("bambu")).toBe("bambu");
    expect(cliSlicer("orca")).toBe("orca");
  });

  it("gives OrcaSlicer alone a journal file", () => {
    expect(cliLogPath("/w", "orca")).toBe(path.join("/w", "cli.log"));
    expect(cliLogPath("/w", undefined)).toBeUndefined();
    expect(cliLogPath("/w", "bambu")).toBeUndefined();
  });
});

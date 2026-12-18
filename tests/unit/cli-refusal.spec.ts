import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "fs";
import * as path from "path";
import {
  cleanSlicerText,
  cliDiagnostic,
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

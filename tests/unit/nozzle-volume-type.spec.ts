import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSliceArgs,
  parseNozzleVolumeType,
} from "../../src/routes/slicing/slicing.service";
import { AppError } from "../../src/middleware/error";

// bambuddy#3136: sliced with --load-settings, the CLI sets every extruder to
// Standard unless --nozzle-volume-type names the fitted nozzle's flow, and a
// High Flow printer then warns that the file does not match its nozzle.

const base = {
  printerPath: "/w/input/printer.json",
  presetPath: "/w/input/preset.json",
  filamentPaths: ["/w/input/filament_1.json"],
  outputDir: "/w/output",
  inPath: "/w/input/model.3mf",
};

const settings = {
  exportType: "3mf" as const,
  bedType: "Textured PEI Plate",
};

// The argument list without a flow. Kept literal on purpose: "no flow" has
// to mean byte-for-byte the old command.
const legacyArgs = [
  "--export-3mf",
  "result.3mf",
  "--slice",
  "1",
  "--load-settings",
  "/w/input/printer.json;/w/input/preset.json",
  "--load-filaments",
  "/w/input/filament_1.json",
  "--curr-bed-type",
  "Textured PEI Plate",
  "--allow-newer-file",
  "--outputdir",
  "/w/output",
  "/w/input/model.3mf",
];

describe("parseNozzleVolumeType", () => {
  it("returns undefined when no flow is given", () => {
    expect(parseNozzleVolumeType({})).toBeUndefined();
    expect(parseNozzleVolumeType({ nozzleVolumeType: "" })).toBeUndefined();
    expect(
      parseNozzleVolumeType({ nozzleVolumeType: " , ; " }),
    ).toBeUndefined();
  });

  it("takes one flow per extruder, in the CLI's spelling", () => {
    expect(parseNozzleVolumeType({ nozzleVolumeType: "High Flow" })).toEqual([
      "High Flow",
    ]);
    expect(
      parseNozzleVolumeType({ nozzleVolumeType: " high flow ; STANDARD " }),
    ).toEqual(["High Flow", "Standard"]);
  });

  it("refuses a flow the CLI does not know instead of slicing Standard", () => {
    for (const bad of ["HighFlow", "HH01", "High Flow,Turbo", "1"]) {
      expect(() => parseNozzleVolumeType({ nozzleVolumeType: bad })).toThrow(
        AppError,
      );
    }
  });
});

describe("parseNozzleVolumeType by the slicer", () => {
  // Every flow class the slicer's own enum parses, minus Hybrid (a profile's
  // mixed slots, never one extruder's flow). The flavor is SLICER_FLAVOR's,
  // which the images of both slicers set: unset here for the default.
  afterEach(() => void vi.unstubAllEnvs());

  it("Bambu Studio takes every BS flow name", () => {
    expect(
      parseNozzleVolumeType({ nozzleVolumeType: "tpu high flow,E3D High Flow" }, "bambu"),
    ).toEqual(["TPU High Flow", "E3D High Flow"]);
    vi.stubEnv("SLICER_FLAVOR", undefined);
    expect(parseNozzleVolumeType({ nozzleVolumeType: "TPU285" }, undefined)).toEqual(["TPU285"]);
  });

  it("OrcaSlicer takes its four and refuses TPU285", () => {
    expect(
      parseNozzleVolumeType({ nozzleVolumeType: "TPU High Flow;e3d high flow" }, "orca"),
    ).toEqual(["TPU High Flow", "E3D High Flow"]);
    expect(() => parseNozzleVolumeType({ nozzleVolumeType: "TPU285" }, "orca")).toThrow(
      /Invalid nozzleVolumeType/,
    );
  });

  it("names this slicer's flows in the refusal", () => {
    try {
      parseNozzleVolumeType({ nozzleVolumeType: "Hybrid" }, "orca");
      expect.unreachable();
    } catch (e) {
      expect((e as AppError).causeMessage).toContain("E3D High Flow");
      expect((e as AppError).causeMessage).not.toContain("TPU285");
    }
  });

  it("no field leaves the CLI as before", () => {
    expect(parseNozzleVolumeType({}, "orca")).toBeUndefined();
  });
});

describe("buildSliceArgs with a nozzle flow", () => {
  it("builds exactly the previous arguments without one", () => {
    expect(buildSliceArgs({ ...base, settings })).toEqual(legacyArgs);
    expect(
      buildSliceArgs({ ...base, settings, nozzleVolumeType: [] }),
    ).toEqual(legacyArgs);
  });

  it("passes the flows as one --nozzle-volume-type, extruders in order", () => {
    const args = buildSliceArgs({
      ...base,
      settings,
      nozzleVolumeType: ["High Flow", "Standard"],
    });
    const i = args.indexOf("--nozzle-volume-type");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("High Flow,Standard");
    // Only the one flag is added; the model path stays last.
    expect(args.filter((_, j) => j !== i && j !== i + 1)).toEqual(legacyArgs);
  });
});

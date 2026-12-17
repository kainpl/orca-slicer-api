import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { resolveProfile, type ProfileJson } from "../../src/routes/slicing/profile-resolver";

// A filament preset names templates in `include`; the slicer's loader lays
// them between the preset's parent and the preset's own keys (Bambu Studio
// PresetBundle.cpp 6918-6985, OrcaSlicer 7849-7860). The stock multi-variant
// filaments take their variant names and per-variant values from them, so a
// resolver that only walks `inherits` sliced an H3C PLA on High Flow at
// 25 mm3/s and 220 C instead of 40 and 230.

let root: string;

async function put(name: string, json: ProfileJson): Promise<void> {
  await fs.writeFile(
    path.join(root, "filament", `${name}.json`),
    JSON.stringify({ type: "filament", name, ...json }),
  );
}

function resolve(profile: ProfileJson, flavor = "bambu"): Promise<ProfileJson> {
  return resolveProfile(profile, "filament", { bundledProfilesPath: root, flavor });
}

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "include-"));
  await fs.mkdir(path.join(root, "filament"), { recursive: true });
  await put("fdm_filament_common", {
    instantiation: "false",
    filament_extruder_variant: ["Direct Drive Standard"],
    retraction_distances_when_ec: ["0"],
    min_temperature_when_ec: ["5"],
    x: ["1"],
  });
  await put("fdm_filament_template_direct_dual_e3d", {
    from: "system",
    instantiation: "false",
    filament_extruder_variant: [
      "Direct Drive Standard",
      "Direct Drive High Flow",
      "Direct Drive E3D High Flow",
    ],
    retraction_distances_when_ec: ["10", "10", "10"],
  });
  await put("Bambu PLA Basic @BBL H2D", {
    inherits: "fdm_filament_common",
    instantiation: "true",
    include: ["fdm_filament_template_direct_dual_e3d"],
    filament_max_volumetric_speed: ["21", "40", "40"],
  });
  await put("tpl_a", { instantiation: "false", x: ["2", "2"], y: ["4", "4"] });
  await put("tpl_b", { instantiation: "false", x: ["7", "7"] });
  await put("tpl_ec_default", { instantiation: "false", min_temperature_when_ec: ["-1.0"] });
  await put("tpl_ec_zero", { instantiation: "false", min_temperature_when_ec: ["0"] });
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a filament's include templates", () => {
  it("an H2D PLA takes its dual E3D template: names and keys", async () => {
    const r = await resolve({ name: "Bambu PLA Basic @BBL H2D", inherits: "Bambu PLA Basic @BBL H2D" });
    expect(r.filament_extruder_variant).toEqual([
      "Direct Drive Standard",
      "Direct Drive High Flow",
      "Direct Drive E3D High Flow",
    ]);
    expect(r.retraction_distances_when_ec).toEqual(["10", "10", "10"]);
    expect(r.filament_max_volumetric_speed).toEqual(["21", "40", "40"]);
  });

  it("a preset's own key beats its template, the template beats the parent", async () => {
    const r = await resolve({
      name: "own",
      inherits: "fdm_filament_common",
      include: ["tpl_a"],
      y: ["3", "3"],
    });
    expect(r.x).toEqual(["2", "2"]);
    expect(r.y).toEqual(["3", "3"]);
  });

  it("a one-entry template value equal to the default is not applied", async () => {
    const same = await resolve({ name: "a", inherits: "fdm_filament_common", include: ["tpl_ec_default"] });
    expect(same.min_temperature_when_ec).toEqual(["5"]);
    const other = await resolve({ name: "b", inherits: "fdm_filament_common", include: ["tpl_ec_zero"] });
    expect(other.min_temperature_when_ec).toEqual(["0"]);
  });

  it("OrcaSlicer leaves a key it does not know", async () => {
    const r = await resolve(
      { name: "c", inherits: "fdm_filament_common", include: ["tpl_ec_zero"] },
      "orca",
    );
    expect(r.min_temperature_when_ec).toEqual(["5"]);
  });

  it("of two templates on one level the later wins", async () => {
    const r = await resolve({ name: "d", inherits: "fdm_filament_common", include: ["tpl_a", "tpl_b"] });
    expect(r.x).toEqual(["7", "7"]);
    expect(r.y).toEqual(["4", "4"]);
  });

  it("a missing template is skipped", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const r = await resolve({ name: "e", inherits: "fdm_filament_common", include: ["no_such_template", "tpl_b"] });
    expect(r.x).toEqual(["7", "7"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no_such_template"));
  });

  it("an include of a user preset's stock parent applies", async () => {
    const r = await resolve({
      name: "My PLA",
      inherits: "Bambu PLA Basic @BBL H2D",
      nozzle_temperature: ["215", "225", "225"],
    });
    expect(r.filament_extruder_variant).toHaveLength(3);
    expect(r.retraction_distances_when_ec).toEqual(["10", "10", "10"]);
    expect(r.nozzle_temperature).toEqual(["215", "225", "225"]);
  });

  it("a template a level below takes precedence over its parent's own template", async () => {
    // Bambu PLA Basic @BBL H2D's template sets retraction_distances_when_ec;
    // a child that includes its own template wins over it, as in the loader.
    await put("tpl_ec_two", { instantiation: "false", retraction_distances_when_ec: ["9", "9"] });
    const r = await resolve({
      name: "f",
      inherits: "Bambu PLA Basic @BBL H2D",
      include: "tpl_ec_two",
    });
    expect(r.retraction_distances_when_ec).toEqual(["9", "9"]);
  });
});

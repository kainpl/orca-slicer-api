import { existsSync, readFileSync, readdirSync } from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
import {
  getDefaultBundledProfilesPath,
  resolveProfile,
  type ProfileJson,
} from "../../src/routes/slicing/profile-resolver";
import { includeDefaultsFor } from "../../src/routes/slicing/include-defaults";
import { isBambuStudio } from "../../src/routes/slicing/cli-quirks";

// Over the profile bundle of the image (BUNDLED_PROFILES_PATH or the slicer's
// own resources; SLICER_FLAVOR names the slicer). Skipped where there is none.
// Run locally against a reference checkout:
//   BUNDLED_PROFILES_PATH=<BambuStudio>/resources/profiles/BBL SLICER_FLAVOR=bambu npx vitest run tests/unit/profile-include-bundle.spec.ts

const bundle = getDefaultBundledProfilesPath();
const flavor = process.env.SLICER_FLAVOR;
const present = bundle !== undefined && existsSync(path.join(bundle, "filament"));

function templates(): Array<{ name: string; json: Record<string, unknown> }> {
  const dir = path.join(bundle as string, "filament");
  return readdirSync(dir)
    .filter((f) => f.startsWith("fdm_filament_template_") && f.endsWith(".json"))
    .map((f) => ({ name: f, json: JSON.parse(readFileSync(path.join(dir, f), "utf-8")) }));
}

const META = new Set(["type", "name", "from", "instantiation", "inherits", "include"]);

async function stock(name: string): Promise<ProfileJson> {
  return resolveProfile({ name, inherits: name }, "filament", {
    bundledProfilesPath: bundle as string,
    flavor,
  });
}

describe.runIf(present)("include over the image's profile bundle", () => {
  it("every one-entry key of a template has its slicer default in the table", () => {
    const table = includeDefaultsFor(flavor);
    const missing: string[] = [];
    for (const { name, json } of templates()) {
      for (const [key, value] of Object.entries(json)) {
        if (META.has(key)) continue;
        const oneEntry = !Array.isArray(value) || value.length === 1;
        if (oneEntry && !(key in table)) missing.push(`${name}: ${key}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it.runIf(isBambuStudio(flavor))("H3C PLA resolves both variants and its template's floor", async () => {
    const r = await stock("Bambu PLA Basic @BBL H3C");
    expect(r.filament_extruder_variant).toEqual(["Direct Drive Standard", "Direct Drive High Flow"]);
    expect(r.filament_max_volumetric_speed).toEqual(["25", "40"]);
    expect(r.min_temperature_when_ec).toEqual(["0"]);
  });

  it.runIf(isBambuStudio(flavor))("P3C PLA takes the P3C floor", async () => {
    const r = await stock("Bambu PLA Basic @BBL P3C");
    expect(r.min_temperature_when_ec).toEqual(["80"]);
  });

  it("every stock filament names as many variants as it carries values", async () => {
    const dir = path.join(bundle as string, "filament");
    const stockNames: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(d, e.name));
        else if (e.name.endsWith(".json")) {
          const json = JSON.parse(readFileSync(path.join(d, e.name), "utf-8"));
          if (json.instantiation === "true" && typeof json.name === "string") stockNames.push(json.name);
        }
      }
    };
    walk(dir);
    const unnamed: string[] = [];
    for (const name of stockNames) {
      const r = await stock(name);
      const speeds = r.filament_max_volumetric_speed;
      const variants = r.filament_extruder_variant;
      if (Array.isArray(speeds) && speeds.length > 1 && (!Array.isArray(variants) || variants.length !== speeds.length)) {
        unnamed.push(name);
      }
    }
    expect(stockNames.length).toBeGreaterThan(100);
    expect(unnamed).toEqual([]);
  }, 120_000);

  it("X1C TPU 95A HF retracts at the printer's speed, as the slicer loads it", async () => {
    const r = await stock("Bambu TPU 95A HF @BBL X1C");
    expect(r.filament_retraction_speed).toEqual(["nil", "nil"]);
    expect(r.filament_deretraction_speed).toEqual(["nil", "nil"]);
  });
});

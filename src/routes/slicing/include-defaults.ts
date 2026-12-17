import { isBambuStudio } from "./cli-quirks";

/**
 * The slicer's own default of every ONE-entry key a filament `include`
 * template sets.
 *
 * The slicer's loader applies a template only where it differs from the
 * slicer's default (`diff`, then `apply_only`: Bambu Studio PresetBundle.cpp
 * 6918-6985, OrcaSlicer 7865-7867). Every per-variant option's default is a
 * single value, so a template's list of two or more always differs and is
 * always applied; only a one-entry value needs its default to decide. In the
 * stock BBL bundle that is `min_temperature_when_ec` alone (`h3c` ["0"],
 * `p3c` ["80"]). A test over the image's bundle fails when a template carries
 * a one-entry key this table does not name.
 *
 * `null`: the slicer has no such option. Its loader keeps only the keys of its
 * own default preset, so the value never reaches a slice — it is not applied.
 */
export const INCLUDE_DEFAULTS: Record<"bambu" | "orca", Record<string, readonly string[] | null>> = {
  bambu: {
    // PrintConfig.cpp:3482 (v02.09.02.62): ConfigOptionFloats{-1}, "negative: no extra floor".
    min_temperature_when_ec: ["-1"],
  },
  orca: {
    // OrcaSlicer 2.5.x has no `min_temperature_when_ec`.
    min_temperature_when_ec: null,
  },
};

/** The table of the slicer SLICER_FLAVOR names (unset = Bambu Studio). */
export function includeDefaultsFor(flavor: string | undefined): Record<string, readonly string[] | null> {
  return isBambuStudio(flavor) ? INCLUDE_DEFAULTS.bambu : INCLUDE_DEFAULTS.orca;
}

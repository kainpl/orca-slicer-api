// The version of THIS wrapper's code — not the slicer's, which /health reports
// separately. Reported as `sidecarVersion` by GET /health.
//
// BamDude builds the wrapper from this repository whenever an operator
// rebuilds the slicer containers, on its own schedule, so a BamDude release
// cannot assume which wrapper it is talking to. It reads this number and
// compares it with the one it needs; an image that reports none predates the
// number and counts as older than every version.
//
// Bumped BY HAND, by one, in the commit that adds or changes something a
// caller can depend on — a new endpoint or field, a changed refusal, a
// different listing. Not for refactors or fixes a caller cannot observe.
// Say here what each number added.
//
//   1  Presets found by name in any folder of their category (subfolders,
//      "/" in a name); 422 `preset_unresolved` instead of slicing on defaults;
//      a renamed printer keeps its stock parent; OrcaSlicer's filament
//      library listed and resolved; ordered filament listing; this number.
//   2  A printer profile named as a stock printer preset is that stock preset
//      (a cloud / imported copy of a 0.2 / 0.6 / 0.8 preset is no longer handed
//      to the CLI as a user preset of its 0.4 sibling).
//   3  `filamentMap` for dual-nozzle printers and `nozzleVolumeType` for
//      High Flow nozzles on a slice (400 on a malformed value); a multi-colour
//      print's totals summed over every filament; a filament's extruder
//      variants named from the printer; with Bambu Studio, a 1.5–2.0
//      project keeps its tree supports and same-name filaments with colours
//      keep the prime tower; a bundle id the import did not give, and a stored
//      profile name in a slice that is not letters and digits, are refused 400;
//      `/slice-async` slices with every uploaded filament profile, as `/slice`.
//   4  A -1 in an uploaded preset is kept: in many options it is a value of
//      its own (Bambu Studio's automatic support walls and raft expansion,
//      "the same as the top" for the bottom interface layers), and it was
//      replaced by the parent preset's value. Only empty values are dropped.
export const SIDECAR_VERSION = 4;

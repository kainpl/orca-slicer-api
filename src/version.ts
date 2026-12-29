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
//      The last two (d3c1ac6, cb05f3f) came after the bump to 3: an image
//      built at 89d8f3e reports 3 without them.
//   4  A -1 in an uploaded preset is kept: in many options it is a value of
//      its own (Bambu Studio's automatic support walls and raft expansion,
//      "the same as the top" for the bottom interface layers), and it was
//      replaced by the parent preset's value. Only empty values are dropped.
//   5  Every flow class Bambu Studio names (TPU High Flow, TPU285, E3D High
//      Flow) in `nozzleVolumeType`, OrcaSlicer its four; a filament's
//      `include` templates resolved as the slicer's loader does; GET /health
//      runs the slicer's `--help` as an asynchronous child remembered for
//      30 s, and answers 503 with this number when its own check throws.
//   6  `filamentRemap` renumbers a project's filament slots with Bambu
//      Studio's own remap (`--old-to-new-filament-map`: new physical slots
//      before the mixed ones, which keep their recipes) and `noSlice` exports
//      the 3MF without slicing it (exportType 3mf only); a malformed value of
//      either is refused 400. Both slice routes take a filament profile per
//      physical slot, up to 32 (a Bambu Studio project's limit); a 33rd is
//      refused 400.
//   7  A slice the slicer CLI refused with a number of its own table answers
//      `error: "cli_refused"` with `return_code`, `plate_index`, `slicer`,
//      `error_string` and `diagnostic` (the slicer's own words about the
//      reason: stderr, the plate's warning, the CLI journal's last error
//      record) beside the unchanged `message` and `details`; OrcaSlicer is
//      given --logfile in the slice's workdir.
//   8  The hotends of a rack printer (H3C, P3C), Bambu Studio only:
//      `extruderNozzleCount`, `extruderNozzleVolumeType` and
//      `extruderNozzleDiameter`, so a filament is put on a hotend of the
//      flow it needs (TPU 2.85 mm on the TPU285 one) and not sliced for one
//      Standard hotend; without `nozzleVolumeType` the extruder's flow comes
//      from the rack ("Hybrid" for mixed hotends). `filamentNozzleMap` names
//      the hotend of each filament (from 1); without it the slicer takes the
//      first one that can print it. A malformed rack, or one sent to the
//      OrcaSlicer image, is refused 400.
//   9  The slicer ends with the request it was started for: a caller that
//      closed the connection, or this service stopping, ends it (it used to go
//      on to the end for nobody). Its temporary folder is the slice's own and
//      goes with it. A slice without a progress pipe (Windows has none) has no
//      progress entry, so /slice/progress answers 404 instead of a zero that
//      never moves. On Windows a refusal without result.json (OrcaSlicer
//      writes one on Linux only) is `cli_refused` by the exit code, Windows
//      paths are dropped from the slicer's words, and a model's name is made
//      one Windows can hold. `SLICER_VERSION` states the slicer's version, and
//      `--help` is then not run. `npm run bundle:native` packs the service
//      BamDude runs for an installed slicer: 127.0.0.1, a port of the
//      system's choice named in READY_FILE, and a token (SIDECAR_TOKEN) in
//      `X-Sidecar-Token`.
export const SIDECAR_VERSION = 9;

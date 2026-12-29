// What the slicer CLI said about a refusal, in its own words.
//
// The CLI writes a number and the text of its table into result.json
// (`return_code`, `error_string`); the concrete reason -- which filament the
// bed plate refuses, which preset did not load -- is elsewhere, and in a
// different place for each kind of refusal:
//
//   1. stderr, for parameter checks, exceptions and most config errors (both
//      slicers), minus the lines either slicer writes on every run;
//   2. result.json's plate record (`sliced_plates[].warning_message`), for a
//      slice refused over a critical warning (empty layers, G-code overlap);
//   3. the last error record of the CLI's journal: BambuStudio's stdout,
//      OrcaSlicer's --logfile (it writes no journal to the console at all).
//
// BamDude says the refusal in a sentence of its own, chosen by the number,
// and puts these words after it. The first non-empty of the three is taken.

import * as path from "path";
import { AppError } from "../../middleware/error";
import { isBambuStudio } from "./cli-quirks";

export type CliSlicer = "bambu" | "orca";

export interface CliRun {
  slicer: CliSlicer;
  stdout: string;
  stderr: string;
  // OrcaSlicer's --logfile; null when there is none (BambuStudio, or a run
  // that wrote no record -- Orca opens the file with its first one).
  cliLog: string | null;
  resultJson: unknown;
  // The CLI's own number read from its exit, where an exit carries it whole
  // (Windows; see `exitedWith`). Null on Linux, which keeps eight bits.
  exitCode?: number | null;
  // The slice's temporary folder: its paths are named by the file alone.
  workdir: string;
}

export const DIAGNOSTIC_LIMIT = 500;

// The code of a refusal the slicer CLI made, answered beside `message` and
// `details` (which keep their meaning for callers that know only those).
export const CLI_REFUSED = "cli_refused";

// Lines either slicer writes to stderr on runs that succeed as well: the
// display library in a container without a display, and OrcaSlicer's notes
// on values it substituted or files it skipped.
const NON_FATAL_STDERR: RegExp[] = [
  /^error: XDG_RUNTIME_DIR /,
  /^warning: .*: value ".*" for \S+ is not valid, using /,
  /^Warning: inherits_group/,
  /^Error: file is empty: /,
  /^Transformation failed: /,
];

const LETTER = /\p{L}/u;
const WINDOWS_PATH = /^[a-z]:[\\/]/i;

// Error records the pinned versions write before a refusal that are not its
// reason. An exit that writes no record of its own leaves the last early one
// last, so these are passed over. Not complete by nature.
const NON_FATAL_RECORDS: RegExp[] = [
  /nozzle_volume_type not found/,
  /glfwInit return error/,
  /Failed to create GLFW window/,
  /^error_code \d+, description: /,
  /init opengl failed! skip thumbnail generating/,
  /OpenGL context unavailable; skip thumbnail generating/,
  /find_preset_vendor Could not find vendor for preset/,
];

// An exit's own record that tells a person nothing (the owner's decision,
// 2026-12-18): BamDude's sentence for the number already says what is wrong
// and what to do, and the whole text stays in BamDude's log. When the last
// record is one of these there are no words, and nothing earlier is looked
// for -- an earlier record would be about something else.
const INTERNAL_RECORDS: RegExp[] = [
  /^arrange failed: ap\.name /,
  /^plate \d+: found slicing result conflict!/,
  /gcode_result->gcode_check_result\.error_code = /,
  /^plate \d+: Nothing to be sliced, /,
];

// `[2026-12-18 00:17:27.446929] [0x00007aed5a3445c0] [error]   ` -- found
// anywhere in a line: one stdout record is written without a newline.
const BAMBU_RECORD_HEAD =
  /\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+\] \[0x[0-9a-fA-F]+\] \[error\]\s+/g;
// `[BambuStudio.cpp:8031 run] `
const BAMBU_RECORD_PLACE = /^\[[^\]\s]+:\d+ [^\]]*\]\s*/;
const EXIT_MARKER = /\n?run found error, return [\s\S]*$/;

/**
 * The slicer's text as a person reads it: the sidecar's temporary paths named
 * by the file alone, the CLI's function prefix (`run:`, `operator():`) and
 * source line number (`run 3026:`; in a cli.log record a leading `<n>, `)
 * dropped, the lines joined with spaces.
 */
export function cleanSlicerText(
  text: string,
  workdir: string,
  fromCliLog = false,
): string {
  let said = text;
  if (WINDOWS_PATH.test(workdir)) {
    // Either separator, doubled in some records, and no case.
    const folders = workdir.split(/[\\/]+/).map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const dir = new RegExp(`${folders.join("[\\\\/]+")}[\\\\/]+(?:(?:input|output)[\\\\/]+)?`, "gi");
    said = said.replace(dir, "");
  } else if (workdir) {
    for (const dir of [`${workdir}/input/`, `${workdir}/output/`, `${workdir}/`]) {
      said = said.split(dir).join("");
    }
  }
  return said
    .split(/\r?\n/)
    .map((line) => {
      let words = line.trim();
      words = words.replace(/^(?:run|operator\(\)):\s*/, "");
      words = words.replace(/^run \d+\s*:\s*/, "");
      if (fromCliLog) words = words.replace(/^\d+, /, "");
      return words.trim();
    })
    .filter((line) => line !== "")
    .join(" ");
}

function fromStderr(run: CliRun): string | null {
  const kept = run.stderr
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .filter((line) => !NON_FATAL_STDERR.some((re) => re.test(line.trimStart())))
    .filter((line) => LETTER.test(line));
  return cleanSlicerText(kept.join("\n"), run.workdir) || null;
}

function plateIndex(resultJson: unknown): number | null {
  const value = (resultJson as { plate_index?: unknown } | null)?.plate_index;
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function fromPlate(run: CliRun): string | null {
  const plate = plateIndex(run.resultJson);
  const plates = (run.resultJson as { sliced_plates?: unknown } | null)?.sliced_plates;
  if (plate === null || !Array.isArray(plates)) return null;
  const record = plates.find(
    (entry) => (entry as { id?: unknown } | null)?.id === plate,
  ) as { warning_message?: unknown } | undefined;
  const warning = record?.warning_message;
  if (typeof warning !== "string") return null;
  return cleanSlicerText(warning, run.workdir) || null;
}

function bambuRecords(stdout: string): string[] {
  const heads = [...stdout.matchAll(BAMBU_RECORD_HEAD)];
  return heads.map((head, i) => {
    const start = (head.index ?? 0) + head[0].length;
    const end = i + 1 < heads.length ? heads[i + 1].index ?? stdout.length : stdout.length;
    return stdout
      .slice(start, end)
      .replace(EXIT_MARKER, "")
      .replace(BAMBU_RECORD_PLACE, "");
  });
}

function fromJournal(run: CliRun): string | null {
  const fromCliLog = run.slicer === "orca";
  const records = fromCliLog
    ? (run.cliLog ?? "").split(/\r?\n/)
    : bambuRecords(run.stdout);
  for (let i = records.length - 1; i >= 0; i--) {
    const said = cleanSlicerText(records[i], run.workdir, fromCliLog);
    if (said === "") continue;
    if (NON_FATAL_RECORDS.some((re) => re.test(said))) continue;
    if (INTERNAL_RECORDS.some((re) => re.test(said))) return null;
    return said;
  }
  return null;
}

/**
 * Keep the end -- the slicer writes its reason last -- marked at the start.
 * Counted in characters (code points), never UTF-16 units: a cut inside an
 * emoji would start the words on a lone surrogate no reader can send on.
 */
function keepEnd(text: string): string {
  const chars = Array.from(text);
  return chars.length > DIAGNOSTIC_LIMIT
    ? `…${chars.slice(-(DIAGNOSTIC_LIMIT - 1)).join("")}`
    : text;
}

/** The slicer's words about why it refused, or null when it said none. */
export function cliDiagnostic(run: CliRun): string | null {
  const said = fromStderr(run) ?? fromPlate(run) ?? fromJournal(run);
  return said ? keepEnd(said) : null;
}

/** The slicer this image runs: an unset flavor is BambuStudio. */
export function cliSlicer(flavor: string | undefined): CliSlicer {
  return isBambuStudio(flavor) ? "bambu" : "orca";
}

/**
 * Where OrcaSlicer writes its journal for one slice, or undefined for
 * BambuStudio. OrcaSlicer writes none to the console whatever --debug says
 * (an empty `logfile` option still registers a file sink, at `/00000.log`
 * shared by every slice); BambuStudio writes its to stdout, and a file sink
 * would switch that off.
 */
export function cliLogPath(workdir: string, flavor: string | undefined): string | undefined {
  return cliSlicer(flavor) === "orca" ? path.join(workdir, "cli.log") : undefined;
}

/**
 * The number of the CLI's own table it exited with, or null. OrcaSlicer writes
 * result.json on Linux only, so its Windows build says the number nowhere else
 * than in the exit code. The table is negative and small: a crash is a large
 * negative number (0xC0000005), and 1 is what any program answers.
 */
function exitedWith(exitCode: number | null | undefined): number | null {
  return typeof exitCode === "number" && exitCode < 0 && exitCode >= -255 ? exitCode : null;
}

/**
 * The refusal of a CLI that exited with a number of its own table, or null
 * when neither result.json (no `return_code`, not an integer, or 0) nor the
 * exit names one: the answer is then the plain one it always was. `message`
 * and `details` are the plain answer's, unchanged, for callers that read only
 * those.
 */
export function cliRefusal(run: CliRun, message: string, details: string): AppError | null {
  const result = run.resultJson as { return_code?: unknown; error_string?: unknown } | null;
  const code = result ? result.return_code : exitedWith(run.exitCode);
  if (typeof code !== "number" || !Number.isInteger(code) || code === 0) return null;
  return new AppError(500, message, details, CLI_REFUSED, {
    return_code: String(code),
    plate_index: String(plateIndex(run.resultJson) ?? 0),
    slicer: run.slicer,
    error_string: typeof result?.error_string === "string" ? result.error_string : "",
    diagnostic: cliDiagnostic(run),
  });
}

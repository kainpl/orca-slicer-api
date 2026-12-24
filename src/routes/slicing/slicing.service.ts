import { promises as fs, openSync, closeSync, readSync, constants as fsConstants } from "fs";
import { Socket } from "net";
import { StringDecoder } from "string_decoder";
import * as path from "path";
import * as os from "os";
import { spawn, execFile } from "child_process";
import { AppError } from "../../middleware/error";
import type {
  SlicingSettings,
  SliceResult,
  SliceMetaData,
  UploadedProfiles,
} from "./models";
import { Open } from "unzipper";
import {
  acceptPrinterParent,
  ensureProfileType,
  getDefaultBundledProfilesPath,
  getFilamentLibraryPath,
  nameFilamentVariants,
  normalizeFromField,
  resolveProfile,
  type ProfileCategory,
  type ProfileJson,
} from "./profile-resolver";
import { applyBambuCliQuirks, isBambuStudio } from "./cli-quirks";
import { cliLogPath, cliRefusal, cliSlicer } from "./cli-refusal";
import { progressStore, parseProgressLine } from "./progress-store";
import { resolveBundlePresetPath } from "../profiles/bundle.service";

/**
 * Where the model to slice comes from.
 *
 * `/slice` streams the upload to a temp file rather than buffering it (see
 * `modelStorage` in middleware/upload.ts), so the common shape is a path.
 * The Buffer form stays for callers that already hold the bytes.
 */
export type ModelSource = Buffer | { path: string };

/**
 * Put the model at `inPath` inside the slice workdir.
 *
 * Moving rather than copying means the upload's temp file is disposed of by
 * the workdir cleanup every exit path already runs. `rename` fails with EXDEV
 * when TMPDIR and the workdir sit on different filesystems, which is normal
 * in containers with a tmpfs /tmp, so fall back to copy-then-unlink.
 */
async function placeModelFile(
  file: ModelSource,
  inPath: string,
): Promise<void> {
  if (Buffer.isBuffer(file)) {
    await fs.writeFile(inPath, file);
    return;
  }
  try {
    await fs.rename(file.path, inPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await fs.copyFile(file.path, inPath);
    await fs.rm(file.path, { force: true });
  }
}

export async function sliceModel(
  file: ModelSource,
  filename: string,
  settings: SlicingSettings,
  tempProfiles?: UploadedProfiles,
): Promise<SliceResult> {
  // Checked before anything is created on disk. This used to sit just above
  // the spawn, by which point the workdir existed and held a full copy of the
  // model — and that throw is one of the few that doesn't clean up, so a
  // misconfigured server leaked the whole model into TMPDIR on every attempt.
  if (!process.env.ORCASLICER_PATH) {
    throw new AppError(
      500,
      "Slicing is not configured properly on the server",
      "ORCASLICER_PATH environment variable is not defined",
    );
  }

  // Also checked before the workdir exists, so a malformed map is a plain
  // 400 rather than a half-prepared slice to clean up.
  const filamentMap = parseFilamentMap(settings);
  const noSlice = parseNoSlice(settings);
  const remap = parseFilamentRemap(
    settings,
    tempProfiles?.filaments?.length ?? 0,
  );
  const nozzleVolumeType = parseNozzleVolumeType(settings);
  const nozzleRack = parseNozzleRack(settings);

  let workdir: string;
  let inPath: string;
  let inputDir: string;
  let outputDir: string;
  try {
    workdir = await fs.mkdtemp(path.join(os.tmpdir(), "slice-"));
    inputDir = path.join(workdir, "input");
    outputDir = path.join(workdir, "output");
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });

    inPath = path.join(inputDir, filename);
    await placeModelFile(file, inPath);
  } catch (error) {
    throw new AppError(
      500,
      "Failed to prepare slicing",
      error instanceof Error ? error.message : String(error),
    );
  }

  const basePath = process.env.DATA_PATH || path.join(process.cwd(), "data");
  const bundledProfilesPath = getDefaultBundledProfilesPath();

  let printerPath: string | undefined;
  let presetPath: string | undefined;
  let filamentPaths: string[];
  let filamentProfiles: ProfileJson[];

  try {
    ({ printerPath, presetPath, filamentPaths, filamentProfiles } = await materializeSliceProfiles({
      inputDir,
      settings,
      tempProfiles,
      basePath,
      bundledProfilesPath,
      libraryProfilesPath: getFilamentLibraryPath(),
    }));
  } catch (error) {
    await fs.rm(workdir, { recursive: true, force: true });
    throw error;
  }

  // CLI quirks (cli-quirks.ts): the pre-2.0 stamp, then the slot colors.
  // Bambu Studio CLI only; the OrcaSlicer image slices as it always did.
  const colors = await applyBambuCliQuirks(inPath, filamentProfiles, {
    processLoaded: Boolean(printerPath && presetPath),
  });

  // OrcaSlicer's journal, read back when the CLI refuses (cli-refusal.ts).
  const logFile = cliLogPath(workdir, process.env.SLICER_FLAVOR);
  const args = buildSliceArgs({
    settings,
    filamentMap,
    nozzleVolumeType,
    nozzleRack,
    filamentColours: colors ?? undefined,
    remap,
    noSlice,
    printerPath,
    presetPath,
    filamentPaths,
    outputDir,
    inPath,
    logFile,
  });

  // Capture stdout + stderr so failure diagnostics survive the spawn-error
  // wrapper. The CLI prints the *reason* it rejected an input (range checks,
  // missing fields, profile compat failures) to stderr; we keep both streams
  // around so we can include them in the AppError that propagates to
  // BamDude. We also wire up `--pipe` to a per-request FIFO so the slicer's
  // structured JSON progress events land in the ProgressStore — BamDude
  // polls /slice/progress/:requestId in parallel with this call to drive
  // a live progress toast.
  let cliStdout = "";
  let cliStderr = "";
  const requestId = settings.requestId;
  let fifoPath: string | undefined;
  let progressReader: { close: () => void } | undefined;
  if (requestId) {
    progressStore.start(requestId);
    fifoPath = path.join(workdir, `progress.fifo`);
    try {
      // mkfifo isn't in node's fs API; shell out via the busybox/util-linux
      // binary that's present in every distro the sidecar runs on.
      await new Promise<void>((resolve, reject) => {
        execFile("mkfifo", [fifoPath as string], (err) => (err ? reject(err) : resolve()));
      });
      // The reader first: the slicer is told of the pipe only once its read
      // end is open.
      progressReader = startProgressReader(fifoPath, requestId);
      args.push("--pipe", fifoPath);
    } catch (err) {
      // FIFO creation is best-effort — if it fails (e.g. mkfifo missing,
      // unsupported FS), fall back to the no-progress path rather than
      // failing the slice.
      console.warn(`Progress FIFO setup failed: ${(err as Error).message}`);
      fifoPath = undefined;
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.env.ORCASLICER_PATH as string, args, {
        // Inherit env so DISPLAY / XDG_* etc. (used by some slicer plugins)
        // remain consistent with the previous execFile invocation.
        env: process.env,
      });
      // Buffer stdout/stderr — same 16MB cap the old execFile path used.
      const STDOUT_LIMIT = 16 * 1024 * 1024;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutLen = 0;
      let stderrLen = 0;
      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutLen + chunk.length <= STDOUT_LIMIT) {
          stdoutChunks.push(chunk);
          stdoutLen += chunk.length;
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrLen + chunk.length <= STDOUT_LIMIT) {
          stderrChunks.push(chunk);
          stderrLen += chunk.length;
        }
      });
      child.on("error", reject);
      child.on("exit", (code, signal) => {
        cliStdout = Buffer.concat(stdoutChunks).toString("utf-8");
        cliStderr = Buffer.concat(stderrChunks).toString("utf-8");
        if (code === 0) {
          resolve();
        } else {
          const detail = signal ? `signal ${signal}` : `exit code ${code}`;
          reject(new Error(`Slicer process failed (${detail})`));
        }
      });
    });
  } catch (err) {
    if (progressReader) progressReader.close();
    if (requestId) progressStore.finish(requestId);
    const resultJsonPath = path.join(outputDir, "result.json");
    let json;
    try {
      const content = await fs.readFile(resultJsonPath, "utf-8");
      json = JSON.parse(content);
    } catch {
      await fs.rm(workdir, { recursive: true, force: true });
      throw new AppError(
        500,
        "Failed to slice the model",
        formatCliFailure(err, cliStdout, cliStderr),
      );
    }

    if (json?.error_string) {
      const message = `Slicing failed with error from slicer: ${json.error_string}`;
      const details = formatCliFailure(err, cliStdout, cliStderr);
      // Read before the workdir goes; none is no failure (OrcaSlicer opens
      // the file with its first record).
      const cliLog = logFile ? await fs.readFile(logFile, "utf-8").catch(() => null) : null;
      const coded = cliRefusal(
        {
          slicer: cliSlicer(process.env.SLICER_FLAVOR),
          stdout: cliStdout,
          stderr: cliStderr,
          cliLog,
          resultJson: json,
          workdir,
        },
        message,
        details,
      );
      await fs.rm(workdir, { recursive: true, force: true });
      throw coded ?? new AppError(500, message, details);
    }

    await fs.rm(workdir, { recursive: true, force: true });
    throw new AppError(
      500,
      "Failed to slice the model",
      formatCliFailure(err, cliStdout, cliStderr),
    );
  }

  // Slice succeeded — close the progress reader and schedule the
  // request_id's grace cleanup so a final poll still sees the terminal
  // frame ("All done, Success" / total_percent=100).
  if (progressReader) progressReader.close();
  if (requestId) progressStore.finish(requestId);

  const files = await fs.readdir(outputDir);
  let resultFiles: string[];

  if (settings.exportType === "3mf") {
    resultFiles = files
      .filter((f) => f.toLowerCase().endsWith(".3mf"))
      .map((f) => path.join(outputDir, f));
  } else {
    resultFiles = files
      .filter((f) => f.toLowerCase().endsWith(".gcode"))
      .map((f) => path.join(outputDir, f));
  }

  return { gcodes: resultFiles, workdir };
}

export interface SliceProfilePaths {
  printerPath: string | undefined;
  presetPath: string | undefined;
  filamentPaths: string[];
  // The filament profiles as written, one per path, for the CLI quirks.
  filamentProfiles: ProfileJson[];
}

/**
 * Write the printer, process and filament profiles of one slice request into
 * `inputDir`, resolved and ready for `--load-settings` / `--load-filaments`.
 *
 * Its own function so that what the CLI is handed can be read back without
 * starting a slicer.
 */
export async function materializeSliceProfiles(args: {
  inputDir: string;
  settings: SlicingSettings;
  tempProfiles?: UploadedProfiles;
  basePath: string;
  bundledProfilesPath: string | undefined;
  libraryProfilesPath?: string;
}): Promise<SliceProfilePaths> {
  const filamentPaths: string[] = [];
  const filamentProfiles: ProfileJson[] = [];

  // Bundle selectors take precedence over the flat-disk diskName lookup
  // when set: settings.bundle picks the .bbscfg the rest of the names
  // resolve against. printerName/processName/filamentName(s) are looked
  // up in DATA_PATH/bundles/<id>/{printer,process,filament}/. The result
  // is fed to materializeProfile via the existing diskName/diskBase path
  // — same code path, different source root.
  const bundlePrinter = await bundlePathOrUndefined(
    args.settings.bundle,
    "printer",
    args.settings.printerName,
  );
  const bundleProcess = await bundlePathOrUndefined(
    args.settings.bundle,
    "process",
    args.settings.processName,
  );
  const bundleFilamentNames = parseBundleFilamentNames(args.settings);
  const bundleFilamentPaths: string[] = [];
  for (const name of bundleFilamentNames) {
    const p = await bundlePathOrUndefined(args.settings.bundle, "filament", name);
    if (p) bundleFilamentPaths.push(p);
  }

  let renamedPrinter: RenamedPrinter | undefined;
  // The printer as resolved, for the filaments' extruder variants.
  let printerProfile: ProfileJson | undefined;
  const printerPath = await materializeProfile({
    inputDir: args.inputDir,
    filename: "printer.json",
    category: "machine",
    uploaded: args.tempProfiles?.printer,
    directPath: bundlePrinter,
    diskName: args.settings.printer,
    diskBase: args.basePath,
    diskCategoryDir: "printers",
    bundledProfilesPath: args.bundledProfilesPath,
    libraryProfilesPath: args.libraryProfilesPath,
    // A printer that comes out of the resolver still inheriting is one saved
    // under a name of its own; the process and the filaments after it need
    // to know which stock preset the CLI will take it for.
    beforeWrite: (printer) => {
      printerProfile = printer;
      if (
        typeof printer.name === "string" &&
        typeof printer.inherits === "string" &&
        printer.inherits.length > 0
      ) {
        renamedPrinter = { name: printer.name, stockParent: printer.inherits };
      }
    },
  });
  const acceptParent = (profile: ProfileJson) => {
    if (renamedPrinter) {
      acceptPrinterParent(profile, renamedPrinter.name, renamedPrinter.stockParent);
    }
  };
  const presetPath = await materializeProfile({
    inputDir: args.inputDir,
    filename: "preset.json",
    category: "process",
    uploaded: args.tempProfiles?.preset,
    directPath: bundleProcess,
    diskName: args.settings.preset,
    diskBase: args.basePath,
    diskCategoryDir: "presets",
    bundledProfilesPath: args.bundledProfilesPath,
    libraryProfilesPath: args.libraryProfilesPath,
    beforeWrite: acceptParent,
  });

  // Resolve filaments in plate order: each upload buffer (or each
  // comma-separated diskName, or each bundle filament path) becomes a
  // separate filament_N.json on disk. The CLI later joins them as
  // semicolon-separated --load-filaments arg.
  // Four input shapes, in priority order:
  //   1. tempProfiles.filaments[]      — N uploaded buffers
  //   2. bundleFilamentPaths           — N paths inside a stored bundle
  //   3. settings.filaments            — comma/semicolon-separated diskNames
  //   4. settings.filament             — legacy single diskName
  const uploadedFilaments = args.tempProfiles?.filaments ?? [];
  const diskFilamentNames = parseDiskFilamentNames(args.settings);
  const filamentSpecs: Array<{
    uploaded?: Buffer;
    directPath?: string;
    diskName?: string;
  }> =
    uploadedFilaments.length > 0
      ? uploadedFilaments.map((u) => ({ uploaded: u }))
      : bundleFilamentPaths.length > 0
      ? bundleFilamentPaths.map((p) => ({ directPath: p }))
      : diskFilamentNames.map((n) => ({ diskName: n }));
  for (let i = 0; i < filamentSpecs.length; i++) {
    let written: ProfileJson | undefined;
    const p = await materializeProfile({
      inputDir: args.inputDir,
      filename: `filament_${i + 1}.json`,
      category: "filament",
      uploaded: filamentSpecs[i].uploaded,
      directPath: filamentSpecs[i].directPath,
      diskName: filamentSpecs[i].diskName,
      diskBase: args.basePath,
      diskCategoryDir: "filaments",
      bundledProfilesPath: args.bundledProfilesPath,
      libraryProfilesPath: args.libraryProfilesPath,
      beforeWrite: (filament) => {
        acceptParent(filament);
        nameFilamentVariants(filament, printerProfile);
        written = filament;
      },
    });
    if (p && written) {
      filamentPaths.push(p);
      filamentProfiles.push(written);
    }
  }

  return { printerPath, presetPath, filamentPaths, filamentProfiles };
}

/**
 * Extract metadata (print time, filament used) from a G-code or 3MF file.
 * @param filePath The path to the file.
 * @returns The extracted metadata.
 */
export async function getMetaDataFromFile(
  filePath: string,
): Promise<SliceMetaData> {
  let data = {
    printTime: 0,
    filamentUsedG: 0,
    filamentUsedMm: 0,
  };

  if (filePath.endsWith(".gcode")) {
    try {
      const content = await fs.readFile(filePath, "utf-8");
      data = parseMetaDataFromString(content);
    } catch (error) {
      console.error(
        "Failed to read G-code file for metadata extraction:",
        error,
      );
    }
  } else if (filePath.endsWith(".3mf")) {
    try {
      const dir = await Open.file(filePath);
      for (const file of dir.files.filter((f) => f.path.endsWith(".gcode"))) {
        const content = (await file.buffer()).toString("utf-8");
        const metaData = parseMetaDataFromString(content);
        data.printTime += metaData.printTime;
        data.filamentUsedG += metaData.filamentUsedG;
        data.filamentUsedMm += metaData.filamentUsedMm;
      }
    } catch (error) {
      console.error("Failed to read 3MF file for metadata extraction:", error);
    }
  }

  return data;
}

/**
 * Open the read end of the slicer's progress FIFO and parse each line into
 * the ProgressStore. Returns a closer; the caller invokes it on slice exit
 * (success OR failure). Throws when the FIFO cannot be opened, so the caller
 * slices without `--pipe`.
 *
 * Both slicers open the write end O_WRONLY|O_NONBLOCK, which fails while no
 * reader has the FIFO open; they retry for about a second and then slice
 * without progress. So the read end is open before the slicer starts: the
 * open is non-blocking, and returns at once with no writer.
 *
 * The FIFO is read through the event loop (a net.Socket over the
 * descriptor), never in one of libuv's worker threads. A blocking reader
 * (fs.createReadStream) held a worker for as long as the slicer ran, and
 * for good when the slicer never opened the pipe: four of them took the
 * whole pool, and every fs call in the sidecar, /health included, waited
 * (bambuddy#3805). Before any writer has opened the FIFO, Linux reports
 * neither data nor end of file on it, so the reader waits; it ends when
 * the slicer's write end closes. A slicer that opened the pipe again after
 * that would find no reader (ENXIO); neither slicer does.
 *
 * close() first takes what the slicer wrote and the event loop has not read
 * yet: the slicer's exit can be seen before its last lines, and the last is
 * the terminal frame a final poll should still see.
 */
export function startProgressReader(
  fifoPath: string,
  requestId: string,
): { close: () => void } {
  let buffer = "";
  let closed = false;
  const fd = openSync(fifoPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  let stream: Socket;
  try {
    stream = new Socket({ fd, readable: true, writable: false });
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  // One decoder for the event loop's reads and close()'s, so a character
  // split between them is joined.
  const decoder = new StringDecoder("utf-8");
  const take = (text: string) => {
    buffer += text;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const parsed = parseProgressLine(line);
      if (parsed) {
        progressStore.update(requestId, {
          stage: parsed.stage ?? "",
          totalPercent: parsed.totalPercent ?? 0,
          platePercent: parsed.platePercent ?? 0,
          plateIndex: parsed.plateIndex ?? 0,
          plateCount: parsed.plateCount ?? 0,
        });
      }
    }
  };
  stream.on("data", (chunk: Buffer) => {
    if (closed) return;
    take(decoder.write(chunk));
  });
  stream.on("error", (err) => {
    // Progress is best-effort: a read error must not fail the slice.
    console.warn(`Progress FIFO read error (${requestId}): ${err.message}`);
  });
  return {
    close: () => {
      if (closed) return;
      // The descriptor is still the socket's only while the stream is not
      // destroyed (it closes it on end of file); never read a number that
      // may since name another file. Non-blocking: EAGAIN or 0 ends it.
      if (!stream.destroyed) {
        const chunk = Buffer.alloc(64 * 1024);
        try {
          let n: number;
          while ((n = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
            take(decoder.write(chunk.subarray(0, n)));
          }
        } catch {
          // EAGAIN: nothing more until a writer writes. Best-effort.
        }
      }
      closed = true;
      // Closes the read end, whether the slicer opened the pipe or not.
      stream.destroy();
    },
  };
}

/**
 * Build a useful `causeMessage` for an AppError when the slicer CLI exited
 * non-zero. The default `execFile` error message is just
 * `Command failed: <full cmdline>` — useless for diagnosing why the slicer
 * rejected the input. Slicer CLIs print actual reasons (range checks,
 * profile compat failures, missing keys) to **stderr**, occasionally with
 * additional context on stdout. Combine them, prefer stderr (where the
 * meaningful diagnostic lives), and trim aggressively so massive G-code
 * dumps from successful-but-late failures don't blow out the response.
 */
function formatCliFailure(
  err: unknown,
  stdout: string,
  stderr: string,
): string {
  const head = err instanceof Error ? err.message : String(err);
  const stderrTrim = stderr.trim();
  const stdoutTrim = stdout.trim();
  const parts: string[] = [head];
  if (stderrTrim) parts.push(`stderr: ${truncate(stderrTrim, 4096)}`);
  if (stdoutTrim) parts.push(`stdout: ${truncate(stdoutTrim, 4096)}`);
  return parts.join("\n");
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}… [truncated ${s.length - max} chars]` : s;
}

/**
 * The OrcaSlicer / BambuStudio CLI arguments for one slice, minus the
 * optional `--pipe` progress FIFO, which needs the workdir to exist.
 *
 * Pure, so the argument list can be checked without spawning a slicer.
 */
export function buildSliceArgs(opts: {
  settings: SlicingSettings;
  filamentMap?: string[];
  nozzleVolumeType?: string[];
  nozzleRack?: NozzleRack;
  filamentColours?: string[];
  remap?: FilamentRemap;
  noSlice?: boolean;
  printerPath?: string;
  presetPath?: string;
  filamentPaths: string[];
  outputDir: string;
  inPath: string;
  // OrcaSlicer's journal file (cliLogPath); none for BambuStudio.
  logFile?: string;
}): string[] {
  const {
    settings,
    filamentMap,
    nozzleVolumeType,
    nozzleRack,
    remap,
    noSlice,
    printerPath,
    presetPath,
    filamentPaths,
    outputDir,
    inPath,
    logFile,
  } = opts;
  const args: string[] = [];

  if (settings.exportType === "3mf") {
    args.push("--export-3mf", "result.3mf");
  }

  // A remap needs one colour per new slot; it replaces the quirk's colours.
  const filamentColours = remap ? remap.colours : opts.filamentColours;

  if (!noSlice) {
    const sliceArg = settings.plate === undefined ? "1" : settings.plate;
    args.push("--slice", sliceArg);
  }

  if (settings.arrange !== undefined) {
    args.push("--arrange", settings.arrange ? "1" : "0");
  }

  if (settings.orient !== undefined) {
    args.push("--orient", settings.orient ? "1" : "0");
  }

  if (printerPath && presetPath) {
    args.push("--load-settings", `${printerPath};${presetPath}`);
  }

  if (filamentPaths.length > 0) {
    // OrcaSlicer / BambuStudio CLI expects ALL filament profiles in a single
    // --load-filaments arg, semicolon-separated, in plate slot order.
    // With a remap, the uploaded profiles are the new physical slots and
    // every mixed slot after them gets an empty entry, which
    // --load-defaultfila fills (the remap then copies each mix's preset
    // from its first component).
    const padding = remap
      ? Array(Math.max(0, remap.colours.length - filamentPaths.length)).fill("")
      : [];
    args.push("--load-filaments", [...filamentPaths, ...padding].join(";"));
  }

  if (remap) {
    args.push("--load-defaultfila");
  }

  if (filamentColours && filamentColours.length > 0) {
    // The slot colors, one per loaded filament (bambuddy#3825). Without them
    // the CLI drops the prime tower whenever every slot uses the same preset;
    // with them it also recomputes the flush volumes, as the GUI does.
    args.push("--filament-colour", filamentColours.join(";"));
  }

  if (remap) {
    // Spellings checked against the 02.09.02.62 CLI: dashes (underscores are
    // "Invalid option"), string lists joined by ";", and bool lists only as
    // one "--flag=0,1" argument (a separate value is read as the input file).
    const bools = (values: boolean[]) =>
      values.map((v) => (v ? "1" : "0")).join(",");
    args.push("--filament-mixed-components", remap.components.join(";"));
    args.push("--filament-mixed-sublayer-ratios", remap.ratios.join(";"));
    args.push("--filament-mixed-gradient-range", remap.gradientRange.join(";"));
    if (remap.gradientCurve.some((c) => c !== "")) {
      args.push(
        "--filament-mixed-gradient-curve",
        remap.gradientCurve.join(";"),
      );
    }
    args.push(`--filament-is-mixed=${bools(remap.isMixed)}`);
    args.push(`--filament-mixed-gradient=${bools(remap.gradient)}`);
    args.push("--old-to-new-filament-map", remap.oldToNew.join(","));
  }

  if (filamentMap && filamentMap.length > 0) {
    // Dual-nozzle printers: the CLI reads `filament_map` only from this flag
    // (a value in the process config or the 3MF is ignored), and only in
    // Manual mode -- the auto modes regroup the filaments themselves.
    args.push("--filament-map", filamentMap.join(","));
    args.push("--filament-map-mode", "Manual");
  }

  const volumeTypes =
    nozzleVolumeType && nozzleVolumeType.length > 0
      ? nozzleVolumeType
      : nozzleRack
        ? rackNozzleVolumeTypes(nozzleRack)
        : undefined;
  if (volumeTypes) {
    // Without it the CLI slices every extruder as Standard, whatever nozzle
    // the printer has fitted (bambuddy#3136). A rack without one gets what
    // Bambu Studio writes for it (rackNozzleVolumeTypes).
    args.push("--nozzle-volume-type", volumeTypes.join(","));
  }

  if (nozzleRack) {
    // The hotends of a rack printer (bambuddy#3987): an H3C is one extruder
    // with nine, and a filament prints on the hotend whose type it needs
    // (TPU 2.85mm only on the TPU285 one). Without these the CLI slices for
    // one Standard hotend and the printer refuses the file. Enum lists take
    // "," -- ";" made the 02.09.02.62 and .65 CLIs crash.
    args.push("--extruder-nozzle-count", nozzleRack.counts.join(","));
    args.push("--extruder-nozzle-volume-type", nozzleRack.volumeTypes.join(","));
    if (nozzleRack.diameters) {
      args.push("--extruder-nozzle-diameter", nozzleRack.diameters.join(","));
    }
    if (nozzleRack.filaments) {
      // "Nozzle Manual" wants all three: the extruder, the flow (the numbers
      // of the CLI's NozzleVolumeType) and the hotend, counted from 0.
      const hotends = nozzleRack.filaments;
      args.push("--filament-map", hotends.map((h) => extruderOfHotend(nozzleRack, h)).join(","));
      args.push("--filament-map-mode", "Nozzle Manual");
      args.push(
        "--filament-volume-map",
        hotends.map((h) => BAMBU_STUDIO_FLOW_NUMBERS[nozzleRack.volumeTypes[h - 1]]).join(","),
      );
      args.push("--filament-nozzle-map", hotends.map((h) => h - 1).join(","));
    }
  }

  if (settings.bedType) {
    args.push("--curr-bed-type", settings.bedType);
  }

  if (settings.multicolorOnePlate) {
    args.push("--allow-multicolor-oneplate");
  }

  args.push("--allow-newer-file");
  args.push("--outputdir", outputDir);

  if (logFile) {
    args.push("--logfile", logFile);
  }

  args.push(inPath);

  return args;
}

/**
 * A renumbering of the project's filament slots for the CLI's remap mode
 * (bambuddy#3919). `oldToNew` has one 1-based new slot per old slot; every
 * other list has one entry per new slot.
 */
export interface FilamentRemap {
  oldToNew: number[];
  colours: string[];
  isMixed: boolean[];
  components: string[];
  ratios: string[];
  gradient: boolean[];
  gradientRange: string[];
  gradientCurve: string[];
}

const HEX_COLOUR = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const isBools = (v: unknown): v is boolean[] =>
  Array.isArray(v) && v.every((x) => typeof x === "boolean");

/**
 * Parse `settings.filamentRemap`, or undefined when it is absent. `uploaded`
 * is the number of filament profiles sent: the new physical slots, which can
 * never be more than the new slots.
 */
export function parseFilamentRemap(
  settings: SlicingSettings,
  uploaded: number,
): FilamentRemap | undefined {
  const raw = settings.filamentRemap;
  if (raw === undefined || raw === "") return undefined;
  const invalid = (why: string) =>
    new AppError(400, "Invalid filamentRemap", why);

  let parsed: Partial<FilamentRemap>;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw invalid("filamentRemap must be JSON");
  }
  const { oldToNew, colours, isMixed, components, ratios } = parsed;
  const { gradient, gradientRange, gradientCurve } = parsed;
  if (
    !Array.isArray(oldToNew) ||
    !oldToNew.every((x) => Number.isInteger(x)) ||
    !isStrings(colours) ||
    !isBools(isMixed) ||
    !isStrings(components) ||
    !isStrings(ratios) ||
    !isBools(gradient) ||
    !isStrings(gradientRange) ||
    !isStrings(gradientCurve)
  ) {
    throw invalid(
      "filamentRemap needs oldToNew, colours, isMixed, components, ratios, " +
        "gradient, gradientRange and gradientCurve",
    );
  }
  const slots = colours.length;
  const lists = [isMixed, components, ratios, gradient, gradientRange];
  if ([...lists, gradientCurve].some((list) => list.length !== slots)) {
    throw invalid(`every per-slot list must have ${slots} entries`);
  }
  if (!colours.every((c) => HEX_COLOUR.test(c))) {
    throw invalid("colours must be #RRGGBB or #RRGGBBAA");
  }
  if (!oldToNew.every((n) => n >= 1 && n <= slots)) {
    throw invalid(`oldToNew must map every old slot to 1..${slots}`);
  }
  if (uploaded > slots) {
    throw invalid(`${uploaded} filament profiles for ${slots} slots`);
  }
  return parsed as FilamentRemap;
}

/** Whether to export without slicing; only with exportType "3mf". */
export function parseNoSlice(settings: SlicingSettings): boolean {
  const raw = settings.noSlice;
  const on = raw === true || raw === "true" || raw === "1";
  if (on && settings.exportType !== "3mf") {
    throw new AppError(
      400,
      "noSlice needs exportType 3mf",
      "Without slicing, only the 3MF project can be exported",
    );
  }
  return on;
}

/**
 * Parse `settings.filamentMap` into one extruder id per filament.
 *
 * Returns undefined when no map was given, which leaves the CLI arguments
 * untouched. A map that is present but malformed is the caller's error and
 * answered with a 400, rather than guessed at: a wrong map prints the wrong
 * colours, which is worse than a refused slice.
 */
export function parseFilamentMap(
  settings: SlicingSettings,
): string[] | undefined {
  const raw = settings.filamentMap;
  if (raw === undefined || raw === null) return undefined;
  const entries = String(raw)
    .split(/[,;]/)
    .map((e) => e.trim())
    .filter((e) => e.length > 0);
  if (entries.length === 0) return undefined;
  for (const e of entries) {
    if (!/^[1-9][0-9]*$/.test(e)) {
      throw new AppError(
        400,
        `Invalid filamentMap "${String(raw)}"`,
        "filamentMap must list one 1-based extruder id per filament, e.g. \"1,2\"",
      );
    }
  }
  return entries;
}

// The flows each CLI's `nozzle_volume_type` takes for one extruder, spelt as
// the enum names it parses (`s_keys_map_NozzleVolumeType` in its
// PrintConfig.cpp). Hybrid is left out: it names a profile's mixed slots,
// never one extruder's nozzle. OrcaSlicer has no TPU285.
const BAMBU_STUDIO_FLOWS = ["Standard", "High Flow", "TPU High Flow", "TPU285", "E3D High Flow"];
// `NozzleVolumeType` in Bambu Studio's PrintConfig.hpp, for the options that
// take the number (`filament_volume_map`); 2 is Hybrid.
const BAMBU_STUDIO_FLOW_NUMBERS: Record<string, number> = {
  Standard: 0,
  "High Flow": 1,
  "TPU High Flow": 3,
  TPU285: 4,
  "E3D High Flow": 5,
};
const ORCASLICER_FLOWS = ["Standard", "High Flow", "TPU High Flow", "E3D High Flow"];

function nozzleVolumeTypes(flavor: string | undefined): Map<string, string> {
  const names = isBambuStudio(flavor) ? BAMBU_STUDIO_FLOWS : ORCASLICER_FLOWS;
  return new Map(names.map((name) => [name.toLowerCase(), name]));
}

// What a rack printer's extruder is when its hotends differ (bambuddy#3987):
// Bambu Studio's own value for an H3C with a TPU285 hotend. BambuStudio only.
const MIXED_NOZZLE_VOLUME_TYPE = "Hybrid";

/**
 * Each extruder's `nozzle_volume_type` for a rack: its hotends' type when they
 * all have one, else "Hybrid", as Bambu Studio writes it for an H3C with a
 * TPU285 hotend among Standard ones. Derived here rather than sent by the
 * caller, so a caller can send a rack without risking a 400 from an older
 * sidecar that knows neither the rack nor "Hybrid".
 */
export function rackNozzleVolumeTypes(rack: NozzleRack): string[] {
  const out: string[] = [];
  let next = 0;
  for (const count of rack.counts) {
    const own = new Set(rack.volumeTypes.slice(next, next + count));
    next += count;
    out.push(own.size === 1 ? [...own][0] : MIXED_NOZZLE_VOLUME_TYPE);
  }
  return out;
}

/** The hotends of a rack printer, for the CLI's `extruder_nozzle_*` options. */
export interface NozzleRack {
  // Hotends per extruder, in extruder order.
  counts: number[];
  // One type per hotend, extruders in order, each extruder's in rack order.
  volumeTypes: string[];
  // One diameter per hotend, same order; undefined when not given.
  diameters?: string[];
  // The hotend of each filament, 1-based through the rack; undefined leaves
  // the choice to the CLI.
  filaments?: number[];
}

function listOf(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  return String(raw)
    .split(/[,;]/)
    .map((e) => e.trim())
    .filter((e) => e.length > 0);
}

/** The 1-based extruder that carries hotend `hotend` (1-based through the rack). */
function extruderOfHotend(rack: NozzleRack, hotend: number): number {
  let left = hotend;
  const index = rack.counts.findIndex((count) => (left -= count) <= 0);
  return index + 1;
}

/**
 * Parse `extruderNozzleCount`, `extruderNozzleVolumeType` and
 * `extruderNozzleDiameter` into a rack.
 *
 * Returns undefined when no rack was given, which leaves the CLI arguments
 * untouched. Anything the CLI could misread is a 400: a count that is not a
 * whole number, a type it does not know, lists that do not add up, or a rack
 * on the OrcaSlicer image, whose CLI was never checked with these options.
 */
export function parseNozzleRack(
  settings: SlicingSettings,
  flavor: string | undefined = process.env.SLICER_FLAVOR,
): NozzleRack | undefined {
  const counts = listOf(settings.extruderNozzleCount);
  const types = listOf(settings.extruderNozzleVolumeType);
  const diameters = listOf(settings.extruderNozzleDiameter);
  const filaments = listOf(settings.filamentNozzleMap);
  if (![counts, types, diameters, filaments].some((list) => list.length > 0)) {
    return undefined;
  }
  const invalid = (detail: string) =>
    new AppError(400, "Invalid nozzle rack", detail);
  if (!isBambuStudio(flavor)) {
    throw invalid("A nozzle rack is only supported by the BambuStudio sidecar");
  }
  const parsedCounts = counts.map((c) => {
    if (!/^[1-9]\d*$/.test(c)) {
      throw invalid(`extruderNozzleCount must list whole numbers, got "${c}"`);
    }
    return Number(c);
  });
  if (parsedCounts.length === 0) {
    throw invalid("extruderNozzleCount is required with a nozzle rack");
  }
  const total = parsedCounts.reduce((a, b) => a + b, 0);
  if (types.length !== total) {
    throw invalid(
      `extruderNozzleVolumeType must list one type per hotend (${total}), got ${types.length}`,
    );
  }
  const known = nozzleVolumeTypes(flavor);
  const volumeTypes = types.map((t) => {
    const name = known.get(t.toLowerCase());
    if (!name) {
      throw invalid(
        `Unknown hotend type "${t}"; expected one of ${[...known.values()].join(", ")}`,
      );
    }
    return name;
  });
  if (diameters.length > 0) {
    if (diameters.length !== total) {
      throw invalid(
        `extruderNozzleDiameter must list one diameter per hotend (${total}), got ${diameters.length}`,
      );
    }
    for (const d of diameters) {
      if (!/^\d+(\.\d+)?$/.test(d) || Number(d) <= 0) {
        throw invalid(`extruderNozzleDiameter must list diameters in mm, got "${d}"`);
      }
    }
  }
  for (const f of filaments) {
    if (!/^[1-9]\d*$/.test(f) || Number(f) > total) {
      throw invalid(`filamentNozzleMap must list hotends 1 to ${total}, got "${f}"`);
    }
  }
  if (filaments.length > 0 && listOf(settings.filamentMap).length > 0) {
    throw invalid("filamentNozzleMap names the extruder too: send no filamentMap beside it");
  }
  return {
    counts: parsedCounts,
    volumeTypes,
    diameters: diameters.length > 0 ? diameters : undefined,
    ...(filaments.length > 0 ? { filaments: filaments.map(Number) } : {}),
  };
}

/**
 * Parse `settings.nozzleVolumeType` into one flow per extruder.
 *
 * Returns undefined when none was given, which leaves the CLI arguments
 * untouched. An unknown flow is answered with a 400 rather than dropped: the
 * CLI would fall back to Standard, which is the very mismatch this is for.
 */
export function parseNozzleVolumeType(
  settings: SlicingSettings,
  flavor: string | undefined = process.env.SLICER_FLAVOR,
): string[] | undefined {
  const raw = settings.nozzleVolumeType;
  if (raw === undefined || raw === null) return undefined;
  const entries = String(raw)
    .split(/[,;]/)
    .map((e) => e.trim())
    .filter((e) => e.length > 0);
  if (entries.length === 0) return undefined;
  const known = nozzleVolumeTypes(flavor);
  return entries.map((e) => {
    const name = known.get(e.toLowerCase());
    if (!name) {
      const listed = [...known.values()].map((n) => `"${n}"`).join(", ");
      throw new AppError(
        400,
        `Invalid nozzleVolumeType "${String(raw)}"`,
        `nozzleVolumeType must list one of ${listed} per extruder, e.g. "High Flow,Standard"`,
      );
    }
    return name;
  });
}

export function parseDiskFilamentNames(settings: SlicingSettings): string[] {
  // settings.filaments wins over the legacy single settings.filament so a
  // multi-color caller can drop the legacy field without it sneaking back in.
  if (settings.filaments && settings.filaments.length > 0) {
    return settings.filaments
      .split(/[,;]/)
      .map((n) => n.trim())
      .filter((n) => n.length > 0);
  }
  if (settings.filament && settings.filament.length > 0) {
    return [settings.filament];
  }
  return [];
}

export function parseBundleFilamentNames(settings: SlicingSettings): string[] {
  // Mirrors parseDiskFilamentNames but reads the bundle-specific fields.
  // Exists as a separate function rather than overloading filaments/filament
  // because the bundle path may want to coexist with legacy disk-name input
  // (e.g. printer/process from bundle, single legacy filament from disk).
  if (settings.filamentNames && settings.filamentNames.length > 0) {
    return settings.filamentNames
      .split(/[,;]/)
      .map((n) => n.trim())
      .filter((n) => n.length > 0);
  }
  if (settings.filamentName && settings.filamentName.length > 0) {
    return [settings.filamentName];
  }
  return [];
}

// Convenience wrapper that returns undefined when either the bundle id or
// preset name is missing — lets the caller pass the result straight to
// materializeProfile's `directPath`, where undefined means "no bundle
// source, fall back to upload/disk lookup as usual".
async function bundlePathOrUndefined(
  bundleId: string | undefined,
  category: "printer" | "process" | "filament",
  presetName: string | undefined,
): Promise<string | undefined> {
  if (!bundleId || !presetName) return undefined;
  return await resolveBundlePresetPath(bundleId, category, presetName);
}

/**
 * Pull print time and filament usage out of a G-code header.
 *
 * The two slicers write the same facts in different words, and only
 * OrcaSlicer's spelling was ever handled:
 *
 *   OrcaSlicer     ; filament used [mm] = 237.97
 *                  ; filament used [g] = 0.72
 *   BambuStudio    ; total filament length [mm] : 240.69
 *                  ; total filament weight [g] : 0.72
 *
 * So every slice through the BambuStudio image reported
 * `X-Filament-Used-G: 0` and `X-Filament-Used-Mm: 0`. Print time survived by
 * luck -- BambuStudio happens to write "total estimated time:", which the
 * first pattern already matched -- which is why the gap went unnoticed:
 * the response looked populated.
 *
 * Patterns are tried in order and the first that matches wins. Anchoring on
 * the full label matters: the CONFIG_BLOCK further down the same file is full
 * of `filament_*` keys that a looser pattern would happily match.
 */
const PRINT_TIME_PATTERNS = [
  // BambuStudio, and OrcaSlicer's "; model printing time: ...; total estimated time: ..."
  /total estimated time:\s*((?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?)/i,
  // PrusaSlicer-descended spelling, still emitted by some OrcaSlicer builds
  /; estimated printing time \(normal mode\) =\s*((?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?)/i,
];

// A print with several filaments gets one value per filament on the same
// line: "; total filament weight [g] : 18.40,18.33" (BambuStudio) or
// "; filament used [g] = 18.40, 18.33" (OrcaSlicer). The print's total is
// their sum (bambuddy#3764).
const NUMBER_LIST = String.raw`(\d+(?:\.\d+)?(?:[ \t]*,[ \t]*\d+(?:\.\d+)?)*)`;

const FILAMENT_MM_PATTERNS = [
  new RegExp(String.raw`; filament used \[mm\] =[ \t]*` + NUMBER_LIST),
  new RegExp(String.raw`; total filament length \[mm\][ \t]*:[ \t]*` + NUMBER_LIST),
];

const FILAMENT_G_PATTERNS = [
  new RegExp(String.raw`; filament used \[g\] =[ \t]*` + NUMBER_LIST),
  new RegExp(String.raw`; total filament weight \[g\][ \t]*:[ \t]*` + NUMBER_LIST),
];

function summedNumbers(content: string, patterns: RegExp[]): number {
  for (const pattern of patterns) {
    const match = content.match(pattern);
    if (match) {
      const total = match[1]
        .split(",")
        .reduce((sum, value) => sum + parseFloat(value), 0);
      return Math.round(total * 100) / 100;
    }
  }
  return 0;
}

function parseDuration(content: string, patterns: RegExp[]): number {
  for (const pattern of patterns) {
    const match = content.match(pattern);
    if (!match) continue;
    const days = parseInt(match[2] || "0");
    const hours = parseInt(match[3] || "0");
    const minutes = parseInt(match[4] || "0");
    const seconds = parseInt(match[5] || "0");
    return days * 86400 + hours * 3600 + minutes * 60 + seconds;
  }
  return 0;
}

function parseMetaDataFromString(content: string): SliceMetaData {
  try {
    return {
      printTime: parseDuration(content, PRINT_TIME_PATTERNS),
      filamentUsedG: summedNumbers(content, FILAMENT_G_PATTERNS),
      filamentUsedMm: summedNumbers(content, FILAMENT_MM_PATTERNS),
    };
  } catch (err) {
    console.error("Failed to parse metadata from string:", err);
    return { printTime: 0, filamentUsedG: 0, filamentUsedMm: 0 };
  }
}

interface MaterializeProfileArgs {
  inputDir: string;
  filename: string;
  category: ProfileCategory;
  uploaded: Buffer | undefined;
  // Pre-resolved on-disk path. Used by the bundle selector to point at a
  // file inside DATA_PATH/bundles/<id>/<category>/. Skips diskName's
  // implicit "<base>/<categoryDir>/<name>.json" composition because the
  // bundle layout doesn't follow that flat shape.
  directPath?: string | undefined;
  diskName: string | undefined;
  diskBase: string;
  diskCategoryDir: string;
  bundledProfilesPath: string | undefined;
  libraryProfilesPath?: string;
  // Last word on the resolved profile before it is written for the CLI.
  beforeWrite?: (profile: ProfileJson) => void;
}

interface RenamedPrinter {
  name: string;
  stockParent: string;
}

const STORED_PROFILE_NAME_RE = /^[a-zA-Z0-9]+$/;

async function materializeProfile(
  args: MaterializeProfileArgs,
): Promise<string | undefined> {
  let raw: string;
  let isUserUpload: boolean;

  if (args.uploaded && args.uploaded.length > 0) {
    raw = args.uploaded.toString("utf-8");
    isUserUpload = true;
  } else if (args.directPath) {
    try {
      raw = await fs.readFile(args.directPath, "utf-8");
    } catch (err) {
      throw new AppError(
        500,
        `Failed to read ${args.category} profile from bundle: ${args.directPath}`,
        err instanceof Error ? err.message : String(err),
      );
    }
    isUserUpload = false;
  } else if (args.diskName) {
    // Stored profiles are saved under names of letters and digits only
    // (POST /profiles/:category); any other name from a slice request is
    // refused before it becomes a path, as a bundle id is.
    if (!STORED_PROFILE_NAME_RE.test(args.diskName)) {
      throw new AppError(400, `Invalid stored ${args.category} profile name`);
    }
    const diskPath = path.join(
      args.diskBase,
      args.diskCategoryDir,
      `${args.diskName}.json`,
    );
    try {
      raw = await fs.readFile(diskPath, "utf-8");
    } catch (err) {
      throw new AppError(
        500,
        `Failed to read stored ${args.category} profile "${args.diskName}"`,
        err instanceof Error ? err.message : String(err),
      );
    }
    isUserUpload = false;
  } else {
    return undefined;
  }

  let profile: ProfileJson;
  try {
    profile = JSON.parse(raw) as ProfileJson;
  } catch (err) {
    const status = isUserUpload ? 400 : 500;
    const sourceLabel = isUserUpload ? "uploaded" : "stored";
    throw new AppError(
      status,
      `Invalid JSON in ${sourceLabel} ${args.category} profile`,
      err instanceof Error ? err.message : String(err),
    );
  }

  if (typeof profile.inherits === "string" && profile.inherits.length > 0) {
    if (!args.bundledProfilesPath) {
      throw new AppError(
        500,
        `Profile resolution required but bundled profiles path is not configured (category=${args.category} inherits="${profile.inherits}")`,
        "Set BUNDLED_PROFILES_PATH or ORCASLICER_PATH so the resolver can locate resources/profiles/BBL.",
      );
    }
    profile = await resolveProfile(profile, args.category, {
      bundledProfilesPath: args.bundledProfilesPath,
      libraryProfilesPath: args.libraryProfilesPath,
    });
  }

  ensureProfileType(profile, args.category);
  normalizeFromField(profile);
  args.beforeWrite?.(profile);

  const outPath = path.join(args.inputDir, args.filename);
  try {
    await fs.writeFile(outPath, JSON.stringify(profile));
  } catch (err) {
    throw new AppError(
      500,
      `Failed to write resolved ${args.category} profile`,
      err instanceof Error ? err.message : String(err),
    );
  }
  return outPath;
}

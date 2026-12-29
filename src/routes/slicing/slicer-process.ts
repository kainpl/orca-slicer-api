// The one place a slicer is started, and the one place it is ended.
//
// A slicer belongs to the request it was started for: it is ended when the
// caller goes away (a farm that gave up closes the connection) and when this
// service stops. Before sidecar 9 nothing ended it, and an abandoned slice
// went on to the end for nobody.

import { spawn, type ChildProcess } from "child_process";
import { promises as fs } from "fs";
import * as os from "os";

// How much of each stream is kept.
const OUTPUT_LIMIT = 16 * 1024 * 1024;

const running = new Map<ChildProcess, () => void>();

let belowNormal = false;

/**
 * From now on a slicer gives way to every other program of the computer. For
 * the service beside a farm: a heavy slice must not take the processor from
 * the printers' connections. The service itself keeps its priority, or it
 * could not even answer on a busy computer.
 */
export function slicersGiveWay(yes = true): void {
  belowNormal = yes;
}

/** The slicer was ended by us, not by itself. */
export class SlicerEnded extends Error {
  constructor() {
    super("The slicer was ended: nobody waits for this slice any more");
  }
}

export interface SlicerRun {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

/** End every slicer this process started (the service is stopping). */
export function endAllSlicers(): void {
  for (const end of [...running.values()]) end();
}

/**
 * Windows hands an exit code back as an unsigned 32-bit number, whole: the
 * slicer's `return -50` is 4294967246. (Linux keeps eight bits of it.)
 */
export function signedExitCode(code: number | null): number | null {
  return code === null ? null : code | 0;
}

function collector(stream: NodeJS.ReadableStream | null): () => string {
  const chunks: Buffer[] = [];
  let length = 0;
  stream?.on("data", (chunk: Buffer) => {
    if (length + chunk.length > OUTPUT_LIMIT) return;
    chunks.push(chunk);
    length += chunk.length;
  });
  return () => Buffer.concat(chunks).toString("utf-8");
}

/**
 * Run the slicer to its end. Rejects when it could not be started and, with
 * `SlicerEnded`, when it was ended by us; any exit of its own is an answer.
 *
 * `tmpDir` becomes the slicer's temporary folder: both slicers leave their
 * `bamboo_model` / `orcaslicer_model` folder behind, and there it goes with
 * the slice.
 */
export async function runSlicer(
  binary: string,
  args: string[],
  opts: { tmpDir: string; signal?: AbortSignal },
): Promise<SlicerRun> {
  const { tmpDir, signal } = opts;
  await fs.mkdir(tmpDir, { recursive: true });
  if (signal?.aborted) throw new SlicerEnded();
  return new Promise<SlicerRun>((resolve, reject) => {
    const child = spawn(binary, args, {
      // The rest is inherited: DISPLAY / XDG_* are used by some slicer plugins.
      env: { ...process.env, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir },
      windowsHide: true,
    });
    if (belowNormal && child.pid !== undefined) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // It has ended already, or the system does not allow it: it slices all the same.
      }
    }
    const stdout = collector(child.stdout);
    const stderr = collector(child.stderr);
    let ended = false;
    const end = () => {
      ended = true;
      child.kill("SIGKILL");
    };
    running.set(child, end);
    signal?.addEventListener("abort", end, { once: true });
    const over = () => {
      running.delete(child);
      signal?.removeEventListener("abort", end);
    };
    child.on("error", (error) => {
      over();
      reject(error);
    });
    // "close", not "exit": the last words are still in the pipes at "exit".
    child.on("close", (exitCode, by) => {
      over();
      if (ended) reject(new SlicerEnded());
      else resolve({ stdout: stdout(), stderr: stderr(), exitCode, signal: by });
    });
  });
}

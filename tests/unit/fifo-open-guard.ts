import { execFileSync, spawnSync } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Whether startProgressReader's open of a FIFO with no writer blocks. A
 * blocking open stops the test worker's main thread, where vitest's own test
 * timeout runs, so a spec that called the reader in-process would hang the
 * run instead of failing. The FIFO specs ask this first, in a child with a
 * limit, and run nothing else when it blocks. Linux only.
 *
 * The child says when it reaches the open: only a child stopped after that
 * blocked in it. One stopped before it (a slow start under load), or one that
 * failed, could not run the check – an error, never "blocks".
 */
export function fifoOpenBlocks(): boolean {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fifo-open-guard-"));
  try {
    const fifo = path.join(dir, "progress.fifo");
    execFileSync("mkfifo", [fifo]);
    const service = new URL("../../src/routes/slicing/slicing.service.ts", import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `const { startProgressReader } = await import(${JSON.stringify(service)});
         process.stdout.write("opening\\n");
         startProgressReader(process.argv[1], "guard").close();
         process.exit(0);`,
        fifo,
      ],
      { timeout: 20000, encoding: "utf-8" },
    );
    const reachedOpen = (child.stdout ?? "").includes("opening");
    if (child.error && reachedOpen) return true;
    if (child.error || child.status !== 0) {
      throw new Error(
        `The FIFO open check could not run (${child.error?.message ?? `exit ${child.status}`}): ${child.stderr}`,
      );
    }
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

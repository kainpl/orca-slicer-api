import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { promises as fs, openSync, closeSync, constants as fsConstants } from "fs";
import * as os from "os";
import * as path from "path";
import { startProgressReader } from "../../src/routes/slicing/slicing.service";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Whether a reader's open() is still waiting on the FIFO: a non-blocking open
// of the write end succeeds only then (ENXIO otherwise) -- and releases it.
function readerWaiting(fifo: string): boolean {
  try {
    closeSync(openSync(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK));
    return true;
  } catch {
    return false;
  }
}

// bambuddy#3805: a slicer that never opens the progress FIFO (Bambu Studio on
// macOS ignores --pipe; any slicer that exits early) left the reader's open()
// blocked in a libuv worker thread. Four of them took the whole pool, and every
// fs call -- /health, uploads, cleanup -- hung until the sidecar restarted.
//
// Linux only: Windows has no FIFOs (Git Bash's mkfifo makes a plain file, on
// which these tests would pass without testing anything). The sidecar runs on
// Linux, where this runs.
describe.skipIf(process.platform === "win32")("progress reader", () => {
  it("frees its worker thread when the slicer never opens the FIFO", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "progress-reader-"));
    try {
      // One more than libuv's default pool of four.
      for (let i = 0; i < 5; i++) {
        const fifo = path.join(dir, `progress${i}.fifo`);
        execFileSync("mkfifo", [fifo]);
        const reader = startProgressReader(fifo, `req${i}`);
        await sleep(100); // let the blocking open() reach a worker thread
        reader.close();
        const answer = await Promise.race([
          fs.access(dir).then(() => "answered"),
          sleep(2000).then(() => "hung"),
        ]);
        expect(answer, `fs call after slice ${i + 1}`).toBe("answered");
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 20000);

  it("frees a reader whose open() was still queued for a worker", async () => {
    // Four other slices' readers hold libuv's whole pool, so this slice's
    // open() has not reached the kernel when its slicer fails and close()
    // runs. A one-shot write open finds no reader then, and the open() would
    // block for good once it got a worker.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "progress-reader-"));
    try {
      for (let round = 0; round < 3; round++) {
        const others = [];
        for (let j = 0; j < 4; j++) {
          const fifo = path.join(dir, `busy${round}-${j}.fifo`);
          execFileSync("mkfifo", [fifo]);
          others.push({ fifo, reader: startProgressReader(fifo, `busy${round}-${j}`) });
        }
        await sleep(100); // the four opens hold the four workers
        const fifo = path.join(dir, `failed${round}.fifo`);
        execFileSync("mkfifo", [fifo]);
        const reader = startProgressReader(fifo, `failed${round}`);
        await sleep(50);
        reader.close();
        // The other slices' slicers open their pipes and finish.
        for (const other of others) {
          readerWaiting(other.fifo);
          other.reader.close();
        }
        await sleep(300);
        expect(readerWaiting(fifo), `reader left waiting in round ${round + 1}`).toBe(false);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 20000);

  it("closes quietly when nothing is waiting on the FIFO", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "progress-reader-"));
    try {
      const fifo = path.join(dir, "progress.fifo");
      execFileSync("mkfifo", [fifo]);
      const reader = startProgressReader(fifo, "twice");
      await sleep(50);
      reader.close();
      // The reader is released now: opening the write end again finds no
      // reader (ENXIO), which must not throw.
      expect(() => reader.close()).not.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

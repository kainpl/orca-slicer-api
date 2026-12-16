import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { promises as fs, openSync, closeSync, writeSync, constants as fsConstants } from "fs";
import * as os from "os";
import * as path from "path";
import { startProgressReader } from "../../src/routes/slicing/slicing.service";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// libuv's worker pool: four, unless UV_THREADPOOL_SIZE sets it. The tests that
// fill it on purpose size themselves to it, and check that it is full, so a
// larger pool cannot let them pass without their scenario.
const POOL = Number(process.env.UV_THREADPOOL_SIZE) || 4;

// Whether every worker is taken: an fs call cannot start. The call stays
// queued and answers once a worker is free.
function poolFull(dir: string): Promise<boolean> {
  return Promise.race([fs.access(dir).then(() => false), sleep(50).then(() => true)]);
}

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
      // One more than libuv's pool.
      for (let i = 0; i < POOL + 1; i++) {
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
    // Other slices' readers hold libuv's whole pool, so this slice's
    // open() has not reached the kernel when its slicer fails and close()
    // runs. A one-shot write open finds no reader then, and the open() would
    // block for good once it got a worker.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "progress-reader-"));
    try {
      for (let round = 0; round < 3; round++) {
        const others = [];
        for (let j = 0; j < POOL; j++) {
          const fifo = path.join(dir, `busy${round}-${j}.fifo`);
          execFileSync("mkfifo", [fifo]);
          others.push({ fifo, reader: startProgressReader(fifo, `busy${round}-${j}`) });
        }
        await sleep(100); // their opens hold every worker
        const fifo = path.join(dir, `failed${round}.fifo`);
        execFileSync("mkfifo", [fifo]);
        const reader = startProgressReader(fifo, `failed${round}`);
        await sleep(50);
        const full = await poolFull(dir);
        reader.close();
        // The other slices' slicers open their pipes and finish.
        for (const other of others) {
          readerWaiting(other.fifo);
          other.reader.close();
        }
        await sleep(300);
        expect(full, `pool full in round ${round + 1}`).toBe(true);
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
      // A second close() of a reader already closed must not throw, and must
      // leave nothing behind.
      expect(() => reader.close()).not.toThrow();
      await sleep(100);
      expect(readerWaiting(fifo)).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("holds nothing after a slice whose slicer wrote its progress", async () => {
    // The common path: the slicer opens the pipe, writes, exits, and the
    // stream has ended before close(). A write end held then would leak a
    // descriptor per slice, and keep a reader's queued read() from its EOF.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "progress-reader-"));
    try {
      const fifo = path.join(dir, "progress.fifo");
      execFileSync("mkfifo", [fifo]);
      const reader = startProgressReader(fifo, "done");
      await sleep(100); // the reader's open() is waiting in the kernel
      const slicer = openSync(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
      writeSync(slicer, '{"total_percent": 100}\n');
      closeSync(slicer);
      await sleep(100);
      reader.close();
      await sleep(100);
      expect(readerWaiting(fifo)).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("holds nothing while the reader's next read() waits for a worker", async () => {
    // The slicer opened the pipe and exited without writing, and the reader's
    // read() is still queued behind other slices' readers when close() runs.
    // The stream has opened but not ended: a write end held now would be the
    // only writer when that read() runs, so it would block for good instead
    // of seeing EOF, and the hold would never be released.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "progress-reader-"));
    try {
      const others: Array<{ fifo: string; reader: { close: () => void } }> = [];
      const busy = async (name: string) => {
        const other = path.join(dir, `${name}.fifo`);
        execFileSync("mkfifo", [other]);
        others.push({ fifo: other, reader: startProgressReader(other, name) });
      };
      for (let j = 0; j < POOL - 1; j++) await busy(`busy${j}`); // all workers but one
      const fifo = path.join(dir, "progress.fifo");
      execFileSync("mkfifo", [fifo]);
      const reader = startProgressReader(fifo, "queued-read"); // the last one
      await sleep(100);
      await busy("queued"); // waits for a worker
      await sleep(50);
      // The slicer opens the pipe (the reader's open() returns, its worker
      // takes the queued open) and exits without writing.
      closeSync(openSync(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK));
      await sleep(50); // the stream has opened; its read() is queued
      const full = await poolFull(dir);
      reader.close();
      for (const other of others) {
        readerWaiting(other.fifo);
        other.reader.close();
      }
      await sleep(300);
      expect(full, "pool full when close() ran").toBe(true);
      expect(readerWaiting(fifo)).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 20000);

  it("holds nothing for a reader whose own open() failed", async () => {
    // The open() fails (here: no FIFO yet; under load: no descriptors left),
    // the stream is destroyed, and its events have come and gone. A write
    // end taken by close() then would never be released.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "progress-reader-"));
    try {
      const fifo = path.join(dir, "progress.fifo");
      const reader = startProgressReader(fifo, "failed-open");
      await sleep(100); // the open() fails with ENOENT
      execFileSync("mkfifo", [fifo]);
      reader.close();
      await sleep(100);
      expect(readerWaiting(fifo)).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import {
  promises as fs,
  openSync,
  closeSync,
  readSync,
  readdirSync,
  readlinkSync,
  writeSync,
  constants as fsConstants,
} from "fs";
import * as os from "os";
import * as path from "path";
import { sliceModel, startProgressReader } from "../../src/routes/slicing/slicing.service";
import { progressStore } from "../../src/routes/slicing/progress-store";
import { fifoOpenBlocks } from "./fifo-open-guard";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// libuv's worker pool: four, unless UV_THREADPOOL_SIZE sets it.
const POOL = Number(process.env.UV_THREADPOOL_SIZE) || 4;

// How both slicers open the progress pipe: O_WRONLY|O_NONBLOCK, which fails
// (ENXIO) while no reader has the FIFO open. Returns the write end, or null.
function slicerOpens(fifo: string): number | null {
  try {
    return openSync(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
  } catch {
    return null;
  }
}

// Whether a reader has the FIFO open (opens and closes a write end).
function readerPresent(fifo: string): boolean {
  const fd = slicerOpens(fifo);
  if (fd === null) return false;
  closeSync(fd);
  return true;
}

// The descriptor this process holds on a path, from /proc.
function fdOn(file: string): number | undefined {
  for (const name of readdirSync("/proc/self/fd")) {
    try {
      if (readlinkSync(`/proc/self/fd/${name}`) === file) return Number(name);
    } catch {
      // gone while listing
    }
  }
  return undefined;
}

function progressLine(totalPercent: number): string {
  return `${JSON.stringify({ message: "Generating G-code", total_percent: totalPercent, plate_percent: totalPercent, plate_index: 1, plate_count: 1 })}\n`;
}

// bambuddy#3805: a blocking reader held one of libuv's worker threads for as
// long as its slicer ran, and for good when the slicer never opened the pipe;
// four of them and every fs call in the sidecar, /health included, waited.
// The reader now waits in the event loop.
//
// Linux only, the sidecar's platform: they rely on its FIFO poll semantics
// and read /proc. (Windows has no FIFOs at all; Git Bash's mkfifo makes a
// plain file, on which they would pass without testing anything.)
const LINUX = process.platform === "linux";
const OPEN_BLOCKS = LINUX && fifoOpenBlocks();

describe.runIf(LINUX)("progress reader's open", () => {
  it("does not block on a FIFO no slicer has opened", () => {
    // The tests below call the reader in this process; a blocking open would
    // hang them, so they run only when it does not.
    expect(OPEN_BLOCKS, "startProgressReader blocked opening the FIFO").toBe(false);
  });
});

describe.runIf(LINUX && !OPEN_BLOCKS)("progress reader", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "progress-reader-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  function fifoAt(name: string): string {
    const fifo = path.join(dir, name);
    execFileSync("mkfifo", [fifo]);
    return fifo;
  }

  it("takes no worker thread while slicers have not opened their pipes", async () => {
    // Four times the pool: every one of them would hold a worker if it read
    // the FIFO in one.
    const readers = [];
    const fifos = [];
    for (let i = 0; i < POOL * 4; i++) {
      fifos.push(fifoAt(`progress${i}.fifo`));
      readers.push(startProgressReader(fifos[i], `idle${i}`));
    }
    await sleep(100);
    const answer = await Promise.race([
      fs.access(dir).then(() => "answered"),
      sleep(1000).then(() => "hung"),
    ]);
    for (const reader of readers) reader.close();
    expect(answer).toBe("answered");
    await sleep(50);
    for (const fifo of fifos) expect(readerPresent(fifo)).toBe(false);
  });

  it("has the read end open when it returns, so the slicer's pipe open succeeds", () => {
    const fifo = fifoAt("progress.fifo");
    const reader = startProgressReader(fifo, "open-at-once");
    const writeEnd = slicerOpens(fifo);
    reader.close();
    expect(writeEnd).not.toBeNull();
    closeSync(writeEnd as number);
  });

  it("reads the slicer's progress, split lines included, and lets go when the slicer closes the pipe", async () => {
    const fifo = fifoAt("progress.fifo");
    const reader = startProgressReader(fifo, "reads");
    progressStore.start("reads");
    try {
      // The slicer starts later: no end of file is seen before it opens the pipe.
      await sleep(200);
      const writeEnd = slicerOpens(fifo) as number;
      const line = progressLine(42);
      writeSync(writeEnd, line.slice(0, 10));
      await sleep(50);
      writeSync(writeEnd, line.slice(10));
      await sleep(100);
      expect(progressStore.get("reads")?.totalPercent).toBe(42);
      writeSync(writeEnd, progressLine(77));
      closeSync(writeEnd);
      await sleep(100);
      expect(progressStore.get("reads")?.totalPercent).toBe(77);
      // The slicer's write end has closed: the reader has closed its own end.
      expect(readerPresent(fifo)).toBe(false);
    } finally {
      reader.close();
    }
  });

  it("takes on close() what the slicer wrote before it exited, even when the loop has not read it", () => {
    const fifo = fifoAt("progress.fifo");
    const reader = startProgressReader(fifo, "drain");
    progressStore.start("drain");
    const writeEnd = slicerOpens(fifo) as number;
    writeSync(writeEnd, progressLine(90) + progressLine(100));
    closeSync(writeEnd);
    // No await: the event loop has had no turn to read the pipe.
    reader.close();
    expect(progressStore.get("drain")?.totalPercent).toBe(100);
  });

  it("keeps a character the event loop's read and close()'s read split between them", async () => {
    const fifo = fifoAt("progress.fifo");
    const reader = startProgressReader(fifo, "split");
    progressStore.start("split");
    const writeEnd = slicerOpens(fifo) as number;
    const first = Buffer.from(JSON.stringify({ message: "Start", total_percent: 5 }) + "\n");
    const line = Buffer.from(JSON.stringify({ message: "Génération", total_percent: 12 }) + "\n");
    const cut = line.indexOf(Buffer.from("é")) + 1; // after the first of its two bytes
    // One write: a whole line, then the first byte of "é". Once that line is
    // in the store, the event loop has read the byte too.
    writeSync(writeEnd, Buffer.concat([first, line.subarray(0, cut)]));
    await vi.waitFor(() => expect(progressStore.get("split")?.totalPercent).toBe(5), { timeout: 5000, interval: 5 });
    writeSync(writeEnd, line.subarray(cut));
    closeSync(writeEnd);
    reader.close(); // and close() the rest
    expect(progressStore.get("split")?.stage).toBe("Génération");
  });

  it("reads on close() only a descriptor that is still its own", async () => {
    const fifo = fifoAt("progress.fifo");
    const reader = startProgressReader(fifo, "own-fd");
    progressStore.start("own-fd");
    const itsFd = fdOn(fifo);
    // The slicer writes nothing and exits: the reader sees end of file and
    // its descriptor is closed.
    closeSync(slicerOpens(fifo) as number);
    await sleep(100);
    // Another file now takes the number, with a line waiting in it.
    const other = fifoAt("other.fifo");
    const otherFd = openSync(other, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const otherWriter = slicerOpens(other) as number;
    try {
      expect(otherFd, "the number is taken again").toBe(itsFd);
      writeSync(otherWriter, progressLine(33));
      reader.close();
      expect(progressStore.get("own-fd")?.totalPercent).toBe(0);
      const left = Buffer.alloc(1024);
      expect(left.subarray(0, readSync(otherFd, left)).toString()).toBe(progressLine(33));
    } finally {
      closeSync(otherWriter);
      closeSync(otherFd);
    }
  });

  it("closes its end when the slicer never opened the pipe, and closes quietly twice", async () => {
    const fifo = fifoAt("progress.fifo");
    const reader = startProgressReader(fifo, "never-opened");
    await sleep(50);
    reader.close();
    expect(() => reader.close()).not.toThrow();
    await sleep(50);
    expect(readerPresent(fifo)).toBe(false);
  });

  it("throws when the FIFO cannot be opened", () => {
    expect(() => startProgressReader(path.join(dir, "missing.fifo"), "missing")).toThrow();
  });

  describe("in a slice", () => {
    let savedPath: string | undefined;
    let savedFlavor: string | undefined;
    beforeEach(async () => {
      // A stand-in slicer that opens --pipe as both slicers do (non-blocking,
      // no retry here) and writes one progress line; its output names what
      // the open did.
      const fake = path.join(dir, "fake-slicer.js");
      await fs.writeFile(
        fake,
        [
          "#!/usr/bin/env node",
          'const fs = require("fs");',
          "const args = process.argv.slice(2);",
          'const out = args[args.indexOf("--outputdir") + 1];',
          'const at = args.indexOf("--pipe");',
          'let note = "no-pipe";',
          "if (at !== -1) {",
          "  try {",
          "    const fd = fs.openSync(args[at + 1], fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);",
          `    fs.writeSync(fd, ${JSON.stringify(progressLine(55))});`,
          "    fs.closeSync(fd);",
          '    note = "pipe-written";',
          "  } catch (e) {",
          '    note = "pipe-" + e.code;',
          "  }",
          "}",
          'fs.writeFileSync(out + "/plate_1.gcode", note);',
        ].join("\n"),
        { mode: 0o755 },
      );
      savedPath = process.env.ORCASLICER_PATH;
      savedFlavor = process.env.SLICER_FLAVOR;
      process.env.ORCASLICER_PATH = fake;
      process.env.SLICER_FLAVOR = "orca";
    });
    afterEach(() => {
      if (savedPath === undefined) delete process.env.ORCASLICER_PATH;
      else process.env.ORCASLICER_PATH = savedPath;
      if (savedFlavor === undefined) delete process.env.SLICER_FLAVOR;
      else process.env.SLICER_FLAVOR = savedFlavor;
    });

    it("the slicer finds the read end open and its progress reaches the store", async () => {
      const result = await sliceModel(Buffer.from("solid cube\nendsolid cube\n"), "cube.stl", {
        requestId: "in-a-slice",
      });
      try {
        expect(await fs.readFile(result.gcodes[0], "utf-8")).toBe("pipe-written");
        expect(progressStore.get("in-a-slice")?.totalPercent).toBe(55);
      } finally {
        await fs.rm(result.workdir, { recursive: true, force: true });
      }
    });
  });
});

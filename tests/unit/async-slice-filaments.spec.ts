import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import supertest from "supertest";
import { promises as fs } from "fs";
import path from "path";
import os from "os";

// The asynchronous slice route read one `filamentProfile` into a `filament:`
// key the slicing service never reads, so every uploaded filament profile was
// dropped and the job sliced with the project's own filaments. It now passes
// them as the synchronous route does: one per slot, in upload order.

const ORIGINAL_ENV = { ...process.env };
let scratchRoot: string;

beforeEach(async () => {
  process.env = { ...ORIGINAL_ENV };
  scratchRoot = await fs.mkdtemp(path.join(os.tmpdir(), "async-slice-"));
  process.env.DATA_PATH = path.join(scratchRoot, "data");
  await fs.mkdir(process.env.DATA_PATH, { recursive: true });
});

afterEach(async () => {
  vi.doUnmock("../../src/routes/slicing/slicing.service");
  vi.resetModules();
  process.env = { ...ORIGINAL_ENV };
  await fs.rm(scratchRoot, { recursive: true, force: true });
});

describe("POST /slice-async", () => {
  it("hands every uploaded filament profile to the slicer, in order", async () => {
    const sliceModel = vi.fn(async () => ({ gcodes: [], workdir: scratchRoot }));
    vi.resetModules();
    vi.doMock("../../src/routes/slicing/slicing.service", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../src/routes/slicing/slicing.service")>()),
      sliceModel,
    }));
    const { configureApp } = await import("../../src/index");

    const res = await supertest(configureApp())
      .post("/slice-async")
      .attach("file", Buffer.from("solid cube\nendsolid cube\n"), "cube.stl")
      .attach("filamentProfile", Buffer.from('{"name":"red"}'), "red.json")
      .attach("filamentProfile", Buffer.from('{"name":"black"}'), "black.json");
    expect(res.status).toBe(202);

    await vi.waitFor(() => expect(sliceModel).toHaveBeenCalledTimes(1));
    const profiles = (sliceModel.mock.calls[0] as unknown[])[3] as { filaments?: Buffer[] };
    expect(profiles.filaments?.map((b) => b.toString())).toEqual(['{"name":"red"}', '{"name":"black"}']);
  });
});

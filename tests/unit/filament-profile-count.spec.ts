import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import supertest from "supertest";
import { promises as fs } from "fs";
import path from "path";
import os from "os";

// A Bambu Studio project holds up to 32 physical filaments (`Model.hpp`
// `MAXIMUM_PHYSICAL_FILAMENT_COUNT`), and the farm sends one profile per
// physical slot. Both slice routes took at most 16, so a project with more
// filaments of its own than that could be sliced only with its own settings.

const ORIGINAL_ENV = { ...process.env };
let scratchRoot: string;

beforeEach(async () => {
  process.env = { ...ORIGINAL_ENV };
  scratchRoot = await fs.mkdtemp(path.join(os.tmpdir(), "filament-count-"));
  process.env.DATA_PATH = path.join(scratchRoot, "data");
  await fs.mkdir(process.env.DATA_PATH, { recursive: true });
});

afterEach(async () => {
  vi.doUnmock("../../src/routes/slicing/slicing.service");
  vi.resetModules();
  process.env = { ...ORIGINAL_ENV };
  await fs.rm(scratchRoot, { recursive: true, force: true });
});

describe.each(["/slice", "/slice-async"])("POST %s", (route) => {
  it("takes 32 filament profiles and refuses a 33rd", async () => {
    const sliceModel = vi.fn(async () => ({ gcodes: [], workdir: scratchRoot }));
    vi.resetModules();
    vi.doMock("../../src/routes/slicing/slicing.service", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../src/routes/slicing/slicing.service")>()),
      sliceModel,
    }));
    const { configureApp } = await import("../../src/index");
    const app = configureApp();
    const send = (count: number) => {
      let request = supertest(app).post(route).attach("file", Buffer.from("solid cube\nendsolid cube\n"), "cube.stl");
      for (let n = 1; n <= count; n++) {
        request = request.attach("filamentProfile", Buffer.from(`{"name":"f${n}"}`), `f${n}.json`);
      }
      return request;
    };

    await send(32);
    await vi.waitFor(() => expect(sliceModel).toHaveBeenCalledTimes(1));
    const profiles = (sliceModel.mock.calls[0] as unknown[])[3] as { filaments?: Buffer[] };
    expect(profiles.filaments).toHaveLength(32);

    const refused = await send(33);
    expect(refused.status).toBe(400);
    expect(refused.text).toMatch(/filamentProfile/);
    expect(sliceModel).toHaveBeenCalledTimes(1);
  });
});

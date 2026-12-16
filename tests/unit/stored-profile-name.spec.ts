import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { materializeSliceProfiles } from "../../src/routes/slicing/slicing.service";

// A slice may name a stored profile (settings.printer / preset / filament /
// filaments) instead of uploading one. Stored profiles are saved under names
// of letters and digits only, so any other name is refused before it becomes
// a path: "../../elsewhere/victim" read a .json outside the data folder.
describe("stored profile names in a slice", () => {
  let root: string;
  let inputDir: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "stored-name-"));
    inputDir = path.join(root, "input");
    await fs.mkdir(inputDir);
    await fs.mkdir(path.join(root, "data", "printers"), { recursive: true });
    await fs.writeFile(
      path.join(root, "data", "printers", "Workshop1.json"),
      JSON.stringify({ name: "Workshop 1", type: "machine" }),
    );
    await fs.mkdir(path.join(root, "data", "filaments"), { recursive: true });
    await fs.writeFile(
      path.join(root, "data", "filaments", "Pla1.json"),
      JSON.stringify({ name: "PLA 1", type: "filament" }),
    );
    await fs.mkdir(path.join(root, "elsewhere"));
    await fs.writeFile(
      path.join(root, "elsewhere", "victim.json"),
      JSON.stringify({ name: "not a stored profile", type: "machine" }),
    );
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const slice = (settings: Record<string, string>) =>
    materializeSliceProfiles({
      inputDir,
      settings,
      basePath: path.join(root, "data"),
      bundledProfilesPath: path.join(root, "bundled"),
    });

  it("reads a stored profile by its name", async () => {
    const out = await slice({ printer: "Workshop1" });
    const printer = JSON.parse(await fs.readFile(out.printerPath as string, "utf8"));
    expect(printer.name).toBe("Workshop 1");
  });

  it.each([
    ["printer", "../../elsewhere/victim"],
    ["preset", "../elsewhere/victim"],
    ["filament", "../../elsewhere/victim"],
    ["filaments", "Pla1,../../elsewhere/victim"],
  ])("refuses %s %s with 400", async (field, name) => {
    await expect(slice({ [field]: name })).rejects.toMatchObject({ status: 400 });
  });
});

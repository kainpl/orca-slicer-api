import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "fs";
import http, { type Server } from "http";
import type { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import { configureApp } from "../../src/index";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A 60 mm ball of about a million triangles: long enough to slice to leave it half-way. */
function ball(rings = 700, sectors = 700): Buffer {
  const triangles: number[][] = [];
  const at = (ring: number, sector: number) => {
    const theta = (Math.PI * ring) / rings;
    const phi = (2 * Math.PI * (sector % sectors)) / sectors;
    return [30 * Math.sin(theta) * Math.cos(phi), 30 * Math.sin(theta) * Math.sin(phi), 30 * Math.cos(theta) + 30];
  };
  for (let ring = 0; ring < rings; ring++) {
    for (let sector = 0; sector < sectors; sector++) {
      const [a, b, c, d] = [at(ring, sector), at(ring + 1, sector), at(ring + 1, sector + 1), at(ring, sector + 1)];
      if (ring > 0) triangles.push([...a, ...b, ...d]);
      if (ring < rings - 1) triangles.push([...d, ...b, ...c]);
    }
  }
  const file = Buffer.alloc(84 + 50 * triangles.length);
  file.writeUInt32LE(triangles.length, 80);
  triangles.forEach((triangle, i) => triangle.forEach((v, j) => file.writeFloatLE(v, 84 + 50 * i + 12 + 4 * j)));
  return file;
}

const input = (name: string) => fs.readFile(path.join(__dirname, "../files/input", name));

// A farm that gave up closes the connection. The slicer it was for ends, and
// its folder goes; before sidecar 9 both stayed to the end of the slice.
describe("an abandoned slice", () => {
  let scratch: string;
  let server: Server;
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };

  beforeAll(async () => {
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "abandoned-"));
    Object.assign(process.env, { TMPDIR: scratch, TEMP: scratch, TMP: scratch });
    server = configureApp().listen(0);
  });
  afterAll(async () => {
    server.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(scratch, { recursive: true, force: true });
  });

  it("ends with its connection and leaves nothing behind", async () => {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(ball())], { type: "model/stl" }), "Куля.stl");
    for (const [field, name] of [
      ["printerProfile", "printer.json"],
      ["presetProfile", "process.json"],
      ["filamentProfile", "filament.json"],
    ]) {
      form.append(field, new Blob([new Uint8Array(await input(name))], { type: "application/json" }), name);
    }
    const body = new Response(form);
    const call = http.request({
      port: (server.address() as AddressInfo).port,
      path: "/slice",
      method: "POST",
      headers: { "content-type": body.headers.get("content-type") as string },
    });
    let answered = false;
    call.on("response", () => (answered = true));
    call.on("error", () => {});
    call.end(Buffer.from(await body.arrayBuffer()));

    // Its own temporary folder is made right before the slicer starts.
    let started = false;
    for (let i = 0; i < 600 && !started; i++) {
      await sleep(50);
      const slices = (await fs.readdir(scratch)).filter((name) => name.startsWith("slice-"));
      started = slices.length > 0 && (await fs.readdir(path.join(scratch, slices[0]))).includes("tmp");
    }
    expect(started, "the slicer started").toBe(true);
    await sleep(500);
    expect(answered, "the slice was still running").toBe(false);
    call.destroy();

    // Well before the slice would have come to its own end.
    let left: string[] = ["?"];
    for (let i = 0; i < 40 && left.length > 0; i++) {
      await sleep(50);
      left = await fs.readdir(scratch);
    }
    expect(left).toEqual([]);
  }, 120000);
});

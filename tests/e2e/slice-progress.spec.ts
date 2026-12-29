import { describe, expect, it } from "vitest";
import { request } from "./setup";
import fs from "fs";
import path from "path";

const input = (name: string) => fs.readFileSync(path.join(__dirname, "../files/input", name));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Slice progress", () => {
  // Neither slicer's Windows build reports progress. The answer says so, so
  // that the farm bounds the whole slice instead of waiting for silence.
  it.runIf(process.platform === "win32")("has none to report on Windows", async () => {
    await request
      .post("/slice")
      .responseType("blob")
      .attach("file", input("Cube.3mf"), "Cube.3mf")
      .field("requestId", "e2e-no-progress")
      .expect(200);
    await request.get("/slice/progress/e2e-no-progress").expect(404);
  });

  it.skipIf(process.platform === "win32")("reports the slicer's progress through the pipe, to its terminal frame", async () => {
    await request
      .post("/slice")
      .responseType("blob")
      .attach("file", input("Cube.3mf"), "Cube.3mf")
      .field("requestId", "e2e-progress")
      .expect(200);

    // Kept for a grace window after the slice: a final poll still sees it.
    const progress = await request.get("/slice/progress/e2e-progress").expect(200);
    expect(progress.body.total_percent).toBe(100);
  });
});

describe("Asynchronous slicing", () => {
  // One filament profile, as the project has one filament: Bambu Studio's CLI
  // (02.09.01.70 and 02.09.02.65 alike) ended in SIGSEGV when given two
  // filament profiles for this one-filament project. That the route hands
  // every uploaded profile to the slicer is a unit test
  // (async-slice-filaments.spec.ts); here the G-code shows the uploaded
  // filament (PETG) in place of the project's own (PLA).
  it("slices with the uploaded profiles", async () => {
    const accepted = await request
      .post("/slice-async")
      .attach("file", input("Cube.3mf"), "Cube.3mf")
      .attach("printerProfile", input("printer.json"), "printer.json")
      .attach("presetProfile", input("process.json"), "process.json")
      .attach("filamentProfile", input("filament.json"), "filament.json")
      .expect(202);

    let status = accepted.body.status as string;
    let body = accepted.body as { status: string; message?: string };
    for (let i = 0; i < 300 && (status === "pending" || status === "processing"); i++) {
      await sleep(500);
      body = (await request.get(`/slice-async/${accepted.body.requestId}`).expect(200)).body;
      status = body.status;
    }
    expect(body.message ?? "", "the job's failure").toBe("");
    expect(status).toBe("completed");

    const result = await request
      .get(`/slice-async/${accepted.body.requestId}/result`)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect((result.body as Buffer).toString("utf-8")).toMatch(/^; filament_type = PETG\b/m);
  }, 180000);
});

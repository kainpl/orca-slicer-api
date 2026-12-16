import { describe, expect, it } from "vitest";
import { request } from "./setup";
import fs from "fs";
import path from "path";

const input = (name: string) => fs.readFileSync(path.join(__dirname, "../files/input", name));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Slice progress", () => {
  it("reports the slicer's progress through the pipe, to its terminal frame", async () => {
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
  it("slices with uploaded profiles, more than one filament among them", async () => {
    const accepted = await request
      .post("/slice-async")
      .attach("file", input("Cube.3mf"), "Cube.3mf")
      .attach("printerProfile", input("printer.json"), "printer.json")
      .attach("presetProfile", input("process.json"), "process.json")
      .attach("filamentProfile", input("filament.json"), "filament.json")
      .attach("filamentProfile", input("filament.json"), "filament2.json")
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
  }, 180000);
});

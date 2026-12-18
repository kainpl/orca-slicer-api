import { describe, expect, it } from "vitest";
import express from "express";
import supertest from "supertest";
import { uploadFullPrint, uploadModel } from "../../src/middleware/upload";

/**
 * A model's name reaches the slicer as the caller wrote it.
 *
 * multer reads a part's filename as latin1 unless told otherwise, so a farm
 * sending "Мій кубик.stl" in UTF-8 handed the CLI "ÐÑÐ¹ ÐºÑÐ±Ð¸Ðº.stl" -- and a
 * refusal that quotes the slicer's words quoted that garble back to a person.
 */

const NAME = "Мій кубик.stl";

function echoApp(middleware: express.RequestHandler) {
  const app = express();
  app.post("/", middleware, (req, res) => {
    const files = req.files as { [field: string]: Express.Multer.File[] } | undefined;
    const file = req.file ?? files?.["file"]?.[0];
    res.json({ name: file?.originalname ?? null });
  });
  return supertest(app);
}

describe("model upload names", () => {
  it.each([
    ["uploadFullPrint", uploadFullPrint.fields([{ name: "file", maxCount: 1 }])],
    ["uploadModel", uploadModel.single("file")],
  ])("%s keeps a UTF-8 name whole", async (_name, middleware) => {
    const response = await echoApp(middleware)
      .post("/")
      .attach("file", Buffer.from("solid x\nendsolid x\n"), { filename: NAME, contentType: "model/stl" });
    expect(response.status).toBe(200);
    expect(response.body.name).toBe(NAME);
  });
});

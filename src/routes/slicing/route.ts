import { Router } from "express";
import { uploadFullPrint } from "../../middleware/upload";
import { AppError } from "../../middleware/error";
import type {
  SliceMetaData,
  SlicingSettings,
  UploadedProfiles,
} from "./models";
import { getMetaDataFromFile, removeWorkdir, sliceModel } from "./slicing.service";
import { progressStore } from "./progress-store";
import path from "path";
import { ZipArchive } from "archiver";
import {
  discardUpload,
  generateMetaDataHeaders,
  modelSourceFromUpload,
} from "./helpers";

const router = Router();

// Live progress endpoint. BamDude generates a request_id when it submits
// to POST /slice and polls this in parallel (the POST holds the
// connection open for the duration of the slice — multi-second to
// multi-minute on complex models — so the only way to surface progress
// to the user is a side-channel like this one). Returns 404 once the
// slice has completed and the entry's grace window has elapsed.
router.get("/progress/:requestId", (req, res) => {
  const id = req.params.requestId;
  const snapshot = progressStore.get(id);
  if (!snapshot) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  res.json({
    stage: snapshot.stage,
    total_percent: snapshot.totalPercent,
    plate_percent: snapshot.platePercent,
    plate_index: snapshot.plateIndex,
    plate_count: snapshot.plateCount,
    updated_at: snapshot.updatedAt,
  });
});

router.post(
  "/",
  uploadFullPrint.fields([
    { name: "file", maxCount: 1 },
    { name: "printerProfile", maxCount: 1 },
    { name: "presetProfile", maxCount: 1 },
    // One filament profile per physical slot of the project: a Bambu Studio
    // project holds up to 32 (`Model.hpp` MAXIMUM_PHYSICAL_FILAMENT_COUNT).
    { name: "filamentProfile", maxCount: 32 },
  ]),
  async (req, res) => {
    if (!req.files || Array.isArray(req.files)) {
      throw new AppError(
        400,
        "Invalid file upload format: files must be uploaded as named fields",
      );
    }

    const files = req.files as { [fieldname: string]: Express.Multer.File[] };

    if (!files["file"]) {
      throw new AppError(400, "Model file is required for slicing");
    }

    const modelFile = files["file"][0];

    // The farm that gave up closes the connection: the slicer ends with it.
    const caller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) caller.abort();
    });

    let sliced;
    try {
      sliced = await sliceModel(
        modelSourceFromUpload(modelFile),
        modelFile.originalname,
        req.body as SlicingSettings,
        // Typed, not cast: a misspelt key would drop the uploads unseen.
        {
          printer: files["printerProfile"]?.[0]?.buffer,
          preset: files["presetProfile"]?.[0]?.buffer,
          filaments: files["filamentProfile"]?.map((f) => f.buffer) ?? [],
        } satisfies UploadedProfiles,
        caller.signal,
      );
    } finally {
      // No-op once sliceModel has moved the upload into its workdir; the
      // safety net is for a failure before that point.
      await discardUpload(modelFile);
    }
    const { gcodes, workdir } = sliced;

    // The folder goes once the answer is over, sent whole or cut short.
    if (caller.signal.aborted) {
      await removeWorkdir(workdir);
      return;
    }
    res.on("close", () => void removeWorkdir(workdir));

    if (gcodes.length === 1) {
      const metadata = await getMetaDataFromFile(gcodes[0]);
      res.set(generateMetaDataHeaders(metadata));

      res.download(gcodes[0]);
    } else if (gcodes.length > 1) {
      const metadata: SliceMetaData = {
        printTime: 0,
        filamentUsedG: 0,
        filamentUsedMm: 0,
      };

      for (const filePath of gcodes) {
        if (!filePath.endsWith(".gcode")) continue;

        const fileMetadata = await getMetaDataFromFile(filePath);
        metadata.printTime += fileMetadata.printTime;
        metadata.filamentUsedG += fileMetadata.filamentUsedG;
        metadata.filamentUsedMm += fileMetadata.filamentUsedMm;
      }

      res.set(generateMetaDataHeaders(metadata));

      res.attachment("result.zip");
      const archive = new ZipArchive({ zlib: { level: 9 } });

      archive.on("error", (err) => {
        throw new AppError(500, `Error creating archive: ${err.message}`);
      });

      archive.pipe(res);
      gcodes.forEach((filePath) => {
        archive.file(filePath, { name: path.basename(filePath) });
      });

      await archive.finalize();
    } else {
      throw new AppError(500, "No files generated during slicing");
    }
  },
);

export default router;

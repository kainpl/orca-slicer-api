// The service as BamDude runs it beside itself, for a slicer installed on the
// same computer (`npm run bundle:native` packs it into one file).
//
// It differs from the container's service (index.ts) in who may talk to it:
// 127.0.0.1 only, a port the system gives, and a token made for this one start.
// The API description, the asynchronous route and stored results are not here:
// BamDude uses none of them.

import { renameSync, writeFileSync } from "fs";
import type { AddressInfo } from "net";
import express from "express";
import { errorHandler } from "./middleware/error";
import { requireToken } from "./middleware/token";
import { slicersGiveWay } from "./routes/slicing/slicer-process";
import health from "./routes/health/route";
import profiles from "./routes/profiles/route";
import slicing from "./routes/slicing/route";
import { SIDECAR_VERSION } from "./version";

export function configureNativeApp(token: string) {
  const app = express();
  app.disable("x-powered-by");
  app.use(requireToken(token));
  app.use(express.json());
  app.use("/health", health);
  app.use("/profiles", profiles);
  app.use("/slice", slicing);
  app.use(errorHandler);
  return app;
}

/** Say where the service listens, whole or not at all: the reader polls for the file. */
export function writeReadyFile(file: string, port: number): void {
  writeFileSync(`${file}.tmp`, JSON.stringify({ port, sidecarVersion: SIDECAR_VERSION }));
  renameSync(`${file}.tmp`, file);
}

export function startNative(env: NodeJS.ProcessEnv = process.env) {
  const token = env.SIDECAR_TOKEN;
  const readyFile = env.READY_FILE;
  if (!token || !readyFile) throw new Error("SIDECAR_TOKEN and READY_FILE are required");
  // The slicer inherits this environment, and has no use for either.
  delete env.SIDECAR_TOKEN;
  delete env.READY_FILE;
  slicersGiveWay();
  const server = configureNativeApp(token).listen(0, "127.0.0.1", (error?: Error) => {
    if (error) throw error;
    writeReadyFile(readyFile, (server.address() as AddressInfo).port);
  });
  return server;
}

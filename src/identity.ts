import { readFileSync } from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { SIDECAR_NUMBER, SIDECAR_VERSION } from "./version";

/** What answers, apart from the slicer it runs: part of every GET /health body. */
export interface Identity {
  apiVersion: string;
  sidecarVersion: number;
  nodeVersion: string;
  commit?: string;
}

/** The commit the image's build wrote beside the code (Dockerfile), if it knew one. */
export function commitIn(folder: string): string | undefined {
  try {
    return /^[0-9a-f]{40}$/.exec(readFileSync(path.join(folder, "commit"), "utf-8").trim())?.[0];
  } catch {
    return undefined;
  }
}

const commit = commitIn(path.dirname(fileURLToPath(import.meta.url)));

export const IDENTITY: Identity = {
  apiVersion: SIDECAR_VERSION,
  sidecarVersion: SIDECAR_NUMBER,
  nodeVersion: process.versions.node,
  ...(commit && { commit }),
};

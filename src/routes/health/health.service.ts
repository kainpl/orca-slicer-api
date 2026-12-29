import { execFile } from "child_process";
import { promises as fs } from "fs";
import * as path from "path";
import { SIDECAR_VERSION } from "../../version";

export interface HealthCheck {
  status: "healthy" | "unhealthy";
  timestamp: string;
  // This wrapper's code version (src/version.ts). The slicer's own version
  // is `checks.orcaslicer.version`.
  sidecarVersion: number;
  checks: {
    orcaslicer: {
      available: boolean;
      version?: string;
      error?: string;
    };
    dataPath: {
      accessible: boolean;
      error?: string;
    };
  };
}

/** The child's exit code `execFile` hangs off its error (`code`, a number; a string `code` is a spawn error). */
function exitStatusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" ? code : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type SlicerCheck = HealthCheck["checks"]["orcaslicer"];

// How long one answer of `--help` stands. A farm probes /health before every
// slice; one child per probe was a child per slice.
const SLICER_CHECK_MEMORY_MS = 30_000;

let remembered: { path: string; at: number; check: Promise<SlicerCheck> } | null = null;

/** Drop the remembered slicer check (tests; a changed binary path is a new check anyway). */
export function forgetSlicerCheck(): void {
  remembered = null;
}

function runHelp(orcaPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(orcaPath, ["--help"], { encoding: "utf-8", timeout: 5000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
}

async function checkSlicer(orcaPath: string): Promise<SlicerCheck> {
  try {
    await fs.access(orcaPath, fs.constants.X_OK);
  } catch (error) {
    return { available: false, error: messageOf(error) };
  }
  // Whoever starts this service beside an installed slicer knows its version:
  // OrcaSlicer's Windows build answers `--help` with nothing at all.
  const stated = process.env.SLICER_VERSION;
  if (stated) return { available: true, version: stated };
  try {
    const helpOutput = await runHelp(orcaPath);
    // Extract version from output like "OrcaSlicer-2.3.1:", "OrcaSlicer-01.10.01.50:",
    // or "BambuStudio-02.06.00.51:" — same Node service drives both binaries
    // in BamDude's compose stack, so both prefixes need to match.
    const versionMatch = helpOutput.match(/(?:OrcaSlicer|BambuStudio)-([\d.]+)/);
    return { available: true, version: versionMatch ? versionMatch[1] : "unknown" };
  } catch (versionError) {
    // A non-zero exit and a failure to spawn at all are different things,
    // and the message says which happened.
    const exitStatus = exitStatusOf(versionError);
    return {
      available: false,
      error:
        exitStatus !== undefined && exitStatus !== 0
          ? `OrcaSlicer exited with code ${exitStatus}: ${messageOf(versionError)}`
          : messageOf(versionError),
    };
  }
}

/**
 * The slicer's check, run as an asynchronous child and remembered for
 * SLICER_CHECK_MEMORY_MS: the event loop serving slices is never held by it,
 * and checks that come while one runs share it.
 */
function slicerCheck(orcaPath: string): Promise<SlicerCheck> {
  const now = Date.now();
  if (remembered && remembered.path === orcaPath && now - remembered.at <= SLICER_CHECK_MEMORY_MS) {
    return remembered.check;
  }
  const check = checkSlicer(orcaPath);
  remembered = { path: orcaPath, at: now, check };
  return check;
}

export async function checkHealth(): Promise<HealthCheck> {
  const timestamp = new Date().toISOString();
  const orcaPath = process.env.ORCASLICER_PATH || "/app/squashfs-root/AppRun";
  const checks: HealthCheck["checks"] = {
    orcaslicer: { ...(await slicerCheck(orcaPath)) },
    dataPath: {
      accessible: false,
    },
  };

  try {
    const dataPath = process.env.DATA_PATH || path.join(process.cwd(), "data");
    await fs.access(dataPath, fs.constants.R_OK | fs.constants.W_OK);
    checks.dataPath.accessible = true;
  } catch (error) {
    checks.dataPath.accessible = false;
    checks.dataPath.error =
      error instanceof Error ? error.message : String(error);
  }

  const status =
    checks.orcaslicer.available && checks.dataPath.accessible
      ? "healthy"
      : "unhealthy";

  return {
    status,
    timestamp,
    sidecarVersion: SIDECAR_VERSION,
    checks,
  };
}

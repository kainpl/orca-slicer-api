import { endAllSlicers } from "./routes/slicing/slicer-process";

/**
 * End the running slicers with the service. In a container Node is the first
 * process and has no default for SIGTERM: `docker stop` waited its ten seconds
 * and killed everything.
 */
export function endSlicersOnStop(): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      endAllSlicers();
      process.exit(0);
    });
  }
}

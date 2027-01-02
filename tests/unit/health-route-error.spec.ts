import { describe, expect, it, vi } from "vitest";
import supertest from "supertest";

// A farm reads the wrapper's version from any JSON body of GET /health. An
// exception inside the check went to the error middleware, whose body names
// no version, and the farm then read "older than every version" instead of
// "unhealthy". The route answers 503 with the version itself.

vi.mock("../../src/routes/health/health.service", () => ({
  checkHealth: () => Promise.reject(new Error("disk vanished")),
}));

// The setup file has loaded the app with the real service already.
vi.resetModules();
const { configureApp } = await import("../../src/index");
const { SIDECAR_NUMBER, SIDECAR_VERSION } = await import("../../src/version");

describe("GET /health when the check itself fails", () => {
  it("answers 503 with the wrapper's version", async () => {
    const res = await supertest(configureApp()).get("/health").expect(503);
    expect(res.body.apiVersion).toBe(SIDECAR_VERSION);
    expect(res.body.sidecarVersion).toBe(SIDECAR_NUMBER);
    expect(res.body.status).toBe("unhealthy");
    expect(res.body.error).toContain("disk vanished");
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import * as os from "os";
import * as path from "path";
import supertest from "supertest";
import { configureApp } from "../../src/index";
import { checkHealth } from "../../src/routes/health/health.service";
import { commitIn } from "../../src/identity";
import { SIDECAR_NUMBER, SIDECAR_VERSION } from "../../src/version";

// The wrapper's own version, apart from the slicer's. An install builds this
// image from the fork's branch whenever its operator rebuilds, independently
// of the BamDude it serves — so BamDude can only know whether the wrapper has
// a behaviour by asking. These run without a slicer: the health check then
// answers "unhealthy", and must still say what code is answering.

const root = path.join(__dirname, "../..");
const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("the wrapper's code version", () => {
  it("is x.y.z, and the package says the same", () => {
    expect(SIDECAR_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    for (const file of ["package.json", "package-lock.json"]) {
      const said = JSON.parse(readFileSync(path.join(root, file), "utf-8"));
      expect([file, said.version, said.packages?.[""].version ?? said.version]).toEqual([file, SIDECAR_VERSION, SIDECAR_VERSION]);
    }
  });

  // A BamDude older than x.y.z reads a whole number, takes anything else for
  // an image older than every version, and needs 8 at most.
  it("leaves the whole number older BamDudes read where it stopped", () => {
    expect(SIDECAR_NUMBER).toBe(10);
  });

  it("is reported by the health check beside the slicer's version", async () => {
    process.env.ORCASLICER_PATH = "/no/such/slicer";
    const health = await checkHealth();
    expect(health).toMatchObject({
      apiVersion: SIDECAR_VERSION,
      sidecarVersion: SIDECAR_NUMBER,
      nodeVersion: process.versions.node,
    });
    expect(health.checks.orcaslicer.available).toBe(false);
  });

  it("is in the GET /health body even when the slicer is not available", async () => {
    process.env.ORCASLICER_PATH = "/no/such/slicer";
    const res = await supertest(configureApp()).get("/health").expect(503);
    expect(res.body.apiVersion).toBe(SIDECAR_VERSION);
    expect(res.body.sidecarVersion).toBe(SIDECAR_NUMBER);
    expect(res.body.status).toBe("unhealthy");
  });
});

describe("the commit an image is built from", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "commit-"));
  const file = path.join(dir, "commit");
  afterEach(() => rmSync(file, { force: true }));

  it("is the one its build wrote beside the code", () => {
    writeFileSync(file, `${"0a".repeat(20)}\n`);
    expect(commitIn(dir)).toBe("0a".repeat(20));
  });

  it.each(["", "fatal: not a git repository\n", "HEAD\n"])("is not named when the file says %j", (text) => {
    writeFileSync(file, text);
    expect(commitIn(dir)).toBeUndefined();
  });

  it("is not named without the file, and GET /health then has no such field", async () => {
    expect(commitIn(dir)).toBeUndefined();
    expect(await checkHealth()).not.toHaveProperty("commit");
  });

  // The test images leave the Dockerfile out (.dockerignore): nothing to check there.
  it.skipIf(!existsSync(path.join(root, "Dockerfile")))("needs .git in the build, and both images write the file", () => {
    const ignored = readFileSync(path.join(root, ".dockerignore"), "utf-8").split(/\r?\n/);
    expect(ignored).not.toContain(".git");
    for (const name of ["Dockerfile", "Dockerfile.bambu-studio"]) {
      expect(readFileSync(path.join(root, name), "utf-8")).toMatch(/git rev-parse HEAD > dist\/src\/commit/);
    }
  });
});

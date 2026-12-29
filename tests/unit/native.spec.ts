import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, promises as fs, readFileSync } from "fs";
import type { Server } from "http";
import * as os from "os";
import * as path from "path";
import supertest from "supertest";
import { startNative } from "../../src/native";
import { SIDECAR_VERSION } from "../../src/version";

// The service BamDude runs for an installed slicer: 127.0.0.1, the system's
// port, and only for whoever holds the token of this start.
const TOKEN = "a token of this start";
let dir: string;
let server: Server;
let request: ReturnType<typeof supertest>;
let env: NodeJS.ProcessEnv;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "native-"));
  for (const [key, value] of Object.entries({
    DATA_PATH: dir,
    ORCASLICER_PATH: process.execPath,
    SLICER_VERSION: "2.5.4",
  })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  env = { SIDECAR_TOKEN: TOKEN, READY_FILE: path.join(dir, "ready.json") };
  server = startNative(env);
  for (let i = 0; i < 200 && !existsSync(path.join(dir, "ready.json")); i++) {
    await new Promise((done) => setTimeout(done, 25));
  }
  const ready = JSON.parse(readFileSync(path.join(dir, "ready.json"), "utf-8"));
  expect(ready.sidecarVersion).toBe(SIDECAR_VERSION);
  request = supertest(`http://127.0.0.1:${ready.port}`);
});

afterAll(async () => {
  await new Promise((done) => server.close(done));
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(dir, { recursive: true, force: true });
});

describe("the service BamDude starts itself", () => {
  it("listens on 127.0.0.1 only", () => {
    expect(server.address()).toMatchObject({ address: "127.0.0.1" });
  });

  it.each([
    ["GET", "/health"],
    ["GET", "/profiles/bundled"],
    ["POST", "/profiles/resolve"],
    ["POST", "/slice"],
    ["GET", "/slice/progress/x"],
    ["GET", "/nothing"],
  ])("%s %s is refused without the token", async (method, url) => {
    const call = () => (method === "GET" ? request.get(url) : request.post(url));
    expect((await call()).status).toBe(401);
    expect((await call().set("X-Sidecar-Token", `${TOKEN} `.trim().slice(1))).status).toBe(401);
    expect((await call().set("Authorization", `Bearer ${TOKEN}`)).status).toBe(401);
  });

  it("answers the one who holds it, and says the version it was told", async () => {
    const answer = await request.get("/health").set("X-Sidecar-Token", TOKEN);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      status: "healthy",
      sidecarVersion: SIDECAR_VERSION,
      checks: { orcaslicer: { available: true, version: "2.5.4" } },
    });
  });

  it("invites no page of another origin", async () => {
    const answer = await request.get("/health").set("X-Sidecar-Token", TOKEN).set("Origin", "http://evil.example");
    expect(answer.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("keeps the token out of what the slicer inherits", () => {
    expect(env.SIDECAR_TOKEN).toBeUndefined();
    expect(env.READY_FILE).toBeUndefined();
  });

  it("does not start without a token", () => {
    expect(() => startNative({ READY_FILE: path.join(dir, "other.json") })).toThrow(/SIDECAR_TOKEN/);
  });
});

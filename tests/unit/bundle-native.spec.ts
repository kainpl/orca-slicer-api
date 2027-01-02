import { execFileSync, spawn, type ChildProcess } from "child_process";
import { existsSync, promises as fs, readFileSync } from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SIDECAR_VERSION } from "../../src/version";

// The one file BamDude ships, started the way it starts it: Node alone, from a
// folder without node_modules, with nothing of a shell's environment.
let dir: string;
let child: ChildProcess;
let said = "";
let url: string;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "bundle-native-"));
  await fs.mkdir(path.join(dir, "data"));
  execFileSync(process.execPath, ["scripts/bundle-native.mjs", dir], { cwd: path.join(__dirname, "../..") });
  const env: NodeJS.ProcessEnv = {
    SIDECAR_TOKEN: "t",
    READY_FILE: path.join(dir, "ready.json"),
    DATA_PATH: path.join(dir, "data"),
    ORCASLICER_PATH: process.execPath,
    SLICER_VERSION: "2.5.4",
    SLICER_FLAVOR: "orca",
    TEMP: dir,
    TMP: dir,
    TMPDIR: dir,
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  child = spawn(process.execPath, [path.join(dir, "slicer-wrapper.mjs")], { cwd: dir, env });
  child.stdout?.on("data", (data) => (said += data));
  child.stderr?.on("data", (data) => (said += data));
  for (let i = 0; i < 400 && !existsSync(path.join(dir, "ready.json")) && child.exitCode === null; i++) {
    await new Promise((done) => setTimeout(done, 25));
  }
  expect(existsSync(path.join(dir, "ready.json")), said).toBe(true);
  url = `http://127.0.0.1:${JSON.parse(readFileSync(path.join(dir, "ready.json"), "utf-8")).port}`;
}, 60000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const over = new Promise((done) => child.once("close", done));
    child.kill();
    await over;
  }
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("the packed service", () => {
  it("answers the holder of the token only", async () => {
    expect((await fetch(`${url}/health`)).status).toBe(401);
    const answer = await fetch(`${url}/health`, { headers: { "X-Sidecar-Token": "t" } });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({
      apiVersion: SIDECAR_VERSION,
      nodeVersion: process.versions.node,
      checks: { orcaslicer: { available: true, version: "2.5.4" } },
    });
  });

  it("takes a model and answers the slicer's failure", async () => {
    // The stand-in slicer (Node) knows none of the arguments and fails.
    const form = new FormData();
    form.append("file", new Blob(["solid a\nendsolid a\n"], { type: "model/stl" }), "кубик.stl");
    const answer = await fetch(`${url}/slice`, { method: "POST", body: form, headers: { "X-Sidecar-Token": "t" } });
    expect({ status: answer.status, ...(await answer.json()) }).toMatchObject({
      status: 500,
      message: "Failed to slice the model",
    });
    expect((await fs.readdir(dir)).filter((name) => /^(slice|upload)-/.test(name))).toEqual([]);
  });

  it("says nothing of the token", () => {
    expect(said).not.toMatch(/SIDECAR_TOKEN|X-Sidecar-Token/);
  });

  it("names its version, its packages and their licences", () => {
    const facts = JSON.parse(readFileSync(path.join(dir, "slicer-wrapper.json"), "utf-8"));
    expect(facts.sidecar_version).toBe(SIDECAR_VERSION);
    const licenses = readFileSync(path.join(dir, "LICENSES.txt"), "utf-8");
    for (const { name, version, license } of facts.packages) {
      expect(licenses).toContain(`${name} ${version} – ${license}`);
      // What may go into an AGPL program: nothing with a condition of its own.
      expect(license).toMatch(/^\(?(?:MIT|ISC|0BSD|BSD-[23]-Clause|Apache-2\.0|BlueOak-1\.0\.0)\b/);
    }
  });
});

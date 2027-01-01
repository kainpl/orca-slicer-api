import { existsSync, readFileSync } from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";

// The stage that builds the service, the images that run it, the images its
// e2e tests run in and the Windows runner name one Node.js line, so what is
// tested is what runs. The one-file service is not here: `node22` in
// scripts/bundle-native.mjs is the oldest Node it starts on.
// The test images leave the Dockerfile out (.dockerignore): nothing to compare there.
const root = path.join(__dirname, "../..");
const PLACES: [string, RegExp, number][] = [
  ["Dockerfile", /^FROM node:(\d+)-|nodesource\.com\/node_(\d+)\.x/gm, 2],
  ["Dockerfile.bambu-studio", /^FROM node:(\d+)-|nodesource\.com\/node_(\d+)\.x/gm, 2],
  ["tests/docker/Dockerfile.test", /nodesource\.com\/node_(\d+)\.x/g, 1],
  ["tests/docker/Dockerfile.test.bambu-studio", /nodesource\.com\/node_(\d+)\.x/g, 1],
  [".github/workflows/bamdude-windows.yaml", /node-version: "(\d+)"/g, 1],
];

describe.skipIf(!existsSync(path.join(root, "Dockerfile")))("the Node.js line", () => {
  it.each(PLACES)("is 26 in %s", (file, pattern, count) => {
    const lines = [...readFileSync(path.join(root, file), "utf-8").matchAll(pattern)].map((match) => match[1] ?? match[2]);
    expect(lines).toEqual(Array(count).fill("26"));
  });
});

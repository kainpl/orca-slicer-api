// Pack the service BamDude runs for an installed slicer (src/native-main.ts)
// into one file with everything it needs:
//
//   node scripts/bundle-native.mjs <folder>
//
// writes slicer-wrapper.mjs, LICENSES.txt and slicer-wrapper.json. The same
// sources and lock file give the same bytes: BamDude checks the file's hash.

/* global process, console */
import { build } from "esbuild";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = process.argv[2];
if (!out) throw new Error("usage: node scripts/bundle-native.mjs <folder>");

// CommonJS packages in an ES module still ask for these three.
const banner = [
  'import { createRequire as __createRequire } from "node:module";',
  'import { fileURLToPath as __fileURLToPath } from "node:url";',
  'import { dirname as __pathDirname } from "node:path";',
  "const require = __createRequire(import.meta.url);",
  "const __filename = __fileURLToPath(import.meta.url);",
  "const __dirname = __pathDirname(__filename);",
].join("\n");

const { metafile, outputFiles } = await build({
  absWorkingDir: root,
  entryPoints: ["src/native-main.ts"],
  bundle: true,
  write: false,
  metafile: true,
  platform: "node",
  format: "esm",
  target: "node22",
  define: { "process.env.NODE_ENV": '"production"' },
  // unzipper asks for it only to read from S3, which nothing here does.
  external: ["@aws-sdk/client-s3"],
  legalComments: "none",
  banner: { js: banner },
  outfile: "slicer-wrapper.mjs",
});

const packages = new Map();
for (const input of Object.keys(metafile.inputs)) {
  const at = input.lastIndexOf("node_modules/");
  if (at < 0) continue;
  const parts = input.slice(at + "node_modules/".length).split("/");
  const name = parts[0].startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  const dir = path.join(root, input.slice(0, at), "node_modules", name);
  const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf-8"));
  // Old packages write an object, or a list of them (`licenses`).
  const stated = manifest.license ?? manifest.licenses?.map((entry) => entry.type).join(" OR ");
  const license = typeof stated === "string" ? stated : stated?.type;
  if (!license) throw new Error(`${name} names no licence`);
  const files = readdirSync(dir).filter((file) => /^(?:licen[cs]e|copying|notice)/i.test(file)).sort();
  const read = (file) => readFileSync(path.join(dir, file), "utf-8").replace(/\r\n?/g, "\n").trim();
  // A package without a licence file has the text at the end of its README.
  const readme = readdirSync(dir).find((file) => /^readme/i.test(file));
  const text = files.map(read).join("\n\n") || /^#+ *licen[cs]e\b[^\n]*\n([\s\S]+)$/im.exec(readme ? read(readme) : "")?.[1].trim();
  if (!text) throw new Error(`${name} ships no licence text`);
  packages.set(`${name}@${manifest.version}`, { name, version: manifest.version, license, text });
}
const listed = [...packages.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, value]) => value);
const licenses = [
  "slicer-wrapper.mjs is built from https://github.com/kainpl/orca-slicer-api (AGPL-3.0-or-later)",
  "and holds the packages below, each under its own licence.",
  "",
  ...listed.map(({ name, version, license, text }) => {
    const line = "=".repeat(78);
    return `${line}\n${name} ${version} – ${license}\n${line}\n\n${text}\n`;
  }),
].join("\n");

const version = Number(/^export const SIDECAR_VERSION = (\d+);$/m.exec(readFileSync(path.join(root, "src/version.ts"), "utf-8"))?.[1]);
if (!Number.isInteger(version)) throw new Error("src/version.ts names no SIDECAR_VERSION");

mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, "slicer-wrapper.mjs"), outputFiles[0].text);
writeFileSync(path.join(out, "LICENSES.txt"), licenses);
writeFileSync(
  path.join(out, "slicer-wrapper.json"),
  `${JSON.stringify({ sidecar_version: version, packages: listed.map(({ name, version: v, license }) => ({ name, version: v, license })) }, null, 2)}\n`,
);
console.log(`slicer-wrapper.mjs: ${outputFiles[0].contents.length} bytes, ${listed.length} packages, version ${version}`);

import * as path from "path";

// CON, NUL, COM1 … name a device with any extension.
const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f]/g;
// The slicers open a path of up to 260 characters, and the folder takes its
// share of them.
const STEM_LIMIT = 100;

/**
 * The model's name as a file the slicer can open.
 *
 * A name comes from a farm that may keep what Windows cannot: `a:b.3mf`, a
 * device (`aux.stl`), 200 characters. On Linux every name the caller may send
 * is a file name already, and stays as it is.
 */
export function fileNameForSlicer(name: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return name;
  const ext = path.extname(name).replace(FORBIDDEN, "_");
  let stem = name.slice(0, name.length - path.extname(name).length).replace(FORBIDDEN, "_");
  // By character, so that none is cut in half.
  stem = Array.from(stem).slice(0, STEM_LIMIT).join("").replace(/[. ]+$/, "");
  if (stem === "" || DEVICE.test(stem.split(".")[0].trimEnd())) stem = `_${stem}`;
  return stem + ext;
}

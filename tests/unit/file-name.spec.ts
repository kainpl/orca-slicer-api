import { describe, expect, it } from "vitest";
import { fileNameForSlicer } from "../../src/routes/slicing/file-name";

describe("fileNameForSlicer", () => {
  it.each([
    ["Мій кубик.stl", "Мій кубик.stl"],
    ['a:b*?"<>|c.3mf', "a_b______c.3mf"],
    ["aux.stl", "_aux.stl"],
    ["nul.part.stl", "_nul.part.stl"],
    ["console.stl", "console.stl"],
    ["кубик . .stl", "кубик.stl"],
    [`${"я".repeat(200)}.3mf`, `${"я".repeat(100)}.3mf`],
    [`${"😀".repeat(120)}.stl`, `${"😀".repeat(100)}.stl`],
  ])("on Windows %j becomes %j", (name, expected) => {
    expect(fileNameForSlicer(name, "win32")).toBe(expected);
  });

  it("changes nothing on Linux", () => {
    expect(fileNameForSlicer('a:b*?"<>|.3mf', "linux")).toBe('a:b*?"<>|.3mf');
  });
});

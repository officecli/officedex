import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadWindowState, saveWindowState, themeBackground } from "../window-state.mjs";

const primary = { x: 0, y: 25, width: 1512, height: 949 };
const defaults = { width: 1360, height: 860, minWidth: 720, minHeight: 540 };
function stateFile(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "officedex-window-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "v2", "window-state.json");
}

test("first launch fits the available desktop without exceeding the target", t => {
  const file = stateFile(t);
  const load = area => loadWindowState(file, area, [area]).bounds;
  assert.deepEqual(load(primary), defaults);
  assert.deepEqual(load({ ...primary, width: 1920, height: 800 }), { ...defaults, height: 720 });
  assert.deepEqual(load({ ...primary, width: 640, height: 480 }),
    { width: 640, height: 480, minWidth: 640, minHeight: 480 });
});

test("restore normal bounds and maximization, recover from a missing display or damaged state", t => {
  const file = stateFile(t);
  const second = { ...primary, x: -1512 };
  const normal = { x: -1500, y: 54, width: 900, height: 620 };
  const load = displays => loadWindowState(file, primary, displays);
  saveWindowState(file, { getNormalBounds: () => normal, isMaximized: () => true }, { theme: "dark" });
  assert.deepEqual(load([primary, second]), { bounds: { ...defaults, ...normal }, maximize: true, theme: "dark" });
  assert.deepEqual(load([primary]), { bounds: defaults, maximize: false, theme: "dark" });
  assert.equal(themeBackground("dark"), "#191e23");
  assert.equal(themeBackground("light"), "#f5f6f8");
  writeFileSync(file, JSON.stringify({ x: -20, y: 10, width: 900, height: 650, theme: "sepia" }));
  assert.deepEqual(load([primary, second]), { bounds: { ...defaults, x: 0, y: 25, width: 900, height: 650 }, maximize: false, theme: "light" });
  writeFileSync(file, "{");
  assert.deepEqual(load([primary]), { bounds: defaults, maximize: false, theme: "light" });
});

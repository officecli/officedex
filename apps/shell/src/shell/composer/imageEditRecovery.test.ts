import { afterEach, expect, it, vi } from "vitest";
import { EMPTY_IMAGE_DRAFT } from "../image/composer/imageDraft";
import { imageEditKey, readImageEdit, writeImageEdit } from "./imageEditRecovery";

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

it("keeps the generation settings and reference labels without persisting reference paths", () => {
  const key = imageEditKey("project:a", "b");
  expect(key).not.toBe(imageEditKey("project", "a:b"));
  const image = { ...EMPTY_IMAGE_DRAFT, ratio: "16:9" as const, style: "photo" as const, count: 2,
    references: [{ path: "/private/example/logo.png", name: "logo.png" }] };
  expect(writeImageEdit(key, { text: "Match the logo", image, missing: ["logo.png"] })).toBe(true);
  expect(localStorage.getItem(key)).not.toContain("/private/example");
  expect(readImageEdit(key)).toEqual({ text: "Match the logo", image: { ...image, references: [] }, missing: ["logo.png"] });
});

it("rejects incomplete or damaged snapshots as a whole", () => {
  const key = imageEditKey("project", "base");
  for (const raw of ["{", "null", JSON.stringify({ text: "missing context" }),
    JSON.stringify({ text: "wrong settings", missing: [], image: { ...EMPTY_IMAGE_DRAFT, count: 30 } })]) {
    localStorage.setItem(key, raw);
    expect(readImageEdit(key)).toBeUndefined();
  }
});

it("waits for the desktop write result and reads only the desktop copy", () => {
  const key = imageEditKey("project", "base");
  const snapshot = { text: "Keep the background", image: EMPTY_IMAGE_DRAFT, missing: [] };
  const rows = new Map<string, string>();
  const write = vi.fn((id: string, raw: string | null) => {
    if (raw === null) rows.delete(id); else rows.set(id, raw);
    return true;
  });
  vi.stubGlobal("documents", { readImageEditDraft: (id: string) => rows.get(id) ?? null, writeImageEditDraft: write });
  localStorage.setItem(key, JSON.stringify({ ...snapshot, text: "stale browser draft" }));
  expect(readImageEdit(key)).toBeUndefined();
  expect(writeImageEdit(key, snapshot)).toBe(true);
  expect(readImageEdit(key)).toEqual(snapshot);
  write.mockReturnValueOnce(false);
  expect(writeImageEdit(key, { ...snapshot, text: "refused" })).toBe(false);
  expect(readImageEdit(key)).toEqual(snapshot);
  expect(writeImageEdit(key, { ...snapshot, text: "" })).toBe(true);
  expect(readImageEdit(key)).toBeUndefined();
});

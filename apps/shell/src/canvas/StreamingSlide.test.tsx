import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopAPI, DesktopTask, DrawingAsset } from "../shared/types";
import { PresentationStage } from "./PresentationStage";
import { latestSlide } from "./StreamingSlide";

afterEach(cleanup);
const svg = (content: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9">${content}</svg>`;

it("discards the previous deck when the stream starts a new outline", () => {
  expect(latestSlide([
    { seq: 1, op: "slide.svg", svg: svg("<text>Previous</text>") },
    { seq: 2, op: "deck.begin", slides: 3 },
    { seq: 3, op: "slide.begin", slide: 1 },
  ])).toBeUndefined();
});

it("draws the latest complete page and ignores the late image result from the previous revision", async () => {
  const image = Promise.withResolvers<DrawingAsset>();
  const readDrawingAsset = vi.fn(() => image.promise);
  const api = { readDrawingAsset } as unknown as DesktopAPI;
  const onError = vi.fn();
  const old = { seq: 2, op: "slide.svg", slide: 1, svg: svg('<image href="cover.png"/>'),
    assets: [{ name: "cover.png", digest: "cover" }] };
  const ops = [{ seq: 1, op: "deck.begin", assetsDir: "pool" }, old];
  const task = { id: "deck", status: "running", vibeOps: ops } as DesktopTask;
  const view = render(<PresentationStage task={task} api={api} onError={onError} />);
  expect(readDrawingAsset).toHaveBeenCalledExactlyOnceWith("pool", "cover");
  view.rerender(<PresentationStage task={{ ...task, vibeOps: [...ops,
    { seq: 3, op: "slide.svg", slide: 2, svg: svg("<text>Revised</text>") },
  ] }} api={api} onError={onError} />);
  const page = await screen.findByRole("img", { name: "Slide 2" });
  const source = page.getAttribute("src")!;
  expect(decodeURIComponent(source)).toContain("Revised");
  await act(async () => image.resolve({ digest: "cover", contentType: "image/png", base64: "AA==" }));
  expect(page.getAttribute("src")).toBe(source);
  expect(onError).not.toHaveBeenCalled();
});

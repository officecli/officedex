import { useEffect, useState } from "react";
import { useT } from "@officedex/ui-shared/i18n";
import type { DesktopAPI, VibeOp } from "../shared/types";

export function latestSlide(ops: readonly VibeOp[]) {
  let assetsDir = "";
  let slide = 1;
  let latest: { op: VibeOp; slide: number; assetsDir: string } | undefined;
  for (const op of ops) {
    if (op.op === "deck.begin") {
      assetsDir = op.assetsDir ?? "";
      slide = 1;
      latest = undefined;
    }
    if ((op.op === "slide.begin" || op.op === "slide.svg") && Number.isInteger(op.slide) && op.slide! > 0) slide = op.slide!;
    if (op.op === "slide.svg" && op.svg?.trim()) latest = { op, slide, assetsDir };
  }
  return latest;
}

async function renderSvg(op: VibeOp, assetsDir: string, api: Pick<DesktopAPI, "readDrawingAsset">) {
  const doc = new DOMParser().parseFromString(op.svg!, "image/svg+xml");
  const root = doc.documentElement;
  if (root.localName !== "svg" || root.namespaceURI !== "http://www.w3.org/2000/svg" || doc.querySelector("parsererror")) {
    throw new Error("Invalid slide SVG");
  }
  const refs = new Map(op.assets?.map(({ name, digest }) => [name, digest]));
  const reads = new Map<string, Promise<string>>();
  await Promise.all(Array.from(root.querySelectorAll("image"), async image => {
    const xlink = "http://www.w3.org/1999/xlink";
    const name = image.getAttribute("href") ?? image.getAttributeNS(xlink, "href");
    if (!name || /^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(name)) return;
    const digest = refs.get(name);
    if (!digest || !assetsDir) throw new Error(`Missing slide image: ${name}`);
    let read = reads.get(digest);
    if (!read) {
      read = api.readDrawingAsset(assetsDir, digest).then(asset => {
        if (asset.digest !== digest || !/^image\/(?:png|jpeg|gif|webp)$/i.test(asset.contentType)) {
          throw new Error("Invalid slide image");
        }
        return `data:${asset.contentType};base64,${asset.base64}`;
      });
      reads.set(digest, read);
    }
    image.removeAttributeNS(xlink, "href");
    image.setAttribute("href", await read);
  }));
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(root))}`;
}

export function StreamingSlide({ page, api, onError }: {
  page: NonNullable<ReturnType<typeof latestSlide>>;
  api: Pick<DesktopAPI, "readDrawingAsset">;
  onError: (message: string) => void;
}) {
  const t = useT();
  const { op, assetsDir, slide } = page;
  const [image, setImage] = useState<{ src: string; slide: number }>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setError("");
    renderSvg(op, assetsDir, api).then(src => {
      if (active) setImage({ src, slide });
    }).catch(reason => {
      if (!active) return;
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      onError(message);
    });
    return () => { active = false; };
  }, [op, assetsDir, slide, api, onError]);
  return <div className="shell-live-deck">
    {error && <p role="alert">{error}</p>}
    {image && image.slide === slide && !error && <img className="shell-streamed-slide" alt={t("pptx.stage.slideNumber", { slide: image.slide })}
      src={image.src} />}
  </div>;
}

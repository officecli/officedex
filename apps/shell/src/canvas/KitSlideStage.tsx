import { useEffect, useState } from "react";
import { checkedHostOrigin, type HostConnection } from "../services/hostHttp";
import { CanvasPlaceholder } from "../shell/editor/CanvasPlaceholder";
import { StreamingSlide, type latestSlide } from "./StreamingSlide";

type Page = NonNullable<ReturnType<typeof latestSlide>>;
const inlineAssets = { async readDrawingAsset(): Promise<never> { throw new Error("Streamed slide requires embedded images"); } };

export function KitSlideStage({ sessionId, taskId, connection }: {
  sessionId: string; taskId: string; connection: () => Promise<HostConnection>;
}) {
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState("");
  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | undefined;
    void connection().then(credentials => {
      if (disposed) return;
      const url = checkedHostOrigin(credentials);
      url.protocol = "ws:";
      url.pathname = "/v1/stream";
      const stream = socket = new WebSocket(url);
      stream.onopen = () => {
        if (disposed) return;
        stream.send(JSON.stringify({ type: "auth", token: credentials.token }));
        stream.send(JSON.stringify({ type: "session.subscribe", sessionId }));
      };
      stream.onmessage = event => {
        if (disposed || typeof event.data !== "string") return;
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (msg?.type !== "pptx.vibe_ops" || msg.sessionId !== sessionId || msg.taskId !== taskId ||
            typeof msg.svg !== "string" || !Number.isSafeInteger(msg.slideIndex) || msg.slideIndex < 0) return;
        const slide = msg.slideIndex + 1;
        setError("");
        setPage({ slide, assetsDir: "", op: { seq: slide, op: "slide.svg", svg: msg.svg, slide } });
      };
      stream.onclose = () => { if (!disposed) setError("Slide stream disconnected"); };
    }).catch(reason => { if (!disposed) setError(String(reason)); });
    return () => {
      disposed = true;
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "session.unsubscribe", sessionId }));
      socket?.close();
    };
  }, [connection, sessionId, taskId]);
  if (error) return <p role="alert">{error}</p>;
  return page ? <StreamingSlide page={page} api={inlineAssets} onError={setError} /> : <CanvasPlaceholder type="slides" />;
}

import type { KitViewSession } from "@officedex/contracts/editor-bridge";

export const KIT_ORIGIN = "https://editor.officedex.local";
const SHELL_ORIGIN = "https://workspace.officedex.local";

export class KitFrames {
  private readonly frames = new Map<string, HTMLIFrameElement>();
  private readonly requested = new Set<string>();
  private readonly window: Window;

  constructor(private readonly container: HTMLElement, private readonly connect: (id: string) => void) {
    const owner = container.ownerDocument.defaultView;
    if (!owner) throw new Error("Editor canvas has no window");
    this.window = owner;
    owner.addEventListener("message", this.handleMessage);
  }

  private readonly handleMessage = (event: MessageEvent) => {
    const id = event.data?.id;
    if (typeof id !== "string") return;
    const frame = this.frames.get(id);
    if (event.origin === KIT_ORIGIN && event.data?.type === "kit:connect") {
      if (!frame?.contentWindow || event.source !== frame.contentWindow || this.requested.has(id)) return;
      this.requested.add(id);
      this.connect(id);
      return;
    }
    if (event.origin !== SHELL_ORIGIN || event.source !== this.window || event.data?.type !== "host:port") return;
    const requested = this.requested.delete(id);
    if (requested && frame?.contentWindow && event.ports.length === 1) {
      frame.contentWindow.postMessage({ type: "kit:port", sessionId: id }, KIT_ORIGIN, [event.ports[0]]);
    } else {
      for (const port of event.ports) port.close();
    }
  };

  add({ sessionId, suite }: Pick<KitViewSession, "sessionId" | "suite">, title: string, locale: string) {
    if (this.frames.has(sessionId)) throw new Error("Editor session is already mounted");
    const frame = this.container.ownerDocument.createElement("iframe");
    frame.title = title;
    frame.className = "shell-kit-frame";
    frame.hidden = true;
    frame.src = `${KIT_ORIGIN}/index.html?${new URLSearchParams({ session: sessionId, suite, locale })}`;
    this.frames.set(sessionId, frame);
    this.container.append(frame);
  }

  show(sessionId: string | null) {
    for (const [id, frame] of this.frames) frame.hidden = id !== sessionId;
  }

  rename(sessionId: string, title: string) {
    const frame = this.frames.get(sessionId);
    if (frame) frame.title = title;
  }

  remove(sessionId: string) {
    this.frames.get(sessionId)?.remove();
    this.frames.delete(sessionId);
    this.requested.delete(sessionId);
  }

  dispose() {
    this.window.removeEventListener("message", this.handleMessage);
    for (const id of this.frames.keys()) this.remove(id);
  }
}

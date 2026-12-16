import type { KitViewSession } from "@officedex/contracts/editor-bridge";

export const KIT_ORIGIN = "https://editor.officedex.local";
const SHELL_ORIGIN = "https://workspace.officedex.local";

export class KitFrames {
  private readonly frames = new Map<string, { frame: HTMLIFrameElement; independent: boolean }>();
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
    const frame = this.frames.get(id)?.frame;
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

  add({ sessionId, suite }: Pick<KitViewSession, "sessionId" | "suite">, title: string, locale: string, scratchContainer?: HTMLElement) {
    if (this.frames.has(sessionId)) throw new Error("Editor session is already mounted");
    const container = scratchContainer ?? this.container;
    const frame = container.ownerDocument.createElement("iframe");
    frame.title = title;
    frame.className = "shell-kit-frame";
    if (suite === "document") frame.classList.add("shell-kit-writer-frame");
    frame.hidden = !scratchContainer;
    if (scratchContainer) {
      frame.tabIndex = -1;
      scratchContainer.setAttribute("inert", "");
      scratchContainer.setAttribute("aria-busy", "true");
    }
    frame.src = `${KIT_ORIGIN}/index.html?${new URLSearchParams({ session: sessionId, suite, locale })}`;
    this.frames.set(sessionId, { frame, independent: Boolean(scratchContainer) });
    container.append(frame);
    return frame;
  }

  show(sessionId: string | null) {
    for (const [id, { frame, independent }] of this.frames) if (!independent) frame.hidden = id !== sessionId;
  }

  rename(sessionId: string, title: string) {
    const frame = this.frames.get(sessionId)?.frame;
    if (frame) frame.title = title;
  }

  setPending(sessionId: string, pending: boolean) {
    const frame = this.frames.get(sessionId)?.frame;
    if (!frame) return;
    frame.inert = pending;
    frame.toggleAttribute("inert", pending);
    if (pending) {
      frame.dataset.liveStageIncoming = "true";
      frame.setAttribute("aria-busy", "true");
    } else {
      delete frame.dataset.liveStageIncoming;
      frame.removeAttribute("aria-busy");
    }
  }

  remove(sessionId: string) {
    this.frames.get(sessionId)?.frame.remove();
    this.frames.delete(sessionId);
    this.requested.delete(sessionId);
  }

  dispose() {
    this.window.removeEventListener("message", this.handleMessage);
    for (const id of this.frames.keys()) this.remove(id);
  }
}

import { installEmbeddedFrameClock } from "/embedded-frame-clock.mjs";

if (window !== window.top) installEmbeddedFrameClock(window);

export interface RemoveBlockingFramesRequest {
  type: "removeBlockingFrames";
}

export interface RemoveBlockingFramesResponse {
  ok: boolean;
  removed: number;
}

function isBlockingOverlayFrame(frame: HTMLIFrameElement): boolean {
  try {
    if (frame.hasAttribute("data-zed-blocking")) {
      return true;
    }
    const style = window.getComputedStyle(frame);
    if (style.position !== "fixed" || style.pointerEvents === "none") {
      return false;
    }
    const rect = frame.getBoundingClientRect();
    const coversViewport =
      rect.width >= window.innerWidth * 0.9 &&
      rect.height >= window.innerHeight * 0.9;
    const zIndex = Number.parseInt(style.zIndex, 10);
    return coversViewport && Number.isFinite(zIndex) && zIndex >= 2147483640;
  } catch {
    return false;
  }
}

function removeBlockingFrames(): number {
  let removed = 0;
  try {
    const frames = document.querySelectorAll("iframe");
    for (const frame of frames) {
      if (isBlockingOverlayFrame(frame)) {
        frame.remove();
        removed += 1;
      }
    }
  } catch {
    // Ignore DOM cleanup errors on restricted/unready frames.
  }
  return removed;
}

chrome.runtime.onMessage.addListener(
  (
    message: unknown,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (response: RemoveBlockingFramesResponse) => void,
  ) => {
    if (
      typeof message === "object" &&
      message !== null &&
      (message as { type?: unknown }).type === "removeBlockingFrames"
    ) {
      const removed = removeBlockingFrames();
      sendResponse({ ok: true, removed });
      return false;
    }
    return false;
  },
);

import { BarcodeFormat, DecodeHintType } from "@zxing/library";
import { BrowserMultiFormatOneDReader, type IScannerControls } from "@zxing/browser";
import { normalizeIsbn } from "./isbn";

export interface InlineIsbnScannerHandle {
  stop: () => void;
}

function cameraErrorMessage(error: unknown): string {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    return "この環境ではカメラを利用できません";
  }
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
      return "カメラの使用が許可されていません";
    }
    if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") {
      return "カメラが見つかりませんでした";
    }
    if (error.name === "NotReadableError" || error.name === "TrackStartError") {
      return "カメラを起動できませんでした";
    }
  }
  return "カメラを起動できませんでした";
}

function stopMediaStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((track) => {
    try {
      track.stop();
    } catch {
      // ignore
    }
  });
}

function stopVideoStream(video: HTMLVideoElement | null): void {
  const source = video?.srcObject;
  if (source instanceof MediaStream) {
    stopMediaStream(source);
  }
  if (video) {
    video.pause();
    video.srcObject = null;
    video.removeAttribute("src");
  }
}

export async function startInlineIsbnScanner(options: {
  videoEl: HTMLVideoElement;
  onStatus: (msg: string) => void;
  onDetected: (isbn: string) => void;
}): Promise<InlineIsbnScannerHandle> {
  const { videoEl, onStatus, onDetected } = options;
  let disposed = false;
  let detected = false;
  let controls: IScannerControls | null = null;
  let activeStream: MediaStream | null = null;

  const stop = () => {
    disposed = true;
    const c = controls;
    controls = null;
    try {
      c?.stop();
    } catch {
      // ignore
    }
    stopMediaStream(activeStream);
    activeStream = null;
    stopVideoStream(videoEl);
  };

  try {
    onStatus("カメラを起動中…");
    const hints = new Map<DecodeHintType, unknown>();
    hints.set(DecodeHintType.POSSIBLE_FORMATS, [
      BarcodeFormat.EAN_13,
      BarcodeFormat.EAN_8,
      BarcodeFormat.CODE_128,
    ]);
    const reader = new BrowserMultiFormatOneDReader(hints);

    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });

    if (disposed) {
      stopMediaStream(stream);
      return { stop };
    }

    activeStream = stream;
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.setAttribute("playsinline", "true");
    videoEl.srcObject = stream;
    await videoEl.play().catch(() => undefined);

    if (disposed) {
      stop();
      return { stop };
    }

    onStatus("裏表紙のISBNバーコードを合わせてください");

    controls = await reader.decodeFromStream(stream, videoEl, (result) => {
      if (!result || detected || disposed) return;
      const isbn = normalizeIsbn(result.getText());
      // Ignore 192... Japanese book price barcodes; wait for 978/979 ISBN-13 or 10-digit ISBN
      if (isbn.length === 13 && (isbn.startsWith("978") || isbn.startsWith("979"))) {
        detected = true;
        stop();
        onDetected(isbn);
      } else if (isbn.length === 10) {
        detected = true;
        stop();
        onDetected(isbn);
      }
    });
  } catch (err) {
    console.warn("ISBN scanner error:", err);
    stop();
    onStatus(cameraErrorMessage(err));
  }

  return { stop };
}

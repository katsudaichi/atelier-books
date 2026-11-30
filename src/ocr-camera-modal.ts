import { App, Modal, Notice, setIcon } from "obsidian";

export interface OcrCameraModalOptions {
  bookTitle?: string;
  onImageCaptured: (file: File) => void;
  onCancel?: () => void;
}

export class OcrCameraModal extends Modal {
  private stream: MediaStream | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private fileInputEl: HTMLInputElement | null = null;
  private closed = false;
  private capturing = false;
  private didCapture = false;

  constructor(app: App, private options: OcrCameraModalOptions) {
    super(app);
  }

  onOpen(): void {
    this.closed = false;
    this.modalEl.addClass("ab-cam-modal");
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("ab-cam-content");

    // Standard 68px popup header (same as OCR selection & Canvas picker modals; native × sits on the right)
    const header = contentEl.createDiv({ cls: "ab-ocr-header" });
    header.createDiv({
      cls: "ab-cam-header-title",
      text: this.options.bookTitle || "ページをスキャン",
    });

    // Camera viewfinder stage filling the popup body
    const stage = contentEl.createDiv({ cls: "ab-cam-stage" });

    const video = stage.createEl("video", { cls: "ab-cam-video" });
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.setAttribute("playsinline", "true");
    this.videoEl = video;

    const statusEl = stage.createDiv({ cls: "ab-cam-status", text: "カメラを起動中…" });

    // Hidden file input for existing photo library picker
    const fileInput = stage.createEl("input", {
      type: "file",
      attr: { accept: "image/*" },
      cls: "ab-cam-file-input",
    });
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (!file) return;
      this.didCapture = true;
      this.stopStream();
      this.close();
      this.options.onImageCaptured(file);
    });
    this.fileInputEl = fileInput;

    // Bottom bar inside viewfinder: [Photo Library]   [Shutter]   [Spacer]
    const bottomBar = stage.createDiv({ cls: "ab-cam-bottombar" });

    const galleryBtn = bottomBar.createEl("button", {
      type: "button",
      cls: "ab-cam-gallery-btn",
      attr: { "aria-label": "写真ライブラリから選択" },
    });
    setIcon(galleryBtn, "image");
    galleryBtn.addEventListener("click", () => {
      this.fileInputEl?.click();
    });

    const shutterBtn = bottomBar.createEl("button", {
      type: "button",
      cls: "ab-cam-shutter-btn",
      attr: { "aria-label": "撮影してスキャン" },
    });
    shutterBtn.createDiv({ cls: "ab-cam-shutter-inner" });
    shutterBtn.addEventListener("click", () => void this.captureFrame());

    bottomBar.createDiv({ cls: "ab-cam-spacer" });

    void this.startCamera(statusEl);
  }

  private async startCamera(statusEl: HTMLElement): Promise<void> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      statusEl.setText("カメラを利用できません。左下のボタンから写真を選択してください。");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 2560 },
          height: { ideal: 1920 },
        },
        audio: false,
      });

      if (this.closed) {
        this.stopTracks(stream);
        return;
      }

      this.stream = stream;
      if (this.videoEl) {
        this.videoEl.srcObject = stream;
        await this.videoEl.play().catch(() => undefined);
      }
      statusEl.style.display = "none";
    } catch {
      statusEl.setText("カメラを起動できませんでした。左下のボタンから写真を選択してください。");
    }
  }

  private async captureFrame(): Promise<void> {
    if (this.capturing) return;
    const video = this.videoEl;
    if (!video || video.videoWidth <= 0 || video.videoHeight <= 0) {
      new Notice("カメラの準備ができるまで少しお待ちください");
      return;
    }

    this.capturing = true;
    try {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const rect = video.getBoundingClientRect();
      const videoAspect = vw / vh;
      const boxAspect = rect.width / Math.max(1, rect.height);

      // Crop strictly to the visible object-fit:cover region so outside pages are NEVER captured
      let sx = 0;
      let sy = 0;
      let sw = vw;
      let sh = vh;
      if (videoAspect > boxAspect) {
        sw = Math.max(1, Math.round(vh * boxAspect));
        sx = Math.max(0, Math.round((vw - sw) / 2));
      } else if (videoAspect < boxAspect) {
        sh = Math.max(1, Math.round(vw / boxAspect));
        sy = Math.max(0, Math.round((vh - sh) / 2));
      }

      const canvas = document.createElement("canvas");
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), "image/jpeg", 0.92)
      );
      if (!blob) {
        new Notice("画像のキャプチャに失敗しました");
        return;
      }

      const file = new File([blob], `ocr-capture-${Date.now()}.jpg`, { type: "image/jpeg" });
      this.didCapture = true;
      this.stopStream();
      this.close();
      this.options.onImageCaptured(file);
    } finally {
      this.capturing = false;
    }
  }

  private stopTracks(stream: MediaStream | null): void {
    stream?.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        // ignore
      }
    });
  }

  private stopStream(): void {
    this.stopTracks(this.stream);
    this.stream = null;
    if (this.videoEl) {
      this.videoEl.pause();
      this.videoEl.srcObject = null;
    }
  }

  onClose(): void {
    this.closed = true;
    this.stopStream();
    this.contentEl.empty();
    if (!this.didCapture) {
      this.options.onCancel?.();
    }
  }
}

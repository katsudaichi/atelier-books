import { App, Modal, Notice, setIcon } from "obsidian";

export interface OcrCameraModalOptions {
  bookTitle?: string;
  onImageCaptured: (file: File) => void;
}

export class OcrCameraModal extends Modal {
  private stream: MediaStream | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private fileInputEl: HTMLInputElement | null = null;
  private closed = false;
  private capturing = false;

  constructor(app: App, private options: OcrCameraModalOptions) {
    super(app);
  }

  onOpen(): void {
    this.closed = false;
    this.modalEl.addClass("ab-cam-modal");
    const alignCloseBtn = () => {
      const root = this.containerEl ?? this.modalEl;
      for (const el of Array.from(root.querySelectorAll<HTMLElement>(".modal-close-button"))) {
        const y = "calc(max(env(safe-area-inset-top, 0px), var(--safe-area-inset-top, 0px), 54px) + 10px)";
        el.style.setProperty("position", "fixed", "important");
        el.style.setProperty("top", y, "important");
        el.style.setProperty("inset-block-start", y, "important");
        el.style.setProperty("right", "16px", "important");
        el.style.setProperty("inset-inline-end", "16px", "important");
        el.style.setProperty("z-index", "30", "important");
        el.style.setProperty("color", "#fff", "important");
      }
    };
    alignCloseBtn();
    window.requestAnimationFrame(alignCloseBtn);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("ab-cam-content");

    // Live camera video element
    const video = contentEl.createEl("video", { cls: "ab-cam-video" });
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.setAttribute("playsinline", "true");
    this.videoEl = video;

    // Status message (shown while camera warms up or if camera unavailable)
    const statusEl = contentEl.createDiv({ cls: "ab-cam-status", text: "カメラを起動中…" });

    // Top bar: book title pill (uses Obsidian's native modal close button)
    const topBar = contentEl.createDiv({ cls: "ab-cam-topbar" });
    if (this.options.bookTitle) {
      topBar.createDiv({ cls: "ab-cam-book-pill", text: this.options.bookTitle });
    }

    // Hidden file input for existing photo library picker
    const fileInput = contentEl.createEl("input", {
      type: "file",
      attr: { accept: "image/*" },
      cls: "ab-cam-file-input",
    });
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (!file) return;
      this.stopStream();
      this.close();
      this.options.onImageCaptured(file);
    });
    this.fileInputEl = fileInput;

    // Bottom bar: [Photo Library]   [Shutter]   [Spacer]
    const bottomBar = contentEl.createDiv({ cls: "ab-cam-bottombar" });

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
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), "image/jpeg", 0.92)
      );
      if (!blob) {
        new Notice("画像のキャプチャに失敗しました");
        return;
      }

      const file = new File([blob], `ocr-capture-${Date.now()}.jpg`, { type: "image/jpeg" });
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
  }
}

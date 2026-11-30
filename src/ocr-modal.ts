import { App, Modal, Notice, setIcon } from "obsidian";
import {
  scanBookPageWithGemini,
  type OcrPageResult,
  type WritingMode,
} from "./ocr";

interface SelectionRange {
  start: number;
  end: number; // inclusive
}

function normalizeRanges(ranges: SelectionRange[]): SelectionRange[] {
  if (ranges.length === 0) return [];
  const sorted = ranges
    .map((r) => ({ start: Math.min(r.start, r.end), end: Math.max(r.start, r.end) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: SelectionRange[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

export class OcrScanModal extends Modal {
  private result: OcrPageResult | null = null;
  private writingMode: WritingMode = "vertical";
  private pageNumber = "";
  private ranges: SelectionRange[] = [];
  private pendingNativeRange: SelectionRange | null = null;
  private justCommittedAt = 0;
  private showingPhoto = false;
  private photoUrl: string | null = null;

  private glyphEls = new Map<number, HTMLElement>();
  private sheetWrapEl: HTMLElement | null = null;
  private sheetEl: HTMLElement | null = null;
  private photoWrapEl: HTMLElement | null = null;
  private photoToggleBtnEl: HTMLButtonElement | null = null;
  private insertBtnEl: HTMLButtonElement | null = null;
  private clearBtnEl: HTMLButtonElement | null = null;

  private onSelectionChangeBound = () => this.handleSelectionChange();
  private onResizeBound = () => this.fitVerticalFontSize();

  // Inline mobile camera stage state (seamlessly transitions inside the SAME modal without close/reopen!)
  private activeFile: File | null = null;
  private camStream: MediaStream | null = null;
  private camVideoEl: HTMLVideoElement | null = null;
  private camCapturing = false;
  private closed = false;
  private abortCtrl: AbortController | null = null;
  private hasRenderedStream = false;

  constructor(
    app: App,
    private options: {
      file?: File;
      bookTitle?: string;
      geminiApiKey: string;
      ellipsis: string;
      onUsed?: () => void;
      onInsert: (payload: { text: string; pageNumber: string }) => void;
    }
  ) {
    super(app);
  }

  onOpen(): void {
    this.closed = false;
    this.modalEl.addClass("ab-ocr-modal");
    this.contentEl.empty();
    this.contentEl.addClass("ab-ocr-content");

    document.addEventListener("selectionchange", this.onSelectionChangeBound);
    window.addEventListener("resize", this.onResizeBound);

    if (this.options.file) {
      this.startScanWithFile(this.options.file);
    } else {
      this.renderCameraStage();
    }
  }

  onClose(): void {
    this.closed = true;
    this.abortCtrl?.abort();
    this.abortCtrl = null;
    this.stopCameraStream();
    document.removeEventListener("selectionchange", this.onSelectionChangeBound);
    window.removeEventListener("resize", this.onResizeBound);
    if (this.photoUrl) {
      URL.revokeObjectURL(this.photoUrl);
      this.photoUrl = null;
    }
    this.contentEl.empty();
    this.glyphEls.clear();
    this.sheetWrapEl = null;
    this.sheetEl = null;
    this.photoWrapEl = null;
  }

  private startScanWithFile(file: File): void {
    this.stopCameraStream();
    this.activeFile = file;
    if (this.photoUrl) {
      URL.revokeObjectURL(this.photoUrl);
    }
    this.photoUrl = URL.createObjectURL(file);
    this.renderLoading();
    void this.runScan(file);
  }

  private renderCameraStage(): void {
    const el = this.contentEl;
    el.empty();

    const header = el.createDiv({ cls: "ab-ocr-header" });
    header.createDiv({
      cls: "ab-cam-header-title",
      text: this.options.bookTitle || "ページをスキャン",
    });

    const stage = el.createDiv({ cls: "ab-cam-stage" });

    const video = stage.createEl("video", { cls: "ab-cam-video" });
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.setAttribute("playsinline", "true");
    this.camVideoEl = video;

    const statusEl = stage.createDiv({ cls: "ab-cam-status", text: "カメラを起動中…" });

    const fileInput = stage.createEl("input", {
      type: "file",
      attr: { accept: "image/*" },
      cls: "ab-cam-file-input",
    });
    fileInput.addEventListener("change", () => {
      const f = fileInput.files?.[0];
      fileInput.value = "";
      if (!f) return;
      this.startScanWithFile(f);
    });

    const bottomBar = stage.createDiv({ cls: "ab-cam-bottombar" });

    const galleryBtn = bottomBar.createEl("button", {
      type: "button",
      cls: "ab-cam-gallery-btn",
      attr: { "aria-label": "写真ライブラリから選択" },
    });
    setIcon(galleryBtn, "image");
    galleryBtn.addEventListener("click", () => fileInput.click());

    const shutterBtn = bottomBar.createEl("button", {
      type: "button",
      cls: "ab-cam-shutter-btn",
      attr: { "aria-label": "撮影してスキャン" },
    });
    shutterBtn.createDiv({ cls: "ab-cam-shutter-inner" });
    shutterBtn.addEventListener("click", () => void this.captureCameraFrame());

    bottomBar.createDiv({ cls: "ab-cam-spacer" });

    void this.startCameraStream(statusEl);
  }

  private async startCameraStream(statusEl: HTMLElement): Promise<void> {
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
      if (this.closed || this.activeFile) {
        this.stopTracks(stream);
        return;
      }
      this.camStream = stream;
      if (this.camVideoEl) {
        this.camVideoEl.srcObject = stream;
        await this.camVideoEl.play().catch(() => undefined);
      }
      statusEl.setCssStyles({ display: "none" });
    } catch {
      statusEl.setText("カメラを起動できませんでした。左下のボタンから写真を選択してください。");
    }
  }

  private async captureCameraFrame(): Promise<void> {
    if (this.camCapturing) return;
    const video = this.camVideoEl;
    if (!video || video.videoWidth <= 0 || video.videoHeight <= 0) {
      new Notice("カメラの準備ができるまで少しお待ちください");
      return;
    }
    this.camCapturing = true;
    try {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const rect = video.getBoundingClientRect();
      const videoAspect = vw / vh;
      const boxAspect = rect.width / Math.max(1, rect.height);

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
      this.startScanWithFile(file);
    } finally {
      this.camCapturing = false;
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

  private stopCameraStream(): void {
    this.stopTracks(this.camStream);
    this.camStream = null;
    if (this.camVideoEl) {
      this.camVideoEl.pause();
      this.camVideoEl.srcObject = null;
      this.camVideoEl = null;
    }
  }

  private renderLoading(): void {
    const el = this.contentEl;
    el.empty();
    const header = el.createDiv({ cls: "ab-ocr-header" });
    header.createDiv({
      cls: "ab-cam-header-title",
      text: this.options.bookTitle || "ページを読み取り中…",
    });

    const stage = el.createDiv({ cls: "ab-ocr-loading-stage" });
    if (this.photoUrl) {
      stage.createEl("img", {
        cls: "ab-ocr-loading-photo",
        attr: { src: this.photoUrl, alt: "スキャン中の写真" },
      });
    }
    const overlay = stage.createDiv({ cls: "ab-ocr-loading-overlay" });
    const pill = overlay.createDiv({ cls: "ab-ocr-loading-pill" });
    const icon = pill.createSpan({ cls: "ab-ocr-spinner" });
    setIcon(icon, "loader-2");
    pill.createSpan({ text: "ページを読み取り中…", cls: "ab-ocr-loading-text" });
  }

  private async runScan(file: File): Promise<void> {
    this.abortCtrl?.abort();
    this.abortCtrl = new AbortController();
    this.hasRenderedStream = false;

    try {
      const scanned = await scanBookPageWithGemini(file, this.options.geminiApiKey, {
        signal: this.abortCtrl.signal,
        onProgress: (partial) => {
          if (this.closed) return;
          // Don't disrupt if the user has already started dragging a text selection
          const hasSelection =
            this.ranges.length > 0 ||
            this.pendingNativeRange !== null ||
            Boolean(window.getSelection()?.toString().trim());
          if (hasSelection && this.hasRenderedStream) return;

          this.result = partial;
          this.writingMode = partial.writingMode;
          if (!this.pageNumber && partial.detectedPageNumber) {
            this.pageNumber = partial.detectedPageNumber;
          }
          this.hasRenderedStream = true;
          this.showingPhoto = false;
          this.renderPageSelector();
        },
      });
      if (this.closed) return;
      this.options.onUsed?.();
      if (scanned.glyphs.length === 0) {
        new Notice("文字を検出できませんでした");
        this.close();
        return;
      }
      this.result = scanned;
      this.writingMode = scanned.writingMode;
      if (!this.pageNumber && scanned.detectedPageNumber) {
        this.pageNumber = scanned.detectedPageNumber;
      }
      // Only reset selection if user hadn't already started selecting during streaming
      if (!this.hasRenderedStream || (this.ranges.length === 0 && !this.pendingNativeRange)) {
        this.ranges = [];
        this.pendingNativeRange = null;
        this.showingPhoto = false;
        this.renderPageSelector();
      }
    } catch (err) {
      if (this.closed || this.abortCtrl?.signal.aborted) return;
      console.error(err);
      new Notice(err instanceof Error ? err.message : "スキャンに失敗しました");
      this.close();
    }
  }

  private getNativeSelectionRange(): SelectionRange | null {
    if (!this.sheetEl || this.showingPhoto) return null;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;

    const range = sel.getRangeAt(0);
    if (!this.sheetEl.contains(range.commonAncestorContainer)) {
      if (!range.intersectsNode(this.sheetEl)) return null;
    }

    let minIdx = Infinity;
    let maxIdx = -1;

    for (const [idx, el] of this.glyphEls) {
      if (!range.intersectsNode(el)) continue;
      if (el.contains(range.endContainer) && range.endOffset === 0) continue;
      if (
        el.contains(range.startContainer) &&
        range.startContainer.nodeType === Node.TEXT_NODE &&
        range.startOffset >= (range.startContainer.textContent?.length ?? 0)
      ) {
        continue;
      }
      if (idx < minIdx) minIdx = idx;
      if (idx > maxIdx) maxIdx = idx;
    }

    if (maxIdx < 0 || minIdx > maxIdx) return null;
    return { start: minIdx, end: maxIdx };
  }

  private handleSelectionChange(): void {
    if (!this.sheetEl || this.showingPhoto) return;
    const current = this.getNativeSelectionRange();

    if (current) {
      this.pendingNativeRange = current;
      this.syncHighlightsAndPreview();
      return;
    }

    // Native selection collapsed (e.g. user tapped elsewhere) -> commit pending selection as a marker!
    if (this.pendingNativeRange) {
      this.ranges = normalizeRanges([...this.ranges, this.pendingNativeRange]);
      this.pendingNativeRange = null;
      this.justCommittedAt = Date.now();
      this.syncHighlightsAndPreview();
    }
  }

  private getEffectiveRanges(): SelectionRange[] {
    const list = this.pendingNativeRange
      ? [...this.ranges, this.pendingNativeRange]
      : this.ranges;
    return normalizeRanges(list);
  }

  private buildJoinedText(): string {
    if (!this.result) return "";
    const merged = this.getEffectiveRanges();
    if (merged.length === 0) return "";

    const parts = merged
      .map((r) => {
        let chunk = "";
        let prevLineIndex = -1;
        for (let i = r.start; i <= r.end; i++) {
          const g = this.result!.glyphs[i];
          if (!g) continue;
          if (prevLineIndex !== -1 && g.lineIndex !== prevLineIndex) {
            const nextLine = this.result!.lines[g.lineIndex];
            if (nextLine && nextLine.indentChars > 0) {
              chunk += "\n";
            }
          }
          chunk += g.text;
          prevLineIndex = g.lineIndex;
        }
        return chunk.trim();
      })
      .filter(Boolean);

    const sep = this.options.ellipsis || " |...| ";
    return parts.join(sep);
  }

  private syncHighlightsAndPreview(): void {
    // Only highlight committed ranges in DOM; active native selection uses the OS selection highlight + handles
    const committedSet = new Set<number>();
    for (const r of this.ranges) {
      for (let i = r.start; i <= r.end; i++) committedSet.add(i);
    }

    for (const [idx, el] of this.glyphEls) {
      el.toggleClass("is-selected", committedSet.has(idx));
    }

    const joined = this.buildJoinedText();
    if (this.insertBtnEl) {
      this.insertBtnEl.disabled = !joined;
    }
    if (this.clearBtnEl) {
      const hasAny = this.ranges.length > 0 || this.pendingNativeRange !== null;
      this.clearBtnEl.setCssStyles({ display: hasAny ? "inline-flex" : "none" });
    }
  }

  private fitVerticalFontSize(): void {
    if (this.writingMode !== "vertical" || !this.sheetWrapEl || !this.sheetEl || !this.result) {
      return;
    }
    if (this.showingPhoto) return;

    const style = window.getComputedStyle(this.sheetWrapEl);
    const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const availH = this.sheetWrapEl.clientHeight - padY - 4;
    if (availH <= 120) return;

    // Measure actual tallest rendered line at a neutral reference size, then scale proportionally to fill availH
    const refSize = 15;
    this.sheetEl.setCssStyles({ fontSize: `${refSize}px` });

    const lineEls = Array.from(this.sheetEl.querySelectorAll(".ab-ocr-line"));
    let maxLineH = 0;
    for (const lineEl of lineEls) {
      const h = lineEl.getBoundingClientRect().height;
      if (h > maxLineH) maxLineH = h;
    }

    if (maxLineH <= 0) return;

    // Fill ~97% of the full popup height with crisp, uniform font size
    let size = Math.min(20, Math.max(10.5, Math.floor((refSize * (availH * 0.97 / maxLineH)) * 2) / 2));
    this.sheetEl.setCssStyles({ fontSize: `${size}px` });

    // Verify no line overflows availH; step down gently if needed
    let guard = 0;
    while (guard < 12 && size > 10) {
      let tallest = 0;
      for (const lineEl of lineEls) {
        const h = lineEl.getBoundingClientRect().height;
        if (h > tallest) tallest = h;
      }
      if (tallest <= availH) break;
      size -= 0.5;
      this.sheetEl.setCssStyles({ fontSize: `${size}px` });
      guard += 1;
    }
  }

  private togglePhotoView(): void {
    if (!this.sheetWrapEl || !this.photoWrapEl || !this.photoToggleBtnEl) return;

    // Commit any active native selection before switching to photo
    if (!this.showingPhoto && this.pendingNativeRange) {
      this.ranges = normalizeRanges([...this.ranges, this.pendingNativeRange]);
      this.pendingNativeRange = null;
      window.getSelection()?.removeAllRanges();
      this.syncHighlightsAndPreview();
    }

    this.showingPhoto = !this.showingPhoto;
    this.sheetWrapEl.setCssStyles({ display: this.showingPhoto ? "none" : "" });
    this.photoWrapEl.setCssStyles({ display: this.showingPhoto ? "flex" : "none" });

    this.photoToggleBtnEl.empty();
    setIcon(this.photoToggleBtnEl, this.showingPhoto ? "file-text" : "image");
    this.photoToggleBtnEl.toggleClass("is-active", this.showingPhoto);
    this.photoToggleBtnEl.setAttribute(
      "aria-label",
      this.showingPhoto ? "テキスト表示に戻す" : "元の写真を表示"
    );

    if (!this.showingPhoto) {
      window.requestAnimationFrame(() => this.fitVerticalFontSize());
    }
  }

  private renderPageSelector(): void {
    if (!this.result) return;
    const el = this.contentEl;
    el.empty();
    this.glyphEls.clear();

    // 1. Header: Insert CTA on TOP-LEFT, icon-only photo/text toggle, page number input
    const header = el.createDiv({ cls: "ab-ocr-header" });
    const left = header.createDiv({ cls: "ab-ocr-header-left" });

    const insertBtn = left.createEl("button", {
      type: "button",
      cls: "mod-cta ab-ocr-insert-top-btn",
      attr: { "aria-label": "選択したテキストを挿入" },
    });
    setIcon(insertBtn.createSpan({ cls: "ab-ocr-btn-icon" }), "check");
    insertBtn.createSpan({ text: "挿入" });
    insertBtn.disabled = true;
    insertBtn.addEventListener("pointerdown", (e) => {
      // Prevent iOS from collapsing native selection before click reads it
      e.preventDefault();
    });
    insertBtn.addEventListener("click", () => {
      const text = this.buildJoinedText();
      if (!text) return;
      this.options.onInsert({
        text,
        pageNumber: this.pageNumber,
      });
      this.close();
    });
    this.insertBtnEl = insertBtn;

    const photoToggleBtn = left.createEl("button", {
      type: "button",
      cls: "clickable-icon ab-ocr-photo-toggle",
      attr: { "aria-label": "元の写真を表示" },
    });
    setIcon(photoToggleBtn, "image");
    photoToggleBtn.addEventListener("click", () => this.togglePhotoView());
    this.photoToggleBtnEl = photoToggleBtn;

    const pageWrap = left.createDiv({ cls: "ab-ocr-page-field" });
    pageWrap.createSpan({ text: "p.", cls: "ab-ocr-page-label" });
    const pageInput = pageWrap.createEl("input", {
      type: "text",
      placeholder: "頁",
      value: this.pageNumber,
      cls: "ab-ocr-page-input",
    });
    pageInput.addEventListener("input", () => {
      this.pageNumber = pageInput.value.trim();
    });

    const right = header.createDiv({ cls: "ab-ocr-header-right" });
    const clearBtn = right.createEl("button", {
      type: "button",
      cls: "clickable-icon",
      attr: { "aria-label": "選択をクリア" },
    });
    setIcon(clearBtn, "rotate-ccw");
    clearBtn.setCssStyles({ display: "none" });
    clearBtn.addEventListener("click", () => {
      this.ranges = [];
      this.pendingNativeRange = null;
      window.getSelection()?.removeAllRanges();
      this.syncHighlightsAndPreview();
    });
    this.clearBtnEl = clearBtn;

    // 2. Full-page flat text surface with NATIVE text selection + smooth horizontal scroll
    const sheetWrap = el.createDiv({
      cls: `ab-ocr-sheet-wrap is-${this.writingMode}`,
    });
    this.sheetWrapEl = sheetWrap;

    const sheet = sheetWrap.createDiv({
      cls: `ab-ocr-sheet is-${this.writingMode}`,
    });
    this.sheetEl = sheet;

    for (const line of this.result.lines) {
      const lineEl = sheet.createDiv({ cls: "ab-ocr-line" });
      if (line.indentChars > 0) {
        if (this.writingMode === "vertical") {
          lineEl.setCssStyles({ paddingTop: `${line.indentChars}em` });
        } else {
          lineEl.setCssStyles({ paddingLeft: `${line.indentChars}em` });
        }
      }
      for (const g of line.glyphs) {
        const span = lineEl.createSpan({
          text: g.text,
          cls: "ab-ocr-glyph",
          attr: { "data-idx": String(g.index) },
        });
        this.glyphEls.set(g.index, span);
      }
    }

    // Tap an already-committed marker to remove it (without interfering with native selection commit)
    sheet.addEventListener("click", (e: MouseEvent) => {
      if (Date.now() - this.justCommittedAt < 350) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;

      const target = e.target as HTMLElement | null;
      const glyphEl = target?.closest(".ab-ocr-glyph.is-selected") as HTMLElement | null;
      if (!glyphEl) return;

      const idx = Number.parseInt(glyphEl.dataset.idx ?? "", 10);
      if (!Number.isFinite(idx)) return;

      const hitIdx = this.ranges.findIndex((r) => idx >= r.start && idx <= r.end);
      if (hitIdx >= 0) {
        this.ranges.splice(hitIdx, 1);
        this.syncHighlightsAndPreview();
      }
    });

    // 3. Original scanned photo view (hidden until toggled)
    const photoWrap = el.createDiv({ cls: "ab-ocr-photo-wrap" });
    photoWrap.setCssStyles({ display: "none" });
    if (this.photoUrl) {
      photoWrap.createEl("img", {
        cls: "ab-ocr-photo-img",
        attr: { src: this.photoUrl, alt: "スキャンした写真" },
      });
    }
    this.photoWrapEl = photoWrap;

    this.syncHighlightsAndPreview();

    if (this.writingMode === "vertical") {
      const fitAndScroll = () => {
        this.fitVerticalFontSize();
        window.requestAnimationFrame(() => {
          sheetWrap.scrollLeft = sheetWrap.scrollWidth;
        });
      };
      window.requestAnimationFrame(fitAndScroll);
      window.setTimeout(fitAndScroll, 80);
    }
  }
}

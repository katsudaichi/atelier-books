import { App, Modal, Notice, setIcon } from "obsidian";

interface Point {
  x: number;
  y: number;
}

type CornerKey = "tl" | "tr" | "br" | "bl";
type CornerState = Record<CornerKey, Point>;

const DEFAULT_BOOK_CORNERS: CornerState = {
  tl: { x: 0.16, y: 0.08 },
  tr: { x: 0.84, y: 0.08 },
  br: { x: 0.84, y: 0.92 },
  bl: { x: 0.16, y: 0.92 },
};

const MAX_SOURCE_EDGE = 1400;
const OUTPUT_HEIGHT = 600;
const LOUPE_SIZE = 92;
const LOUPE_ZOOM = 2.6;

function clamp(v: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, v));
}

function dist(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function solveLinearSystem(matrix: number[][], values: number[]): number[] {
  const n = values.length;
  const rows = matrix.map((r, i) => [...r, values[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(rows[r][col]) > Math.abs(rows[pivot][col])) pivot = r;
    }
    [rows[col], rows[pivot]] = [rows[pivot], rows[col]];
    const div = rows[col][col] || 1;
    for (let c = col; c <= n; c++) rows[col][c] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = rows[r][col];
      for (let c = col; c <= n; c++) rows[r][c] -= factor * rows[col][c];
    }
  }
  return rows.map((r) => r[n]);
}

function getHomography(from: Point[], to: Point[]) {
  const matrix: number[][] = [];
  const values: number[] = [];
  for (let i = 0; i < 4; i++) {
    const s = from[i];
    const t = to[i];
    matrix.push([s.x, s.y, 1, 0, 0, 0, -t.x * s.x, -t.x * s.y]);
    values.push(t.x);
    matrix.push([0, 0, 0, s.x, s.y, 1, -t.y * s.x, -t.y * s.y]);
    values.push(t.y);
  }
  const [a, b, c, d, e, f, g, h] = solveLinearSystem(matrix, values);
  return { a, b, c, d, e, f, g, h };
}

function sampleBilinear(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number
): [number, number, number, number] {
  const left = Math.floor(clamp(x, 0, width - 1));
  const top = Math.floor(clamp(y, 0, height - 1));
  const right = Math.min(width - 1, left + 1);
  const bottom = Math.min(height - 1, top + 1);
  const dx = x - left;
  const dy = y - top;
  const o0 = (top * width + left) * 4;
  const o1 = (top * width + right) * 4;
  const o2 = (bottom * width + left) * 4;
  const o3 = (bottom * width + right) * 4;

  const out: [number, number, number, number] = [0, 0, 0, 255];
  for (let ch = 0; ch < 4; ch++) {
    const topMix = data[o0 + ch] * (1 - dx) + data[o1 + ch] * dx;
    const botMix = data[o2 + ch] * (1 - dx) + data[o3 + ch] * dx;
    out[ch] = topMix * (1 - dy) + botMix * dy;
  }
  return out;
}

async function rectifyCoverQuad(img: HTMLImageElement, corners: CornerState): Promise<Blob> {
  const scale = Math.min(1, MAX_SOURCE_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
  const sw = Math.max(1, Math.round(img.naturalWidth * scale));
  const sh = Math.max(1, Math.round(img.naturalHeight * scale));

  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = sw;
  srcCanvas.height = sh;
  const srcCtx = srcCanvas.getContext("2d", { willReadFrequently: true });
  if (!srcCtx) throw new Error("Canvas unavailable");
  srcCtx.drawImage(img, 0, 0, sw, sh);

  const srcPts = [corners.tl, corners.tr, corners.br, corners.bl].map((p) => ({
    x: p.x * sw,
    y: p.y * sh,
  }));
  const avgW = Math.max(1, (dist(srcPts[0], srcPts[1]) + dist(srcPts[3], srcPts[2])) / 2);
  const avgH = Math.max(1, (dist(srcPts[0], srcPts[3]) + dist(srcPts[1], srcPts[2])) / 2);
  const outH = OUTPUT_HEIGHT;
  const outW = Math.max(120, Math.min(1200, Math.round((outH * avgW) / avgH)));

  const outCanvas = document.createElement("canvas");
  outCanvas.width = outW;
  outCanvas.height = outH;
  const outCtx = outCanvas.getContext("2d");
  if (!outCtx) throw new Error("Canvas unavailable");

  const srcData = srcCtx.getImageData(0, 0, sw, sh).data;
  const outImg = outCtx.createImageData(outW, outH);
  const h = getHomography(
    [
      { x: 0, y: 0 },
      { x: outW - 1, y: 0 },
      { x: outW - 1, y: outH - 1 },
      { x: 0, y: outH - 1 },
    ],
    srcPts
  );

  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const denom = h.g * x + h.h * y + 1;
      const sx = (h.a * x + h.b * y + h.c) / denom;
      const sy = (h.d * x + h.e * y + h.f) / denom;
      const px = sampleBilinear(srcData, sw, sh, sx, sy);
      const off = (y * outW + x) * 4;
      outImg.data[off] = px[0];
      outImg.data[off + 1] = px[1];
      outImg.data[off + 2] = px[2];
      outImg.data[off + 3] = 255;
    }
  }
  outCtx.putImageData(outImg, 0, 0);

  return await new Promise<Blob>((resolve, reject) => {
    outCanvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("画像の書き出しに失敗しました"))),
      "image/jpeg",
      0.86
    );
  });
}

/** Simple bounding-box 4-corner cover cropper with floating precision magnifier loupe */
export class CoverCropModal extends Modal {
  private photoUrl: string | null = null;
  private corners: CornerState = {
    tl: { ...DEFAULT_BOOK_CORNERS.tl },
    tr: { ...DEFAULT_BOOK_CORNERS.tr },
    br: { ...DEFAULT_BOOK_CORNERS.br },
    bl: { ...DEFAULT_BOOK_CORNERS.bl },
  };

  constructor(
    app: App,
    private options: {
      source: Blob;
      onConfirm: (blob: Blob) => Promise<void> | void;
    }
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("ab-crop-modal");
    this.contentEl.empty();
    this.contentEl.addClass("ab-crop-content");
    this.photoUrl = URL.createObjectURL(this.options.source);

    const header = this.contentEl.createDiv({ cls: "ab-ocr-header" });
    const left = header.createDiv({ cls: "ab-ocr-header-left" });

    const saveBtn = left.createEl("button", {
      type: "button",
      cls: "mod-cta ab-ocr-insert-top-btn",
    });
    setIcon(saveBtn.createSpan({ cls: "ab-ocr-btn-icon" }), "check");
    saveBtn.createSpan({ text: "登録" });

    const pickNewBtn = left.createEl("button", {
      type: "button",
      cls: "clickable-icon",
      attr: { "aria-label": "別の画像を選択" },
    });
    setIcon(pickNewBtn, "image-plus");

    const resetBtn = left.createEl("button", {
      type: "button",
      cls: "clickable-icon",
      attr: { "aria-label": "四隅をリセット" },
    });
    setIcon(resetBtn, "rotate-ccw");

    const replaceInput = document.createElement("input");
    replaceInput.type = "file";
    replaceInput.accept = "image/*";
    replaceInput.setCssStyles({ display: "none" });
    this.contentEl.appendChild(replaceInput);

    const stage = this.contentEl.createDiv({ cls: "ab-crop-stage" });

    // Floating circular magnifier loupe (positions itself away from finger!)
    const loupeWrap = stage.createDiv({ cls: "ab-crop-loupe" });
    loupeWrap.setCssStyles({ display: "none" });
    const loupeCanvas = loupeWrap.createEl("canvas", { cls: "ab-crop-loupe-canvas" });
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    loupeCanvas.width = LOUPE_SIZE * dpr;
    loupeCanvas.height = LOUPE_SIZE * dpr;
    loupeCanvas.setCssStyles({ width: `${LOUPE_SIZE}px` });
    loupeCanvas.setCssStyles({ height: `${LOUPE_SIZE}px` });
    const loupeCtx = loupeCanvas.getContext("2d");

    const frame = stage.createDiv({ cls: "ab-crop-frame" });
    const img = frame.createEl("img", {
      cls: "ab-crop-img",
      attr: { src: this.photoUrl, alt: "書影クロップ" },
    });

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("class", "ab-crop-svg");
    svg.setAttribute("viewBox", "0 0 100 100");
    svg.setAttribute("preserveAspectRatio", "none");

    // Darkened mask outside the bounding box so the selected book cover pops cleanly
    const dimPath = document.createElementNS(svgNS, "path");
    dimPath.setAttribute("class", "ab-crop-dim");
    dimPath.setAttribute("fill-rule", "evenodd");
    svg.appendChild(dimPath);

    const poly = document.createElementNS(svgNS, "polygon");
    poly.setAttribute("class", "ab-crop-quad");
    svg.appendChild(poly);
    frame.appendChild(svg);

    const handles = new Map<CornerKey, HTMLElement>();
    const keys: CornerKey[] = ["tl", "tr", "br", "bl"];

    const syncOverlay = () => {
      const coords = keys.map((k) => [
        (this.corners[k].x * 100).toFixed(2),
        (this.corners[k].y * 100).toFixed(2),
      ]);
      poly.setAttribute("points", coords.map((c) => `${c[0]},${c[1]}`).join(" "));
      dimPath.setAttribute(
        "d",
        `M0,0 H100 V100 H0 Z M${coords[0][0]},${coords[0][1]} L${coords[1][0]},${coords[1][1]} L${coords[2][0]},${coords[2][1]} L${coords[3][0]},${coords[3][1]} Z`
      );
      for (const k of keys) {
        const el = handles.get(k);
        if (!el) continue;
        el.setCssStyles({ left: `${this.corners[k].x * 100}%` });
        el.setCssStyles({ top: `${this.corners[k].y * 100}%` });
      }
    };

    const drawLoupe = (pt: Point) => {
      if (!loupeCtx || !img.naturalWidth || !img.naturalHeight) return;
      const rect = frame.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      // Place loupe on the opposite top side so it is NEVER hidden under the user's finger
      loupeWrap.setCssStyles({ display: "block" });
      loupeWrap.toggleClass("is-right", pt.x < 0.5);
      loupeWrap.toggleClass("is-left", pt.x >= 0.5);

      const cw = loupeCanvas.width;
      const ch = loupeCanvas.height;
      loupeCtx.clearRect(0, 0, cw, ch);
      loupeCtx.fillStyle = "#111";
      loupeCtx.fillRect(0, 0, cw, ch);

      const cx = pt.x * img.naturalWidth;
      const cy = pt.y * img.naturalHeight;
      const viewInSrcW = (LOUPE_SIZE / LOUPE_ZOOM) * (img.naturalWidth / rect.width);
      const viewInSrcH = (LOUPE_SIZE / LOUPE_ZOOM) * (img.naturalHeight / rect.height);

      loupeCtx.drawImage(
        img,
        cx - viewInSrcW / 2,
        cy - viewInSrcH / 2,
        viewInSrcW,
        viewInSrcH,
        0,
        0,
        cw,
        ch
      );

      // Subtle precision crosshair at exact corner point
      loupeCtx.strokeStyle = "rgba(255, 255, 255, 0.92)";
      loupeCtx.lineWidth = 1.2 * dpr;
      loupeCtx.beginPath();
      loupeCtx.moveTo(cw / 2 - 10 * dpr, ch / 2);
      loupeCtx.lineTo(cw / 2 + 10 * dpr, ch / 2);
      loupeCtx.moveTo(cw / 2, ch / 2 - 10 * dpr);
      loupeCtx.lineTo(cw / 2, ch / 2 + 10 * dpr);
      loupeCtx.stroke();
    };

    const hideLoupe = () => {
      loupeWrap.setCssStyles({ display: "none" });
    };

    for (const key of keys) {
      const handle = frame.createDiv({
        cls: "ab-crop-handle",
        attr: { "data-corner": key },
      });
      handles.set(key, handle);

      handle.addEventListener("pointerdown", (ev: PointerEvent) => {
        ev.preventDefault();
        ev.stopPropagation();
        handle.setPointerCapture(ev.pointerId);
        drawLoupe(this.corners[key]);

        const onMove = (moveEv: PointerEvent) => {
          const rect = frame.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return;
          this.corners[key] = {
            x: clamp((moveEv.clientX - rect.left) / rect.width, 0.0, 1.0),
            y: clamp((moveEv.clientY - rect.top) / rect.height, 0.0, 1.0),
          };
          syncOverlay();
          drawLoupe(this.corners[key]);
        };
        const onUp = () => {
          hideLoupe();
          handle.removeEventListener("pointermove", onMove);
          handle.removeEventListener("pointerup", onUp);
          handle.removeEventListener("pointercancel", onUp);
        };
        handle.addEventListener("pointermove", onMove);
        handle.addEventListener("pointerup", onUp);
        handle.addEventListener("pointercancel", onUp);
      });
    }

    pickNewBtn.addEventListener("click", () => {
      replaceInput.click();
    });

    replaceInput.addEventListener("change", () => {
      const f = replaceInput.files?.[0];
      replaceInput.value = "";
      if (!f) return;
      if (this.photoUrl) URL.revokeObjectURL(this.photoUrl);
      this.photoUrl = URL.createObjectURL(f);
      img.src = this.photoUrl;
      this.corners = {
        tl: { ...DEFAULT_BOOK_CORNERS.tl },
        tr: { ...DEFAULT_BOOK_CORNERS.tr },
        br: { ...DEFAULT_BOOK_CORNERS.br },
        bl: { ...DEFAULT_BOOK_CORNERS.bl },
      };
      syncOverlay();
    });

    resetBtn.addEventListener("click", () => {
      this.corners = {
        tl: { ...DEFAULT_BOOK_CORNERS.tl },
        tr: { ...DEFAULT_BOOK_CORNERS.tr },
        br: { ...DEFAULT_BOOK_CORNERS.br },
        bl: { ...DEFAULT_BOOK_CORNERS.bl },
      };
      syncOverlay();
    });

    saveBtn.addEventListener("click", async () => {
      saveBtn.disabled = true;
      try {
        const blob = await rectifyCoverQuad(img, this.corners);
        await this.options.onConfirm(blob);
        this.close();
      } catch (err) {
        console.error(err);
        new Notice("書影の切り抜きに失敗しました");
        saveBtn.disabled = false;
      }
    });

    syncOverlay();
  }

  onClose(): void {
    if (this.photoUrl) {
      URL.revokeObjectURL(this.photoUrl);
      this.photoUrl = null;
    }
    this.contentEl.empty();
  }
}

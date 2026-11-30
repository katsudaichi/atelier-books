export interface GraphBookNode {
  id: string;
  title: string;
  author: string;
  coverSrc: string | null;
  tags: string[];
  links: string[];
  excerpts: Array<{
    id: string;
    text: string;
    page: string;
    entryType: "excerpt" | "memo";
    dogEared: boolean;
    tags: string[];
    linkedBookIds: string[];
  }>;
}

export interface BookGraphSettings {
  search: string;
  showTags: boolean;
  showOrphans: boolean;
  textFadeThreshold: number; // 0.3 .. 1.2
  nodeSize: number; // 0.6 .. 1.6
  linkThickness: number; // 0.5 .. 2.5
  centerForce: number; // 0 .. 2
  repelForce: number; // 0.2 .. 2.5
  linkForce: number; // 0.2 .. 2.5
  linkDistance: number; // 120 .. 360
}

export const DEFAULT_GRAPH_SETTINGS: BookGraphSettings = {
  search: "",
  showTags: true,
  showOrphans: true,
  textFadeThreshold: 0.55,
  nodeSize: 1,
  linkThickness: 1,
  centerForce: 1,
  repelForce: 1,
  linkForce: 1,
  linkDistance: 220,
};

export interface BookGraphCallbacks {
  onOpenBook: (bookId: string) => void;
}

interface SimBook {
  data: GraphBookNode;
  x: number;
  y: number;
  vx: number;
  vy: number;
  img: HTMLImageElement | null;
  imgLoaded: boolean;
  highlightAlpha: number;
}

interface SimTag {
  id: string;
  name: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  highlightAlpha: number;
}

interface SimExcerpt {
  id: string;
  bookId: string;
  text: string;
  page: string;
  entryType: "excerpt" | "memo";
  dogEared: boolean;
  tags: string[];
  linkedBookIds: string[];
  x: number;
  y: number;
  vx: number;
  vy: number;
}

const BASE_BOOK_W = 60;
const BASE_BOOK_H = 88;
const MIN_SCALE = 0.12;
const MAX_SCALE = 4.5;

export class BookGraphCanvas {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private rafId = 0;
  private allNodes: GraphBookNode[] = [];
  private books: SimBook[] = [];
  private tags: SimTag[] = [];
  private excerpts: SimExcerpt[] = [];
  private settings: BookGraphSettings = { ...DEFAULT_GRAPH_SETTINGS };

  // Camera
  private camX = 0;
  private camY = 0;
  private scale = 0.74;

  // Interaction
  private activePointers = new Map<number, { x: number; y: number }>();
  private pinchStartDist = 0;
  private pinchStartScale = 1;
  private pinchWorldMidX = 0;
  private pinchWorldMidY = 0;
  private wasPinching = false;

  private draggingBook: SimBook | null = null;
  private draggingTag: SimTag | null = null;
  private draggingExcerpt: SimExcerpt | null = null;
  private panning = false;
  private panStartX = 0;
  private panStartY = 0;
  private camStartX = 0;
  private camStartY = 0;
  private pointerDownX = 0;
  private pointerDownY = 0;
  private hoveredBook: SimBook | null = null;
  private hoveredTag: SimTag | null = null;
  private hoveredExcerpt: SimExcerpt | null = null;

  private width = 800;
  private height = 600;
  private resizeObserver: ResizeObserver;
  private destroyed = false;

  constructor(
    private host: HTMLElement,
    nodes: GraphBookNode[],
    private callbacks: BookGraphCallbacks,
    initialSettings?: Partial<BookGraphSettings>
  ) {
    if (initialSettings) {
      this.settings = { ...DEFAULT_GRAPH_SETTINGS, ...initialSettings };
    }
    this.allNodes = nodes;

    this.canvas = document.createElement("canvas");
    this.canvas.className = "ab-graph-canvas";
    this.host.appendChild(this.canvas);
    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("2D context unavailable");
    this.ctx = ctx;

    this.rebuildFromFilter();
    this.scale = this.books.length > 40 ? 0.42 : this.books.length > 15 ? 0.58 : 0.74;
    this.bindEvents();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.host);
    this.resize();
    this.loop();
  }

  updateSettings(patch: Partial<BookGraphSettings>): void {
    const needsRebuild =
      patch.search !== undefined ||
      patch.showTags !== undefined ||
      patch.showOrphans !== undefined;
    this.settings = { ...this.settings, ...patch };
    if (needsRebuild) {
      this.rebuildFromFilter();
    }
  }

  getSettings(): BookGraphSettings {
    return { ...this.settings };
  }

  setShowTags(show: boolean): void {
    this.updateSettings({ showTags: show });
  }

  zoomBy(factor: number): void {
    this.scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, this.scale * factor));
  }

  resetView(): void {
    this.camX = 0;
    this.camY = 0;
    this.scale = this.books.length > 40 ? 0.42 : this.books.length > 15 ? 0.58 : 0.74;
  }

  updateNodes(nodes: GraphBookNode[]): void {
    this.allNodes = nodes;
    this.rebuildFromFilter();
  }

  destroy(): void {
    this.destroyed = true;
    window.cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.canvas.remove();
  }

  private rebuildFromFilter(): void {
    const prevBookPos = new Map(this.books.map((b) => [b.data.id, { x: b.x, y: b.y }]));
    const prevTagPos = new Map(this.tags.map((t) => [t.name, { x: t.x, y: t.y }]));
    const prevExPos = new Map(this.excerpts.map((e) => [e.id, { x: e.x, y: e.y }]));

    const q = this.settings.search.trim().toLowerCase();
    let filtered = this.allNodes.filter((n) => {
      if (!q) return true;
      return [n.title, n.author, ...n.tags, ...n.excerpts.map((e) => e.text)]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });

    if (!this.settings.showOrphans) {
      const incoming = new Set<string>();
      for (const n of filtered) {
        for (const l of n.links) incoming.add(l);
      }
      filtered = filtered.filter((n) => {
        const hasTag = this.settings.showTags && n.tags.length > 0;
        const hasLink = n.links.length > 0 || incoming.has(n.id);
        return hasTag || hasLink;
      });
    }

    this.initSimulation(filtered, prevBookPos, prevTagPos, prevExPos);
  }

  private initSimulation(
    nodes: GraphBookNode[],
    prevBookPos?: Map<string, { x: number; y: number }>,
    prevTagPos?: Map<string, { x: number; y: number }>,
    prevExPos?: Map<string, { x: number; y: number }>
  ): void {
    const count = Math.max(1, nodes.length);
    const GOLDEN_ANGLE = 2.399963229728653;

    this.books = nodes.map((data, i) => {
      const existing = prevBookPos?.get(data.id);
      const r = count <= 1 ? 0 : 125 * Math.sqrt(i + 0.5);
      const angle = i * GOLDEN_ANGLE;
      const sim: SimBook = {
        data,
        x: existing ? existing.x : Math.cos(angle) * r,
        y: existing ? existing.y : Math.sin(angle) * r,
        vx: 0,
        vy: 0,
        img: null,
        imgLoaded: false,
        highlightAlpha: 1,
      };
      if (data.coverSrc) {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => {
          sim.imgLoaded = true;
        };
        img.src = data.coverSrc;
        sim.img = img;
      }
      return sim;
    });

    const tagSet = new Set<string>();
    for (const b of nodes) {
      for (const t of b.tags) tagSet.add(t);
      for (const e of b.excerpts) {
        for (const t of e.tags) tagSet.add(t);
      }
    }
    const tagNames = [...tagSet];
    this.tags = tagNames.map((name, idx) => {
      const existing = prevTagPos?.get(name);
      const angle = (idx / Math.max(1, tagNames.length)) * Math.PI * 2 + 0.5;
      const r = 90;
      return {
        id: `tag:${name}`,
        name,
        x: existing ? existing.x : Math.cos(angle) * r,
        y: existing ? existing.y : Math.sin(angle) * r,
        vx: 0,
        vy: 0,
        highlightAlpha: 1,
      };
    });

    this.excerpts = [];
    for (const b of this.books) {
      const exs = b.data.excerpts;
      exs.forEach((e, idx) => {
        const prev = prevExPos?.get(e.id);
        const angle = (idx / Math.max(1, exs.length)) * Math.PI * 2 + idx * 0.4;
        const dist = 85 + (idx % 3) * 18;
        this.excerpts.push({
          ...e,
          bookId: b.data.id,
          x: prev ? prev.x : b.x + Math.cos(angle) * dist,
          y: prev ? prev.y : b.y + Math.sin(angle) * dist,
          vx: 0,
          vy: 0,
        });
      });
    }
  }

  private resize(): void {
    const rect = this.host.getBoundingClientRect();
    this.width = Math.max(200, rect.width);
    this.height = Math.max(200, rect.height);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.ceil(this.width * dpr);
    this.canvas.height = Math.ceil(this.height * dpr);
    this.canvas.setCssStyles({ width: `${this.width}px` });
    this.canvas.setCssStyles({ height: `${this.height}px` });
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  private screenToWorld(sx: number, sy: number): { x: number; y: number } {
    return {
      x: (sx - this.width / 2) / this.scale + this.camX,
      y: (sy - this.height / 2) / this.scale + this.camY,
    };
  }

  private getBookSize(): { w: number; h: number } {
    return {
      w: BASE_BOOK_W * this.settings.nodeSize,
      h: BASE_BOOK_H * this.settings.nodeSize,
    };
  }

  private hitTestBook(wx: number, wy: number): SimBook | null {
    const { w, h } = this.getBookSize();
    for (let i = this.books.length - 1; i >= 0; i--) {
      const b = this.books[i];
      if (
        wx >= b.x - w / 2 - 4 &&
        wx <= b.x + w / 2 + 4 &&
        wy >= b.y - h / 2 - 4 &&
        wy <= b.y + h / 2 + 4
      ) {
        return b;
      }
    }
    return null;
  }

  private hitTestTag(wx: number, wy: number): SimTag | null {
    if (!this.settings.showTags) return null;
    for (let i = this.tags.length - 1; i >= 0; i--) {
      const t = this.tags[i];
      const halfW = Math.max(24, (t.name.length + 1) * 6);
      if (Math.abs(wx - t.x) <= halfW && Math.abs(wy - t.y) <= 14) return t;
    }
    return null;
  }

  private hitTestExcerpt(wx: number, wy: number): SimExcerpt | null {
    const hitR = Math.max(10, 14 / this.scale);
    for (let i = this.excerpts.length - 1; i >= 0; i--) {
      const e = this.excerpts[i];
      const dx = wx - e.x;
      const dy = wy - e.y;
      if (dx * dx + dy * dy <= hitR * hitR) return e;
    }
    return null;
  }

  private getTwoPointerMetrics(): { dist: number; midX: number; midY: number } | null {
    if (this.activePointers.size < 2) return null;
    const pts = Array.from(this.activePointers.values());
    const a = pts[0];
    const b = pts[1];
    return {
      dist: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
      midX: (a.x + b.x) / 2,
      midY: (a.y + b.y) / 2,
    };
  }

  private bindEvents(): void {
    // Prevent iOS Safari/WKWebView page-level pinch gesture interference
    this.canvas.addEventListener("gesturestart", (e) => e.preventDefault(), { passive: false });
    this.canvas.addEventListener("gesturechange", (e) => e.preventDefault(), { passive: false });

    this.canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const before = this.screenToWorld(mx, my);

        const factor = Math.exp(-e.deltaY * 0.0016);
        this.scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, this.scale * factor));

        const after = this.screenToWorld(mx, my);
        this.camX += before.x - after.x;
        this.camY += before.y - after.y;
      },
      { passive: false }
    );

    this.canvas.addEventListener("pointerdown", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      this.activePointers.set(e.pointerId, { x: sx, y: sy });
      this.canvas.setPointerCapture(e.pointerId);

      // Transition into 2-finger pinch zoom & pan on mobile/touchpad
      if (this.activePointers.size === 2) {
        this.draggingBook = null;
        this.draggingTag = null;
        this.draggingExcerpt = null;
        this.panning = false;
        this.wasPinching = true;
        const m = this.getTwoPointerMetrics();
        if (m) {
          this.pinchStartDist = m.dist;
          this.pinchStartScale = this.scale;
          const worldMid = this.screenToWorld(m.midX, m.midY);
          this.pinchWorldMidX = worldMid.x;
          this.pinchWorldMidY = worldMid.y;
        }
        return;
      }

      if (this.activePointers.size > 2) return;

      this.wasPinching = false;
      const w = this.screenToWorld(sx, sy);
      this.pointerDownX = sx;
      this.pointerDownY = sy;

      const hitEx = this.hitTestExcerpt(w.x, w.y);
      if (hitEx) {
        this.draggingExcerpt = hitEx;
        this.hoveredExcerpt = hitEx;
        this.canvas.setCssStyles({ cursor: "grabbing" });
        return;
      }

      const hitTag = this.hitTestTag(w.x, w.y);
      if (hitTag) {
        this.draggingTag = hitTag;
        this.hoveredTag = hitTag;
        this.canvas.setCssStyles({ cursor: "grabbing" });
        return;
      }

      const hitBook = this.hitTestBook(w.x, w.y);
      if (hitBook) {
        this.draggingBook = hitBook;
        this.hoveredBook = hitBook;
        this.canvas.setCssStyles({ cursor: "grabbing" });
        return;
      }

      this.panning = true;
      this.panStartX = sx;
      this.panStartY = sy;
      this.camStartX = this.camX;
      this.camStartY = this.camY;
      this.canvas.setCssStyles({ cursor: "grabbing" });
    });

    this.canvas.addEventListener("pointermove", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (this.activePointers.has(e.pointerId)) {
        this.activePointers.set(e.pointerId, { x: sx, y: sy });
      }

      // Active 2-finger pinch zoom anchored to midpoint
      if (this.activePointers.size >= 2) {
        const m = this.getTwoPointerMetrics();
        if (m && this.pinchStartDist > 0) {
          this.scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, this.pinchStartScale * (m.dist / this.pinchStartDist)));
          this.camX = this.pinchWorldMidX - (m.midX - this.width / 2) / this.scale;
          this.camY = this.pinchWorldMidY - (m.midY - this.height / 2) / this.scale;
        }
        return;
      }

      const w = this.screenToWorld(sx, sy);

      if (this.draggingExcerpt) {
        this.draggingExcerpt.x = w.x;
        this.draggingExcerpt.y = w.y;
        this.draggingExcerpt.vx = 0;
        this.draggingExcerpt.vy = 0;
        return;
      }

      if (this.draggingTag) {
        this.draggingTag.x = w.x;
        this.draggingTag.y = w.y;
        this.draggingTag.vx = 0;
        this.draggingTag.vy = 0;
        return;
      }

      if (this.draggingBook) {
        this.draggingBook.x = w.x;
        this.draggingBook.y = w.y;
        this.draggingBook.vx = 0;
        this.draggingBook.vy = 0;
        return;
      }

      if (this.panning) {
        this.camX = this.camStartX - (sx - this.panStartX) / this.scale;
        this.camY = this.camStartY - (sy - this.panStartY) / this.scale;
        return;
      }

      this.hoveredExcerpt = this.hitTestExcerpt(w.x, w.y);
      this.hoveredTag = this.hoveredExcerpt ? null : this.hitTestTag(w.x, w.y);
      this.hoveredBook = this.hoveredExcerpt || this.hoveredTag ? null : this.hitTestBook(w.x, w.y);
      this.canvas.setCssStyles({ cursor: this.hoveredBook || this.hoveredTag || this.hoveredExcerpt ? "pointer" : "grab" });
    });

    this.canvas.addEventListener("pointerleave", () => {
      if (this.activePointers.size === 0 && !this.draggingBook && !this.draggingTag && !this.draggingExcerpt) {
        this.hoveredBook = null;
        this.hoveredTag = null;
        this.hoveredExcerpt = null;
      }
    });

    const handlePointerEnd = (e: PointerEvent) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const moved = Math.hypot(sx - this.pointerDownX, sy - this.pointerDownY);

      this.activePointers.delete(e.pointerId);

      // If lifting 1 finger from a 2-finger pinch, reset pan baseline for remaining finger
      if (this.activePointers.size === 1 && this.wasPinching) {
        const remaining = Array.from(this.activePointers.values())[0];
        this.panning = true;
        this.panStartX = remaining.x;
        this.panStartY = remaining.y;
        this.camStartX = this.camX;
        this.camStartY = this.camY;
        return;
      }

      if (!this.wasPinching) {
        if (this.draggingBook && moved < 6) {
          this.callbacks.onOpenBook(this.draggingBook.data.id);
        } else if (this.draggingExcerpt && moved < 6) {
          this.callbacks.onOpenBook(this.draggingExcerpt.bookId);
        }
      }

      if (this.activePointers.size === 0) {
        this.wasPinching = false;
      }
      this.draggingBook = null;
      this.draggingTag = null;
      this.draggingExcerpt = null;
      this.panning = false;
      this.canvas.setCssStyles({ cursor: "grab" });
    };

    this.canvas.addEventListener("pointerup", handlePointerEnd);
    this.canvas.addEventListener("pointercancel", handlePointerEnd);
  }

  private stepPhysics(): void {
    const books = this.books;
    const tags = this.settings.showTags ? this.tags : [];
    const excerpts = this.excerpts;
    const bookMap = new Map(books.map((b) => [b.data.id, b]));
    const tagMap = new Map(tags.map((t) => [t.name, t]));

    const repel = this.settings.repelForce;
    const linkK = this.settings.linkForce;
    const linkDist = this.settings.linkDistance;
    const centerK = this.settings.centerForce;

    // 1. Book-Book repulsion
    for (let i = 0; i < books.length; i++) {
      const a = books[i];
      for (let j = i + 1; j < books.length; j++) {
        const b = books[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const minDist = 260 * Math.sqrt(repel);
        if (dist < minDist) {
          const force = ((minDist - dist) / minDist) * 0.55 * repel;
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          if (a !== this.draggingBook) { a.vx -= fx; a.vy -= fy; }
          if (b !== this.draggingBook) { b.vx += fx; b.vy += fy; }
        }
      }
    }

    // 2. Tag repulsion
    for (let i = 0; i < tags.length; i++) {
      const a = tags[i];
      for (let j = i + 1; j < tags.length; j++) {
        const b = tags[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        if (dist < 110) {
          const force = ((110 - dist) / 110) * 0.4 * repel;
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          if (a !== this.draggingTag) { a.vx -= fx; a.vy -= fy; }
          if (b !== this.draggingTag) { b.vx += fx; b.vy += fy; }
        }
      }
      for (const b of books) {
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        if (dist < 120) {
          const force = ((120 - dist) / 120) * 0.45 * repel;
          if (a !== this.draggingTag) { a.vx += (dx / dist) * force; a.vy += (dy / dist) * force; }
        }
      }
    }

    // 3. Direct Book <-> Book springs
    for (const a of books) {
      for (const targetId of a.data.links) {
        const b = bookMap.get(targetId);
        if (!b || a === b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const force = (dist - linkDist) * 0.008 * linkK;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        if (a !== this.draggingBook) { a.vx += fx; a.vy += fy; }
        if (b !== this.draggingBook) { b.vx -= fx; b.vy -= fy; }
      }
    }

    // 4. Book -> TagNode springs
    if (this.settings.showTags) {
      for (const b of books) {
        for (const tagName of b.data.tags) {
          const t = tagMap.get(tagName);
          if (!t) continue;
          const dx = t.x - b.x;
          const dy = t.y - b.y;
          const dist = Math.max(1, Math.hypot(dx, dy));
          const force = (dist - linkDist * 0.68) * 0.014 * linkK;
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          if (b !== this.draggingBook) { b.vx += fx * 0.45; b.vy += fy * 0.45; }
          if (t !== this.draggingTag) { t.vx -= fx; t.vy -= fy; }
        }
      }
    }

    // 5. Excerpt -> ParentBook & TagNode springs (fully driven by linkDistance & linkForce!)
    const exParentDist = Math.max(46 * this.settings.nodeSize, linkDist * 0.42 * this.settings.nodeSize);
    const exTagDist = Math.max(60, linkDist * 0.56);
    for (const ex of excerpts) {
      const parent = bookMap.get(ex.bookId);
      if (parent) {
        const dx = ex.x - parent.x;
        const dy = ex.y - parent.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const force = (dist - exParentDist) * 0.025 * linkK;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        if (ex !== this.draggingExcerpt) { ex.vx -= fx; ex.vy -= fy; }
        if (parent !== this.draggingBook) { parent.vx += fx * 0.14; parent.vy += fy * 0.14; }
      }
      if (this.settings.showTags) {
        for (const tagName of ex.tags) {
          const t = tagMap.get(tagName);
          if (!t) continue;
          const dx = t.x - ex.x;
          const dy = t.y - ex.y;
          const dist = Math.max(1, Math.hypot(dx, dy));
          const force = (dist - exTagDist) * 0.008 * linkK;
          if (ex !== this.draggingExcerpt) { ex.vx += (dx / dist) * force; ex.vy += (dy / dist) * force; }
          if (t !== this.draggingTag) { t.vx -= (dx / dist) * force * 0.5; t.vy -= (dy / dist) * force * 0.5; }
        }
      }
    }

    // 6. Excerpt repulsion (spatial-grid accelerated so 600+ excerpts stay 60fps on mobile!)
    const repelSqrt = Math.sqrt(Math.max(0.05, repel));
    const maxExDist = 66 * repelSqrt;
    const cellSize = Math.max(40, maxExDist);
    const invCell = 1 / cellSize;
    const grid = new Map<string, SimExcerpt[]>();
    for (const ex of excerpts) {
      const cx = Math.floor(ex.x * invCell);
      const cy = Math.floor(ex.y * invCell);
      const key = `${cx},${cy}`;
      let bucket = grid.get(key);
      if (!bucket) {
        bucket = [];
        grid.set(key, bucket);
      }
      bucket.push(ex);
    }

    for (let i = 0; i < excerpts.length; i++) {
      const a = excerpts[i];
      const cx = Math.floor(a.x * invCell);
      const cy = Math.floor(a.y * invCell);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          const bucket = grid.get(`${cx + ox},${cy + oy}`);
          if (!bucket) continue;
          for (const b of bucket) {
            if (b === a || b.id <= a.id) continue;
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const minDist = (a.bookId === b.bookId ? 66 : 48) * repelSqrt;
            const distSq = dx * dx + dy * dy;
            if (distSq < minDist * minDist) {
              const dist = Math.max(1, Math.sqrt(distSq));
              const force = ((minDist - dist) / minDist) * 0.65 * repel;
              const fx = (dx / dist) * force;
              const fy = (dy / dist) * force;
              if (a !== this.draggingExcerpt) { a.vx -= fx; a.vy -= fy; }
              if (b !== this.draggingExcerpt) { b.vx += fx; b.vy += fy; }
            }
          }
        }
      }
    }

    // Book -> nearby excerpts repulsion using the same spatial grid
    const maxBookExDist = 88 * this.settings.nodeSize * repelSqrt;
    const bookSpan = Math.max(1, Math.ceil(maxBookExDist * invCell));
    for (const b of books) {
      const bcx = Math.floor(b.x * invCell);
      const bcy = Math.floor(b.y * invCell);
      for (let ox = -bookSpan; ox <= bookSpan; ox++) {
        for (let oy = -bookSpan; oy <= bookSpan; oy++) {
          const bucket = grid.get(`${bcx + ox},${bcy + oy}`);
          if (!bucket) continue;
          for (const a of bucket) {
            if (a === this.draggingExcerpt) continue;
            const dx = a.x - b.x;
            const dy = a.y - b.y;
            const minDist =
              b.data.id === a.bookId
                ? 62 * this.settings.nodeSize * Math.min(1.5, Math.max(0.65, repelSqrt))
                : maxBookExDist;
            const distSq = dx * dx + dy * dy;
            if (distSq < minDist * minDist) {
              const dist = Math.max(1, Math.sqrt(distSq));
              const force = ((minDist - dist) / minDist) * 0.7 * repel;
              a.vx += (dx / dist) * force;
              a.vy += (dy / dist) * force;
            }
          }
        }
      }
    }

    // 7. Integrate all particles
    for (const a of books) {
      if (a !== this.draggingBook) {
        a.vx = (a.vx - a.x * 0.0005 * centerK) * 0.86;
        a.vy = (a.vy - a.y * 0.0005 * centerK) * 0.86;
        a.x += a.vx;
        a.y += a.vy;
      }
    }
    for (const t of tags) {
      if (t !== this.draggingTag) {
        t.vx = (t.vx - t.x * 0.0008 * centerK) * 0.85;
        t.vy = (t.vy - t.y * 0.0008 * centerK) * 0.85;
        t.x += t.vx;
        t.y += t.vy;
      }
    }
    for (const ex of excerpts) {
      if (ex !== this.draggingExcerpt) {
        ex.vx = (ex.vx - ex.x * 0.0003 * centerK) * 0.84;
        ex.vy = (ex.vy - ex.y * 0.0003 * centerK) * 0.84;
        ex.x += ex.vx;
        ex.y += ex.vy;
      }
    }
  }

  private getThemeColors() {
    const cs = getComputedStyle(document.body);
    return {
      bg: cs.getPropertyValue("--background-primary").trim() || "#ffffff",
      bgSec: cs.getPropertyValue("--background-secondary").trim() || "#f5f5f5",
      border: cs.getPropertyValue("--background-modifier-border").trim() || "#dcdcdc",
      text: cs.getPropertyValue("--text-normal").trim() || "#222222",
      muted: cs.getPropertyValue("--text-muted").trim() || "#666666",
      faint: cs.getPropertyValue("--text-faint").trim() || "#999999",
      accent: cs.getPropertyValue("--interactive-accent").trim() || "#7c3aed",
      onAccent: cs.getPropertyValue("--text-on-accent").trim() || "#ffffff",
    };
  }

  private drawRoundRect(x: number, y: number, w: number, h: number, r: number): void {
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  private draw(): void {
    const ctx = this.ctx;
    const c = this.getThemeColors();
    ctx.clearRect(0, 0, this.width, this.height);

    const activeExcerpt = this.draggingExcerpt ?? this.hoveredExcerpt;
    const activeTag = this.draggingTag ?? this.hoveredTag;
    const activeBook = this.draggingBook ?? this.hoveredBook;
    const hasFocus = Boolean(activeBook || activeTag || activeExcerpt);

    const connectedBookIds = new Set<string>();
    const connectedTagNames = new Set<string>();
    const connectedExcerptIds = new Set<string>();

    if (activeBook) {
      connectedBookIds.add(activeBook.data.id);
      for (const tid of activeBook.data.links) connectedBookIds.add(tid);
      for (const other of this.books) {
        if (other.data.links.includes(activeBook.data.id)) connectedBookIds.add(other.data.id);
      }
      for (const t of activeBook.data.tags) connectedTagNames.add(t);
      for (const ex of this.excerpts) {
        if (ex.bookId === activeBook.data.id) connectedExcerptIds.add(ex.id);
        if (ex.linkedBookIds.includes(activeBook.data.id)) {
          connectedExcerptIds.add(ex.id);
          connectedBookIds.add(ex.bookId);
        }
      }
    } else if (activeTag) {
      connectedTagNames.add(activeTag.name);
      for (const b of this.books) {
        if (b.data.tags.includes(activeTag.name)) connectedBookIds.add(b.data.id);
      }
      for (const ex of this.excerpts) {
        if (ex.tags.includes(activeTag.name)) {
          connectedExcerptIds.add(ex.id);
          connectedBookIds.add(ex.bookId);
        }
      }
    } else if (activeExcerpt) {
      connectedExcerptIds.add(activeExcerpt.id);
      connectedBookIds.add(activeExcerpt.bookId);
      for (const tid of activeExcerpt.linkedBookIds) connectedBookIds.add(tid);
      for (const t of activeExcerpt.tags) connectedTagNames.add(t);
    }

    for (const b of this.books) {
      const target = !hasFocus ? 1 : connectedBookIds.has(b.data.id) ? 1 : 0.14;
      b.highlightAlpha += (target - b.highlightAlpha) * 0.18;
    }
    for (const t of this.tags) {
      const target = !hasFocus ? 1 : connectedTagNames.has(t.name) ? 1 : 0.14;
      t.highlightAlpha += (target - t.highlightAlpha) * 0.18;
    }

    ctx.save();
    ctx.translate(this.width / 2, this.height / 2);
    ctx.scale(this.scale, this.scale);
    ctx.translate(-this.camX, -this.camY);

    const bookMap = new Map(this.books.map((b) => [b.data.id, b]));
    const tagMap = new Map(this.tags.map((t) => [t.name, t]));
    // Obsidian-style smooth label fade based on zoom vs textFadeThreshold
    const labelAlpha = Math.max(
      0,
      Math.min(1, (this.scale - this.settings.textFadeThreshold) / 0.3)
    );
    const thick = this.settings.linkThickness;
    const { w: bookW, h: bookH } = this.getBookSize();

    // 1. Direct Book <-> Book edges
    const drawnBookPairs = new Set<string>();
    for (const a of this.books) {
      for (const targetId of a.data.links) {
        const b = bookMap.get(targetId);
        if (!b || a === b) continue;
        const key = [a.data.id, b.data.id].sort().join("::");
        if (drawnBookPairs.has(key)) continue;
        drawnBookPairs.add(key);

        const isActiveEdge = Boolean(activeBook && (a === activeBook || b === activeBook));
        ctx.save();
        ctx.beginPath();
        ctx.strokeStyle = isActiveEdge ? c.accent : c.border;
        ctx.globalAlpha = isActiveEdge ? 0.9 : hasFocus ? 0.12 : 0.85;
        ctx.lineWidth = ((isActiveEdge ? 2 : 1.2) * thick) / this.scale;
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        ctx.restore();
      }
    }

    // 2. Book -> Independent TagNode edges
    if (this.settings.showTags) {
      for (const b of this.books) {
        for (const tagName of b.data.tags) {
          const t = tagMap.get(tagName);
          if (!t) continue;
          const isActiveEdge =
            (activeBook && activeBook === b) || (activeTag && activeTag === t);
          ctx.save();
          ctx.beginPath();
          ctx.strokeStyle = isActiveEdge ? c.accent : c.border;
          ctx.globalAlpha = isActiveEdge ? 0.85 : hasFocus ? 0.1 : 0.75;
          ctx.lineWidth = ((isActiveEdge ? 1.8 : 1) * thick) / this.scale;
          ctx.moveTo(b.x, b.y);
          ctx.lineTo(t.x, t.y);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    // 3. Excerpt dots & edges (dots ALWAYS stay visible like native Obsidian Graph; only text fades out!)
    for (const ex of this.excerpts) {
      const parent = bookMap.get(ex.bookId);
      if (!parent) continue;

      const isHighlighted = connectedExcerptIds.has(ex.id);
      const nodeAlpha = !hasFocus ? 1 : isHighlighted ? 1 : 0.14;

      ctx.save();
      ctx.globalAlpha = nodeAlpha;

      ctx.beginPath();
      ctx.strokeStyle = isHighlighted && hasFocus ? c.accent : c.border;
      ctx.lineWidth = ((isHighlighted && hasFocus ? 1.5 : 1) * thick) / this.scale;
      ctx.moveTo(parent.x, parent.y);
      ctx.lineTo(ex.x, ex.y);
      ctx.stroke();

      for (const targetBookId of ex.linkedBookIds) {
        const targetBook = bookMap.get(targetBookId);
        if (!targetBook || targetBook === parent) continue;
        ctx.beginPath();
        ctx.strokeStyle = isHighlighted && hasFocus ? c.accent : c.border;
        ctx.lineWidth = ((isHighlighted && hasFocus ? 1.5 : 1) * thick) / this.scale;
        ctx.moveTo(ex.x, ex.y);
        ctx.lineTo(targetBook.x, targetBook.y);
        ctx.stroke();
      }

      if (this.settings.showTags) {
        for (const tagName of ex.tags) {
          const t = tagMap.get(tagName);
          if (!t) continue;
          ctx.beginPath();
          ctx.strokeStyle = isHighlighted && hasFocus ? c.accent : c.border;
          ctx.lineWidth = ((isHighlighted && hasFocus ? 1.5 : 1) * thick) / this.scale;
          ctx.moveTo(ex.x, ex.y);
          ctx.lineTo(t.x, t.y);
          ctx.stroke();
        }
      }

      const r = (activeExcerpt?.id === ex.id ? 6.5 : 4.5) * this.settings.nodeSize;
      ctx.beginPath();
      ctx.arc(ex.x, ex.y, r, 0, Math.PI * 2);
      ctx.fillStyle = isHighlighted && hasFocus ? c.accent : c.muted;
      ctx.fill();

      // Only text fades out when zoomed out (just like Obsidian's native Graph View)
      const exTextAlpha = activeExcerpt?.id === ex.id ? 1 : labelAlpha;
      if (exTextAlpha > 0.02) {
        ctx.globalAlpha = nodeAlpha * exTextAlpha;
        const snippet = ex.text.replace(/\s+/g, " ").slice(0, 16) + (ex.text.length > 16 ? "…" : "");
        ctx.fillStyle = isHighlighted && hasFocus ? c.text : c.muted;
        ctx.font = `10px -apple-system, sans-serif`;
        ctx.textAlign = "center";
        ctx.fillText(snippet, ex.x, ex.y + r + 12);
      }
      ctx.restore();
    }

    // 4. Floating Tag Labels (no circle node — just clean floating "#tag" typography!)
    if (this.settings.showTags) {
      for (const t of this.tags) {
        const isFocus = activeTag === t;
        const isConn = connectedTagNames.has(t.name);
        const tagTextAlpha = isFocus || isConn ? 1 : Math.max(0.45, labelAlpha);

        ctx.save();
        ctx.globalAlpha = t.highlightAlpha * tagTextAlpha;
        ctx.fillStyle = isFocus || (hasFocus && isConn) ? c.accent : c.muted;
        ctx.font = `${isFocus || (hasFocus && isConn) ? "600" : "500"} ${11.5 * this.settings.nodeSize}px -apple-system, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(`#${t.name}`, t.x, t.y);
        ctx.restore();
      }
    }

    // 5. Book covers + count pins (titles fade out smoothly when zoomed out!)
    const pinVisibility = Math.max(0.25, 1 - labelAlpha * 0.75);
    for (const b of this.books) {
      const x = b.x - bookW / 2;
      const y = b.y - bookH / 2;
      const isFocus = activeBook === b;
      const isConnected = Boolean(hasFocus && connectedBookIds.has(b.data.id));

      ctx.save();
      ctx.globalAlpha = b.highlightAlpha;

      ctx.save();
      ctx.shadowColor = isFocus ? "rgba(124, 58, 237, 0.28)" : "rgba(0,0,0,0.14)";
      ctx.shadowBlur = isFocus ? 20 : 8;
      ctx.shadowOffsetY = isFocus ? 4 : 2;
      this.drawRoundRect(x, y, bookW, bookH, 4);
      ctx.fillStyle = c.bgSec;
      ctx.fill();
      ctx.restore();

      ctx.save();
      this.drawRoundRect(x, y, bookW, bookH, 4);
      ctx.clip();
      if (b.img && b.imgLoaded) {
        ctx.drawImage(b.img, x, y, bookW, bookH);
      } else {
        ctx.fillStyle = c.bgSec;
        ctx.fillRect(x, y, bookW, bookH);
        ctx.fillStyle = c.text;
        ctx.font = "600 9px -apple-system, sans-serif";
        ctx.textAlign = "left";
        ctx.fillText(b.data.title.slice(0, 7), x + 6, y + 20);
      }
      ctx.restore();

      this.drawRoundRect(x, y, bookW, bookH, 4);
      ctx.lineWidth = isFocus ? 2.4 : isConnected ? 1.6 : 1;
      ctx.strokeStyle = isFocus || isConnected ? c.accent : c.border;
      ctx.stroke();

      if (b.data.excerpts.length > 0) {
        ctx.save();
        ctx.globalAlpha = b.highlightAlpha * pinVisibility;
        const px = x + bookW - 1;
        const py = y + 1;
        const pr = 9.5;
        ctx.beginPath();
        ctx.arc(px, py, pr, 0, Math.PI * 2);
        ctx.fillStyle = isFocus || isConnected ? c.accent : c.bg;
        ctx.fill();
        if (!isFocus && !isConnected) {
          ctx.lineWidth = 1;
          ctx.strokeStyle = c.border;
          ctx.stroke();
        }
        ctx.fillStyle = isFocus || isConnected ? c.onAccent : c.muted;
        ctx.font = "600 10px -apple-system, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(b.data.excerpts.length), px, py + 0.5);
        ctx.restore();
      }

      const bookTitleAlpha = isFocus || isConnected ? 1 : labelAlpha;
      if (bookTitleAlpha > 0.02) {
        ctx.globalAlpha = b.highlightAlpha * bookTitleAlpha;
        ctx.fillStyle = isFocus || isConnected ? c.text : c.muted;
        ctx.font = `${isFocus ? "600" : "500"} 11px -apple-system, sans-serif`;
        ctx.textAlign = "center";
        const label = b.data.title.length > 12 ? b.data.title.slice(0, 12) + "…" : b.data.title;
        ctx.fillText(label, b.x, y + bookH + 15);
      }

      ctx.restore();
    }

    ctx.restore();

    if (activeExcerpt) {
      const ex = activeExcerpt;
      ctx.save();
      const pad = 10;
      const boxW = Math.min(280, this.width - 32);
      const bx = 16;
      const by = this.height - 74;
      this.drawRoundRect(bx, by, boxW, 58, 6);
      ctx.fillStyle = c.bg;
      ctx.fill();
      ctx.strokeStyle = c.border;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = c.muted;
      ctx.font = "500 10px -apple-system, sans-serif";
      ctx.fillText(`${ex.entryType === "memo" ? "メモ" : "抜書き"}${ex.page ? ` · p.${ex.page}` : ""}`, bx + pad, by + 18);

      ctx.fillStyle = c.text;
      ctx.font = "12px -apple-system, sans-serif";
      const line = ex.text.replace(/\s+/g, " ").slice(0, 36) + (ex.text.length > 36 ? "…" : "");
      ctx.fillText(line, bx + pad, by + 39);
      ctx.restore();
    }
  }

  private loop = (): void => {
    if (this.destroyed) return;
    this.stepPhysics();
    this.draw();
    this.rafId = window.requestAnimationFrame(this.loop);
  };
}

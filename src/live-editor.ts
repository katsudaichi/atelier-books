import { EditorState, RangeSetBuilder } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
  placeholder,
} from "@codemirror/view";

interface InlineToken {
  from: number;
  to: number;
  markerLen: number;
  className: string;
  imageTarget?: string;
}

const INLINE_RULES: Array<{
  regex: RegExp;
  markerLen: number;
  className: string;
  validate?: (text: string, index: number) => boolean;
}> = [
  { regex: /==([^=\n]+)==/g, markerLen: 2, className: "ab-cm-mark" },
  { regex: /\*\*([^*\n]+)\*\*/g, markerLen: 2, className: "ab-cm-bold" },
  { regex: /~~([^~\n]+)~~/g, markerLen: 2, className: "ab-cm-strike" },
  { regex: /`([^`\n]+)`/g, markerLen: 1, className: "ab-cm-code" },
  {
    regex: /\[\[([^\[\]\n]+)\]\]/g,
    markerLen: 2,
    className: "ab-cm-link",
    validate: (text, idx) => idx === 0 || text[idx - 1] !== "!",
  },
  {
    regex: /\*([^*\n]+)\*(?!\*)/g,
    markerLen: 1,
    className: "ab-cm-italic",
    validate: (text, idx) => idx === 0 || text[idx - 1] !== "*",
  },
  {
    regex: /#([^\s#.,、。()（）\[\]]+)/g,
    markerLen: 0,
    className: "ab-cm-tag",
    validate: (text, idx) => idx === 0 || /[\s　]/.test(text[idx - 1]),
  },
];

const IMAGE_REGEX = /!\[\[([^\[\]\n|]+)(?:\|[^\]]+)?\]\]|!\[[^\]]*\]\(([^)\n]+)\)/g;

const hideDeco = Decoration.replace({});
const syntaxDeco = Decoration.mark({ class: "ab-cm-syntax" });
const searchHitDeco = Decoration.mark({ class: "ab-search-hit" });

class InlineImageWidget extends WidgetType {
  constructor(private src: string, private alt: string) {
    super();
  }
  eq(other: InlineImageWidget): boolean {
    return this.src === other.src && this.alt === other.alt;
  }
  toDOM(): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "ab-cm-img-wrap";
    const img = document.createElement("img");
    img.src = this.src;
    img.alt = this.alt;
    img.className = "ab-cm-img";
    wrap.appendChild(img);
    return wrap;
  }
}

function cursorTouchesRange(state: EditorState, from: number, to: number): boolean {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) {
      return true;
    }
  }
  return false;
}

function buildLivePreviewDecos(
  view: EditorView,
  resolveImageSrc?: (target: string) => string | null,
  highlightQuery?: string
): DecorationSet {
  const { state } = view;
  const docText = state.doc.toString();
  const focused = view.hasFocus;
  const qLower = (highlightQuery ?? "").trim().toLowerCase();

  type DecoOp = { from: number; to: number; deco: Decoration; isReplace?: boolean };
  const ops: DecoOp[] = [];

  // 1. Line-level Markdown (headings & blockquotes)
  for (let i = 1; i <= state.doc.lines; i++) {
    const line = state.doc.line(i);
    const hMatch = line.text.match(/^(#{1,3})\s+/);
    if (hMatch) {
      const level = hMatch[1].length;
      const prefixEnd = line.from + hMatch[0].length;
      const active = focused && cursorTouchesRange(state, line.from, prefixEnd);
      ops.push({
        from: line.from,
        to: prefixEnd,
        deco: active ? syntaxDeco : hideDeco,
      });
      if (prefixEnd < line.to) {
        ops.push({
          from: prefixEnd,
          to: line.to,
          deco: Decoration.mark({ class: `ab-cm-h${level}` }),
        });
      }
      continue;
    }

    const qMatch = line.text.match(/^>\s?/);
    if (qMatch) {
      const prefixEnd = line.from + qMatch[0].length;
      const active = focused && cursorTouchesRange(state, line.from, prefixEnd);
      ops.push({
        from: line.from,
        to: prefixEnd,
        deco: active ? syntaxDeco : hideDeco,
      });
      if (prefixEnd < line.to) {
        ops.push({
          from: prefixEnd,
          to: line.to,
          deco: Decoration.mark({ class: "ab-cm-quote" }),
        });
      }
    }
  }

  // 2. Inline tokens & images
  const tokens: InlineToken[] = [];

  if (resolveImageSrc) {
    IMAGE_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = IMAGE_REGEX.exec(docText)) !== null) {
      const target = (m[1] ?? m[2] ?? "").trim();
      if (target) {
        tokens.push({
          from: m.index,
          to: m.index + m[0].length,
          markerLen: 0,
          className: "",
          imageTarget: target,
        });
      }
    }
  }

  for (const rule of INLINE_RULES) {
    rule.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.regex.exec(docText)) !== null) {
      if (rule.validate && !rule.validate(docText, m.index)) continue;
      tokens.push({
        from: m.index,
        to: m.index + m[0].length,
        markerLen: rule.markerLen,
        className: rule.className,
      });
    }
  }

  tokens.sort((a, b) => a.from - b.from || b.to - a.to);

  let lastEnd = -1;
  for (const tok of tokens) {
    if (tok.from < lastEnd) continue;
    lastEnd = tok.to;

    if (tok.imageTarget && resolveImageSrc) {
      const resolved = resolveImageSrc(tok.imageTarget);
      if (resolved) {
        const active = focused && cursorTouchesRange(state, tok.from, tok.to);
        if (active) {
          ops.push({ from: tok.from, to: tok.to, deco: syntaxDeco });
          ops.push({
            from: tok.to,
            to: tok.to,
            deco: Decoration.widget({ widget: new InlineImageWidget(resolved, tok.imageTarget), side: 1 }),
          });
        } else {
          ops.push({
            from: tok.from,
            to: tok.to,
            deco: Decoration.replace({ widget: new InlineImageWidget(resolved, tok.imageTarget) }),
          });
        }
      }
      continue;
    }

    if (tok.markerLen === 0) {
      ops.push({ from: tok.from, to: tok.to, deco: Decoration.mark({ class: tok.className }) });
      continue;
    }

    const openFrom = tok.from;
    const openTo = tok.from + tok.markerLen;
    const closeFrom = tok.to - tok.markerLen;
    const closeTo = tok.to;
    const innerFrom = openTo;
    const innerTo = closeFrom;

    const active = focused && cursorTouchesRange(state, tok.from, tok.to);
    if (active) {
      ops.push({ from: openFrom, to: openTo, deco: syntaxDeco });
      ops.push({ from: innerFrom, to: innerTo, deco: Decoration.mark({ class: tok.className }) });
      ops.push({ from: closeFrom, to: closeTo, deco: syntaxDeco });
    } else {
      ops.push({ from: openFrom, to: openTo, deco: hideDeco });
      ops.push({ from: innerFrom, to: innerTo, deco: Decoration.mark({ class: tok.className }) });
      ops.push({ from: closeFrom, to: closeTo, deco: hideDeco });
    }
  }

  // 3. Cmd+F style search keyword highlight across the document
  if (qLower) {
    const lowerDoc = docText.toLowerCase();
    let pos = 0;
    while (pos <= lowerDoc.length - qLower.length) {
      const hit = lowerDoc.indexOf(qLower, pos);
      if (hit === -1) break;
      ops.push({
        from: hit,
        to: hit + qLower.length,
        deco: searchHitDeco,
      });
      pos = hit + qLower.length;
    }
  }

  // Sort strictly by from, then to (RangeSetBuilder requirement)
  ops.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  let prevFrom = -1;
  let prevReplaceTo = -1;
  for (const op of ops) {
    if (op.from < prevFrom) continue;
    if (op.from < prevReplaceTo && op.from !== op.to) continue;
    builder.add(op.from, op.to, op.deco);
    prevFrom = op.from;
    if (op.deco === hideDeco) prevReplaceTo = Math.max(prevReplaceTo, op.to);
  }
  return builder.finish();
}

export interface LiveEditorHandle {
  view: EditorView;
  getValue: () => string;
  setValue: (val: string) => void;
  wrapSelection: (prefix: string, suffix: string) => void;
  insertText: (text: string) => void;
  toggleLinePrefix: (prefix: string) => void;
  unindentLine: () => void;
  undo: () => void;
  redo: () => void;
  destroy: () => void;
}

export function createLiveMarkdownEditor(options: {
  parent: HTMLElement;
  value: string;
  placeholderText?: string;
  highlightQuery?: string;
  submitOnEnter?: boolean;
  resolveImageSrc?: (target: string) => string | null;
  onImageFile?: (file: File) => Promise<string | null>;
  onChange?: (val: string) => void;
  onCommitKey?: (val: string) => void;
  onBlur?: (val: string) => void;
  onSelectionBar?: (handle: LiveEditorHandle | null, rect: { left: number; top: number } | null) => void;
}): LiveEditorHandle {
  const {
    parent,
    value,
    placeholderText,
    highlightQuery,
    submitOnEnter,
    resolveImageSrc,
    onImageFile,
    onChange,
    onCommitKey,
    onBlur,
    onSelectionBar,
  } = options;

  let handle!: LiveEditorHandle;
  // Track last known selection so iOS toolbar taps & file pickers always act on the right range
  let lastSel = { from: value.length, to: value.length };
  const undoStack: string[] = [value];
  let undoIndex = 0;
  let isHistoryApplying = false;

  const livePlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildLivePreviewDecos(view, resolveImageSrc, highlightQuery);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet || update.focusChanged || update.viewportChanged) {
          this.decorations = buildLivePreviewDecos(update.view, resolveImageSrc, highlightQuery);
        }
      }
    },
    { decorations: (v) => v.decorations }
  );

  const updateListener = EditorView.updateListener.of((update) => {
    const sel = update.state.selection.main;
    if (update.view.hasFocus || update.selectionSet) {
      lastSel = { from: sel.from, to: sel.to };
    }
    if (update.docChanged) {
      const nextDoc = update.state.doc.toString();
      if (!isHistoryApplying && undoStack[undoIndex] !== nextDoc) {
        undoStack.splice(undoIndex + 1);
        undoStack.push(nextDoc);
        if (undoStack.length > 80) undoStack.shift();
        undoIndex = undoStack.length - 1;
      }
      if (onChange) onChange(nextDoc);
    }
    if ((update.selectionSet || update.focusChanged || update.docChanged) && onSelectionBar) {
      if (update.view.hasFocus && !sel.empty) {
        const startCoords = update.view.coordsAtPos(sel.from);
        const endCoords = update.view.coordsAtPos(sel.to);
        if (startCoords && endCoords) {
          onSelectionBar(handle, {
            left: (startCoords.left + endCoords.right) / 2,
            top: Math.min(startCoords.top, endCoords.top),
          });
          return;
        }
      }
      onSelectionBar(null, null);
    }
  });

  const isImageLikeFile = (f: File): boolean => {
    if (f.type && f.type.startsWith("image/")) return true;
    return /\.(png|jpe?g|webp|gif|heic|heif|bmp|svg|avif)$/i.test(f.name || "");
  };

  const extractImageFile = (dt: DataTransfer | null | undefined): File | null => {
    if (!dt) return null;
    if (dt.files && dt.files.length > 0) {
      const hit = Array.from(dt.files).find(isImageLikeFile);
      if (hit) return hit;
    }
    if (dt.items && dt.items.length > 0) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f && isImageLikeFile(f)) return f;
        }
      }
    }
    return null;
  };

  const handleImageTransfer = (dt: DataTransfer | null | undefined, view: EditorView): boolean => {
    if (!onImageFile) return false;
    const imageFile = extractImageFile(dt);
    if (!imageFile) return false;
    void onImageFile(imageFile).then((embedSyntax) => {
      if (!embedSyntax) return;
      const doc = view.state.doc.toString();
      const pos = view.state.selection.main.head;
      const needLeadNewline = pos > 0 && doc[pos - 1] !== "\n";
      const insertStr = `${needLeadNewline ? "\n" : ""}${embedSyntax}\n`;
      view.dispatch({
        changes: { from: pos, to: pos, insert: insertStr },
        selection: { anchor: pos + insertStr.length },
      });
    });
    return true;
  };

  const domEvents = EditorView.domEventHandlers({
    keydown: (e, view) => {
      if (e.isComposing || e.keyCode === 229) return false;
      if (submitOnEnter && e.key === "Enter" && !e.shiftKey && onCommitKey) {
        const text = view.state.doc.toString().trim();
        if (text) {
          e.preventDefault();
          onCommitKey(view.state.doc.toString());
          return true;
        }
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && onCommitKey) {
        e.preventDefault();
        onCommitKey(view.state.doc.toString());
        return true;
      }
      return false;
    },
    paste: (e, view) => {
      if (handleImageTransfer(e.clipboardData, view)) {
        e.preventDefault();
        return true;
      }
      return false;
    },
    dragover: (e) => {
      if (!onImageFile) return false;
      const types = Array.from(e.dataTransfer?.types ?? []);
      if (types.includes("Files")) {
        e.preventDefault();
        return true;
      }
      return false;
    },
    drop: (e, view) => {
      if (handleImageTransfer(e.dataTransfer, view)) {
        e.preventDefault();
        return true;
      }
      return false;
    },
    blur: (_e, view) => {
      if (onBlur) {
        window.setTimeout(() => {
          if (!view.hasFocus) {
            onBlur(view.state.doc.toString());
          }
        }, 140);
      }
    },
  });

  const state = EditorState.create({
    doc: value,
    extensions: [
      EditorView.lineWrapping,
      livePlugin,
      updateListener,
      domEvents,
      ...(placeholderText ? [placeholder(placeholderText)] : []),
    ],
  });

  const view = new EditorView({ state, parent });

  const getSafeRange = () => {
    const len = view.state.doc.length;
    const cur = view.state.selection.main;
    const base = view.hasFocus ? { from: cur.from, to: cur.to } : lastSel;
    const from = Math.max(0, Math.min(len, base.from));
    const to = Math.max(from, Math.min(len, base.to));
    return { from, to };
  };

  handle = {
    view,
    getValue: () => view.state.doc.toString(),
    setValue: (nextVal: string) => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: nextVal },
      });
    },
    insertText: (text: string) => {
      const { from, to } = getSafeRange();
      const nextPos = from + text.length;
      view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: nextPos },
      });
      lastSel = { from: nextPos, to: nextPos };
      view.focus();
    },
    wrapSelection: (prefix: string, suffix: string) => {
      const { from, to } = getSafeRange();
      const doc = view.state.doc.toString();

      // If no text is selected, insert prefix+suffix and place cursor in the middle (native Obsidian feel)
      if (from === to) {
        const cursor = from + prefix.length;
        view.dispatch({
          changes: { from, to, insert: `${prefix}${suffix}` },
          selection: { anchor: cursor },
        });
        lastSel = { from: cursor, to: cursor };
        view.focus();
        return;
      }

      const selected = doc.slice(from, to);
      const before = doc.slice(Math.max(0, from - prefix.length), from);
      const after = doc.slice(to, to + suffix.length);

      if (before === prefix && after === suffix) {
        const nf = from - prefix.length;
        const nt = to - prefix.length;
        view.dispatch({
          changes: { from: nf, to: to + suffix.length, insert: selected },
          selection: { anchor: nf, head: nt },
        });
        lastSel = { from: nf, to: nt };
      } else if (
        selected.startsWith(prefix) &&
        selected.endsWith(suffix) &&
        selected.length >= prefix.length + suffix.length
      ) {
        const inner = selected.slice(prefix.length, selected.length - suffix.length);
        view.dispatch({
          changes: { from, to, insert: inner },
          selection: { anchor: from, head: from + inner.length },
        });
        lastSel = { from, to: from + inner.length };
      } else {
        const nf = from + prefix.length;
        const nt = to + prefix.length;
        view.dispatch({
          changes: { from, to, insert: `${prefix}${selected}${suffix}` },
          selection: { anchor: nf, head: nt },
        });
        lastSel = { from: nf, to: nt };
      }
      view.focus();
    },
    toggleLinePrefix: (prefix: string) => {
      const { from } = getSafeRange();
      const line = view.state.doc.lineAt(from);
      if (line.text.startsWith(prefix)) {
        view.dispatch({
          changes: { from: line.from, to: line.from + prefix.length, insert: "" },
        });
      } else {
        view.dispatch({
          changes: { from: line.from, to: line.from, insert: prefix },
        });
      }
      view.focus();
    },
    unindentLine: () => {
      const { from } = getSafeRange();
      const line = view.state.doc.lineAt(from);
      const m = line.text.match(/^(\t| {1,2})/);
      if (m) {
        view.dispatch({
          changes: { from: line.from, to: line.from + m[0].length, insert: "" },
        });
      }
      view.focus();
    },
    undo: () => {
      if (undoIndex <= 0) return;
      undoIndex -= 1;
      isHistoryApplying = true;
      try {
        const target = undoStack[undoIndex];
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: target },
          selection: { anchor: target.length },
        });
      } finally {
        isHistoryApplying = false;
      }
      view.focus();
    },
    redo: () => {
      if (undoIndex >= undoStack.length - 1) return;
      undoIndex += 1;
      isHistoryApplying = true;
      try {
        const target = undoStack[undoIndex];
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: target },
          selection: { anchor: target.length },
        });
      } finally {
        isHistoryApplying = false;
      }
      view.focus();
    },
    destroy: () => view.destroy(),
  };

  return handle;
}

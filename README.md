# Atelier Books

A book-per-directory bookshelf, reading excerpt manager, vertical/horizontal page OCR scanner, cover-based book graph, and Canvas integration plugin for desktop and mobile (iOS/Android).

1冊＝1フォルダ構成で、書影本棚・抜書き（引用／メモ）・縦書き/横書きページOCR・書影グラフ・Canvas連携を統合した読書ノートプラグインです（PC・iOS対応）。

---

## Features / 主な機能

- **Bookshelf View（本棚ビュー）**: Variable-column cover bookshelf preserving each book's original aspect ratio, smooth drag-to-reorder, ISBN barcode scanner, and instant search.
- **Book Detail & Excerpts（書籍ページ＆抜書き）**: Inline editing of book metadata, perspective-corrected cover cropping, Table of Contents with automatic chapter-title completion, and excerpt/memo cards with dog-ear bookmarks.
- **Vertical & Horizontal Page OCR（縦書き・横書きページスキャン）**: Scan book pages with your own Gemini API key (free tier available), select passages with touch drag, and insert directly with automatic page number extraction.
- **Book Graph（書影グラフ）**: Force-directed graph linking book covers, tags, and excerpt nodes with adjustable physics sliders.
- **Canvas Integration（Canvas連携）**: Insert multiple excerpts onto any Canvas via the native menu, with dog-ear styling and touch-friendly long-press drag.
- **Interactive Video Tutorial（実物UI動画チュートリアル）**: Built-in offline PC & Mobile video walkthrough explaining every button on the Bookshelf and Book Detail screens.
- **Shared Reading with Relay（共同読書・自動共有検出）**: Books whose folders are shared via **Relay** automatically display a shared badge and attach colored `#member` tags to new excerpts.

---

## Installation / インストール

### Community Plugins（公式コミュニティプラグイン登録後）
1. Open **Settings → Community plugins → Browse**.
2. Search for **Atelier Books**, click **Install**, and **Enable**.

### BRAT（審査中・先行導入）
1. Install and enable the **BRAT** community plugin.
2. In BRAT settings, click **Add Beta plugin** and paste `https://github.com/katsudaichi/atelier-books`.
3. Enable **Atelier Books** in Community plugins.

---

## Settings / 初期設定

Open **Settings → Atelier Books**:

1. **Books Root Folder（書籍フォルダ）**: Root directory storing one folder per book (default: `Books`).
2. **Gemini API Key（任意・OCR用）**: Optional user-supplied API key from Google AI Studio (free tier available) for page OCR. Stored locally in `data.json` only.
3. **Shared Reading Profile（共同読書・共有設定）**: Set your short display name (e.g., `かつ`) and member color for shared books.

---

## Shared Book Club Workflow（Relayとの併用）

1. Install **Atelier Books** and **Relay** (`obsidian://show-plugin?id=system3-relay`, also accessible in one click from **Settings → Atelier Books → 共同読書・共有設定**) on each member's device.
2. Share only the specific book folder (e.g. `Books/BookTitle/`) via **Relay**.
3. Atelier Books automatically detects Relay-shared book folders, displays a shared badge on the cover and detail header, and attaches each member's colored `#displayName` tag to new excerpts (colliding filenames automatically deduplicate as `(1)`, `(2)`, etc.).
4. Open the book's `.canvas` file to arrange and discuss everyone's excerpts together.

---

## External Network Services Disclosure / 外部通信の開示

All network requests are initiated only by explicit user action (ISBN lookup or OCR scan):

- **ISBN / Book Metadata & Cover Lookup** (only when scanning an ISBN or clicking ISBN lookup):
  - [openBD](https://openbd.jp/), [NDL Search (National Diet Library)](https://ndlsearch.ndl.go.jp/), [Google Books API](https://developers.google.com/books), [Open Library](https://openlibrary.org/), [Hanmoto.com](https://www.hanmoto.com/), and [Kinokuniya](https://www.kinokuniya.co.jp/).
- **Page OCR** (only when the user enters their own API key and triggers a page scan):
  - [Gemini API](https://ai.google.dev/) (`generativelanguage.googleapis.com`). Images are sent directly from your device using your own API key; no third-party relay server is used.
- **Onboarding Tutorial Videos** (only when the interactive tutorial popup is displayed):
  - Short UI preview `.mp4` clips are fetched on demand from this plugin's public GitHub repository (`raw.githubusercontent.com/katsudaichi/atelier-books`) to keep `main.js` lightweight.

---

## Community Plugin Release Checklist（公開・申請手順）

1. Create a public GitHub repository (`https://github.com/katsudaichi/atelier-books`) and push this directory.
2. Create a GitHub Release with tag `0.1.0` (matching `manifest.json`, **no `v` prefix**) and attach `manifest.json`, `main.js`, and `styles.css`.
3. Fork [`obsidianmd/obsidian-releases`](https://github.com/obsidianmd/obsidian-releases), add the following entry to `community-plugins.json`, and open a Pull Request:
   ```json
   {
     "id": "atelier-books",
     "name": "Atelier Books",
     "author": "Daichi",
     "description": "Book-per-directory bookshelf, excerpt manager, vertical and horizontal OCR, book graph, and Canvas integration.",
     "repo": "katsudaichi/atelier-books"
   }
   ```

## License

MIT License — see [LICENSE](./LICENSE).

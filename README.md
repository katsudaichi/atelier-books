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
- **Built-in Serverless Real-Time & Async Sharing（内蔵P2P＋暗号化分散リレー共有）**: Share any book folder (excerpts, covers, attached images, and `.canvas`) via an AES-256-GCM encrypted invite code (`abshare1:...`) with zero external plugins or accounts—live peers sync directly via WebRTC P2P while offline/asynchronous updates sync automatically via encrypted decentralized relays.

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

## Shared Book Club Workflow（内蔵リアルタイム＆すれ違い共有）

1. Open any book in **Atelier Books** and click the **Share (`users`)** button in the top header to generate and copy an encrypted invite code (`abshare1:...`).
2. Collaborators click the **Join (`user-plus`)** button on the Bookshelf toolbar (or **Settings → Atelier Books → 招待コードから参加**) and paste the invite code.
3. While two or more members have Obsidian open simultaneously, updates (excerpts, book metadata, images, and `.canvas`) sync directly via **WebRTC P2P** with automatic background full-resolution reconciliation. When members open the app at different times, updates sync automatically via **AES-256-GCM encrypted decentralized relays**—no external plugins or accounts required.

---

## External Network Services Disclosure / 外部通信の開示

All network requests are initiated only by explicit user action (ISBN lookup or OCR scan):

- **ISBN / Book Metadata & Cover Lookup** (only when scanning an ISBN or clicking ISBN lookup):
  - [openBD](https://openbd.jp/), [NDL Search (National Diet Library)](https://ndlsearch.ndl.go.jp/), [Google Books API](https://developers.google.com/books), [Open Library](https://openlibrary.org/), [Hanmoto.com](https://www.hanmoto.com/), and [Kinokuniya](https://www.kinokuniya.co.jp/).
- **Page OCR** (only when the user enters their own API key and triggers a page scan):
  - [Gemini API](https://ai.google.dev/) (`generativelanguage.googleapis.com`). Images are sent directly from your device using your own API key; no third-party relay server is used.
- **Optional Shared Book Sync** (only when the user explicitly creates or joins a shared book via invite code):
  - End-to-end encrypted (`AES-256-GCM`) CRDT updates and WebRTC signaling are exchanged via public decentralized Nostr relays (`wss://yabu.me`, `wss://nos.lol`, `wss://relay.primal.net`, `wss://offchain.pub`, `wss://nostr.mom`, or user-configured relays) and public STUN servers (`stun.cloudflare.com`, `stun.l.google.com`) for direct peer-to-peer synchronization. No network connections are opened if no books are shared.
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

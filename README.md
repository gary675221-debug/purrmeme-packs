# PurrMeme Packs (Multi-Pack Lightweight Sticker Repository · Schema v2)

**English** | [简体中文](./README.zh-CN.md)

> 🐱 **Static multi-pack lightweight sticker repository (6 packs / 145 WebP stickers)**—official companion asset pack for the Antigravity Desktop plugin 👉 **[PurrMeme](https://github.com/gary675221-debug/purrmeme)**, and also usable as a standalone **Schema v2** JSON sticker catalog for any compatible tool.

All stickers are pre-optimized to 400px / 320px WebP (preserving transparency). The root `manifest.json` provides captions, hidden mood labels, search tags, exact byte sizes, and SHA-256 hashes for **zero-vision semantic selection** across Windows, macOS, and Linux.

---

## Directory Structure

```text
purrmeme-packs/
├── manifest.json                 # Schema v2 index (packs, captions, mood tags, SHA-256, sizes)
├── package.json                  # Repository metadata and sync/check/optimize scripts
├── LICENSE                       # Dual-track license (Code: MIT / Assets: per-pack)
├── THIRD_PARTY_LICENSES.md       # Per-pack attribution, modification notes, and license texts
├── README.md                     # English documentation (default)
├── README.zh-CN.md               # Simplified Chinese documentation
├── scripts/
│   ├── sync-manifest.mjs         # Zero-dependency Node.js scanner, deduplicator & validator
│   └── optimize-images.mjs       # Optional batch WebP resizer/compressor (Pillow or ffmpeg)
└── packs/
    ├── starry-catgirl/           # Starry Catgirl (9 stickers, 400px WebP + ATTRIBUTION.md)
    ├── starry-daily/             # Starry Catgirl · Daily (27 stickers, 400px WebP + ATTRIBUTION.md)
    ├── starry-work/              # Starry Catgirl · Work & Chat (12 stickers, 400px WebP + ATTRIBUTION.md)
    ├── starry-hanfu/             # Starry Catgirl · Hanfu (24 stickers, 400px WebP + ATTRIBUTION.md)
    ├── gemini-chibi/             # Gemini Chibi (25 stickers, 400px WebP + ATTRIBUTION.md)
    └── hajimi-meme/              # Hajimi Meme Stickers (48 stickers, 320px WebP + ATTRIBUTION.md)
```

## Included Packs (6 Packs / 145 Stickers)

| Pack ID | Display Name | Count | Format | Source / Attribution | License |
| :--- | :--- | ---: | :--- | :--- | :--- |
| `starry-catgirl` | 星空猫娘 | 9 | 400px WebP | `gary675221-debug` (Original / AI-assisted) | `CC-BY-NC-SA-4.0` |
| `starry-daily` | 星空猫娘·日常 | 27 | 400px WebP | `gary675221-debug` (Original / AI-assisted) | `CC-BY-NC-SA-4.0` |
| `starry-work` | 星空猫娘·摸鱼职场 | 12 | 400px WebP | `gary675221-debug` (Original / AI-assisted) | `CC-BY-NC-SA-4.0` |
| `starry-hanfu` | 星空猫娘·古风汉服 | 24 | 400px WebP | `gary675221-debug` (Original / AI-assisted) | `CC-BY-NC-SA-4.0` |
| `gemini-chibi` | 双子星娘·Q版 | 25 | 400px WebP | `gemini-chibi` (`sch246` / `ZipZipPipe`) | `CC-BY-NC-SA-4.0` |
| `hajimi-meme` | 哈基米·贴纸 | 48 | 320px WebP | [Oberitx/hajimi-meme](https://github.com/Oberitx/hajimi-meme) | `MIT` |

---

## Quick Start

### macOS / Linux

```bash
# 1. Clone this sticker repository
git clone https://github.com/gary675221-debug/purrmeme-packs.git ~/purrmeme-packs

# 2. Build & install PurrMeme bound to this pack directory
git clone https://github.com/gary675221-debug/purrmeme.git ~/purrmeme
cd ~/purrmeme && npm install && npm run build
node scripts/install.mjs --repo ~/purrmeme-packs
```

### Windows 11 (PowerShell)

```powershell
# 1. Clone this sticker repository
git clone https://github.com/gary675221-debug/purrmeme-packs.git "$HOME\purrmeme-packs"

# 2. Build & install PurrMeme bound to this pack directory
git clone https://github.com/gary675221-debug/purrmeme.git "$HOME\purrmeme"
cd "$HOME\purrmeme"; npm install; npm run build
node scripts/install.mjs --repo "$HOME\purrmeme-packs"
```

> 💡 **Already installed PurrMeme (or using the prebuilt Release zip)?** Open the **PurrMeme** panel in Antigravity Desktop → **Settings** → paste your local `purrmeme-packs` absolute path and click **Save**.

---

## Maintenance Commands

This repository separates zero-dependency validation from optional batch compression:

1. **Core Index & Validation Scripts (Pure Node.js ≥ 18.18, zero external dependencies)**
   - `npm run check`: Validates `manifest.json` against files on disk (missing files, unindexed images, stale SHA-256/sizes, case-insensitive path collisions, and images exceeding `720 KiB`).
   - `npm run sync`: Scans new images in `packs/`, computes `sha256` and `sizeBytes`, and updates `manifest.json`.
2. **Optional Batch WebP Compression (Requires Python Pillow or `ffmpeg` only when running `--replace`)**
   - `npm run optimize`: Dry-run preview of candidate images and total size without modifying disk files.
   - `node scripts/optimize-images.mjs --target packs/<pack-id> --replace`: Batch-resizes PNG/JPG/WebP to `<= 400px` WebP (preserves alpha, auto-transposes EXIF orientation, skips `.gif`, updates `manifest.json`; backs up originals by default unless `--no-backup` is passed).
3. **Everyday Single-Image Additions (No Python / ffmpeg needed)**
   - To add a few stickers day-to-day, simply click **+ Import** inside the **PurrMeme** side panel—browser Canvas compresses images automatically.

---

## Extending Locally with Third-Party Sticker Packs

You can import additional community sticker packs into your own local copy (please respect each upstream repository's license and do not redistribute packs without permission). Example using [2112323w/little-gemini-stickers](https://github.com/2112323w/little-gemini-stickers):

**macOS / Linux:**

```bash
# 1. Copy downloaded sticker images into packs/<custom-pack-id>/
mkdir -p packs/little-gemini
# (copy PNG/JPG/WebP files into packs/little-gemini/)

# 2. (Optional, if Pillow or ffmpeg is installed) Batch-compress to 400px WebP
node scripts/optimize-images.mjs --target packs/little-gemini --replace --no-backup

# 3. Scan into manifest.json and verify integrity (pure Node.js)
npm run sync && npm run check
```

**Windows 11 (PowerShell):**

```powershell
# 1. Create the pack directory and copy sticker images in
New-Item -ItemType Directory -Force -Path "packs\little-gemini" | Out-Null

# 2. (Optional, if Pillow or ffmpeg is installed) Batch-compress to 400px WebP
node scripts\optimize-images.mjs --target packs\little-gemini --replace --no-backup

# 3. Scan into manifest.json and verify integrity (pure Node.js)
npm run sync; npm run check
```

After indexing, fill in `caption`, `mood`, and `tags` in `manifest.json` (or directly via the PurrMeme panel editor).

---

## `manifest.json` Schema v2 Overview

- **Top-level fields**: `schemaVersion` (`2`), `version` (SemVer), `packs[]` (`id`, `name`, `description`), `emojis[]`.
- **Per-item `emojis[]` fields**:
  - `id`: Globally unique short ID (use `<pack-prefix>-<slug>` when names collide across packs)
  - `pack`: Pack ID referencing `packs[].id`
  - `file`: Relative path from repo root, **always using forward slashes `/`**
  - `caption`: Display caption
  - `mood`: Concise mood/context description for zero-vision AI selection
  - `tags`: Array of search keywords
  - `sha256` / `sizeBytes`: 64-char lowercase SHA-256 digest and exact byte size (max `720 KiB` per image)

---

## License Summary

This repository uses a **dual-track Code vs. Assets license**:

- **Scripts & Manifest Schema (`scripts/`, `package.json`, `manifest.json` schema)**: **MIT License** — see [`LICENSE`](./LICENSE).
- **Sticker Image Assets (`packs/**`)**: Licensed per pack (`CC-BY-NC-SA-4.0` and `MIT`) — see [`THIRD_PARTY_LICENSES.md`](./THIRD_PARTY_LICENSES.md) and each pack's `ATTRIBUTION.md`.

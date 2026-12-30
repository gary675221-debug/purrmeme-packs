# PurrMeme Packs（多套系轻量化表情包图库 · Schema v2）

[English](./README.md) | **简体中文**

> 🐱 **本仓库为纯静态多套系轻量化表情包图库（6 套系 / 共 145 张 WebP）**，官方配套 Antigravity 桌面端表情包插件 👉 **[PurrMeme](https://github.com/gary675221-debug/purrmeme)**，也可作为通用 **Schema v2** 图库直接接入任何支持 JSON 清单的工具。

全库图片已完成 400px / 320px 轻量化 WebP 压缩（保留透明通道），根目录通过 `manifest.json` 统一提供配文、隐藏情绪标签、检索关键词、字节大小与 SHA-256 校验值，支持模型**零读图语义选图**与跨平台即插即用。

---

## 目录结构

```text
purrmeme-packs/
├── manifest.json                 # Schema v2 索引（套系、配文、情绪标签、SHA-256、体积）
├── package.json                  # 仓库信息与校验/压缩脚本入口
├── LICENSE                       # 代码与资产双轨许可说明（Code: MIT / Assets: 按套系）
├── THIRD_PARTY_LICENSES.md       # 各套系版权归属、改编说明与第三方完整许可全文
├── README.md                     # 英文说明文档（默认）
├── README.zh-CN.md               # 简体中文说明文档
├── scripts/
│   ├── sync-manifest.mjs         # 纯 Node.js 一键扫描入库、去重与完整性校验
│   └── optimize-images.mjs       # 可选批量 WebP 缩放压缩（支持 Pillow / ffmpeg）
└── packs/
    ├── starry-catgirl/           # 星空猫娘（9 张，400px WebP + ATTRIBUTION.md）
    ├── starry-daily/             # 星空猫娘·日常（27 张，400px 透明底 WebP + ATTRIBUTION.md）
    ├── starry-work/              # 星空猫娘·摸鱼职场（12 张，400px 透明底 WebP + ATTRIBUTION.md）
    ├── starry-hanfu/             # 星空猫娘·古风汉服（24 张，400px 透明底 WebP + ATTRIBUTION.md）
    ├── gemini-chibi/             # 双子星娘·Q版（25 张，400px WebP + ATTRIBUTION.md）
    └── hajimi-meme/              # 哈基米·贴纸（48 张，320px 透明底 WebP + ATTRIBUTION.md）
```

## 收录套系总览（6 套系 / 共 145 张）

| 套系 ID | 名称 | 数量 | 格式 | 来源 / 归属 | 许可证 |
| :--- | :--- | ---: | :--- | :--- | :--- |
| `starry-catgirl` | 星空猫娘 | 9 | 400px WebP | `gary675221-debug`（原创 / AI 辅助） | `CC-BY-NC-SA-4.0` |
| `starry-daily` | 星空猫娘·日常 | 27 | 400px WebP | `gary675221-debug`（原创 / AI 辅助） | `CC-BY-NC-SA-4.0` |
| `starry-work` | 星空猫娘·摸鱼职场 | 12 | 400px WebP | `gary675221-debug`（原创 / AI 辅助） | `CC-BY-NC-SA-4.0` |
| `starry-hanfu` | 星空猫娘·古风汉服 | 24 | 400px WebP | `gary675221-debug`（原创 / AI 辅助） | `CC-BY-NC-SA-4.0` |
| `gemini-chibi` | 双子星娘·Q版 | 25 | 400px WebP | `gemini-chibi`（`sch246` / `ZipZipPipe`） | `CC-BY-NC-SA-4.0` |
| `hajimi-meme` | 哈基米·贴纸 | 48 | 320px WebP | [Oberitx/hajimi-meme](https://github.com/Oberitx/hajimi-meme) | `MIT` |

---

## 快速开始

### macOS / Linux

```bash
# 1. 克隆本图库到本地
git clone https://github.com/gary675221-debug/purrmeme-packs.git ~/purrmeme-packs

# 2. 构建并安装 PurrMeme 插件，同时绑定本图库路径
git clone https://github.com/gary675221-debug/purrmeme.git ~/purrmeme
cd ~/purrmeme && npm install && npm run build
node scripts/install.mjs --repo ~/purrmeme-packs
```

### Windows 11（PowerShell）

```powershell
# 1. 克隆本图库到本地
git clone https://github.com/gary675221-debug/purrmeme-packs.git "$HOME\purrmeme-packs"

# 2. 构建并安装 PurrMeme 插件，同时绑定本图库路径
git clone https://github.com/gary675221-debug/purrmeme.git "$HOME\purrmeme"
cd "$HOME\purrmeme"; npm install; npm run build
node scripts/install.mjs --repo "$HOME\purrmeme-packs"
```

> 💡 **免命令行绑定**：如果你已经装好 **[PurrMeme](https://github.com/gary675221-debug/purrmeme)**（或直接下载了预构建 Release 包），只需在 Antigravity 桌面端打开右侧 PurrMeme 面板，进入 **「设置」**，粘贴本地 `purrmeme-packs` 文件夹绝对路径并保存即可立即生效。

---

## 常用维护命令

本仓库对运行时环境采取清晰的分层设计：

1. **核心校验与入库脚本（纯 Node.js ≥ 18.18，零外部依赖）**
   - `npm run check`：校验 `manifest.json` 与磁盘图片的一致性（检测缺失文件、未入库图片、过期 SHA-256/体积、大小写路径碰撞及超过 720 KiB 的大图）。
   - `npm run sync`：扫描 `packs/` 中新增的图片，自动计算 `sha256` 与 `sizeBytes` 并写入 `manifest.json`。
2. **可选批量 WebP 压缩脚本（按需依赖 Python Pillow 或 ffmpeg）**
   - `npm run optimize`：以 `--dry-run` 预览所有候选图片与体积，不会改动磁盘文件。
   - `node scripts/optimize-images.mjs --target packs/<pack-id> --replace`：将指定套系内的 PNG/JPG/WebP 批量缩放为 ≤400px WebP（保留透明通道，自动修正 EXIF 方向，跳过 `.gif` 动图，并同步刷新 `manifest.json`；默认保留原图备份，加 `--no-backup` 可不备份）。
3. **日常加图免装 Python / ffmpeg**
   - 如果只是日常往图库里加几张新表情包，直接通过 **PurrMeme 侧边栏面板选图导入** 即可，完全无需安装 Python Pillow 或 ffmpeg。

---

## 自行扩展第三方图库示例

你可以随时将喜爱的第三方开源/社区贴纸下载到本地图库中使用（请遵循上游仓库的授权条款，并在本地自行维护，勿违反原许可重新分发）。以下以 [2112323w/little-gemini-stickers](https://github.com/2112323w/little-gemini-stickers) 为例：

**macOS / Linux：**

```bash
# 1. 下载第三方贴纸并放入 packs/<自定义套系ID>/
mkdir -p packs/little-gemini
# （将下载好的 PNG/JPG/WebP 贴纸文件复制到 packs/little-gemini/）

# 2. （可选，如已安装 Pillow 或 ffmpeg）一键批量轻量化转为 400px WebP
node scripts/optimize-images.mjs --target packs/little-gemini --replace --no-backup

# 3. 纯 Node.js 一键扫描入库并验证完整性
npm run sync && npm run check
```

**Windows 11（PowerShell）：**

```powershell
# 1. 创建目标套系目录并拷入贴纸图片
New-Item -ItemType Directory -Force -Path "packs\little-gemini" | Out-Null

# 2. （可选，如已安装 Pillow 或 ffmpeg）一键批量轻量化转为 400px WebP
node scripts\optimize-images.mjs --target packs\little-gemini --replace --no-backup

# 3. 纯 Node.js 一键扫描入库并验证完整性
npm run sync; npm run check
```

入库后，可在 `manifest.json`（或 PurrMeme 面板）中为新条目补充中文 `caption`、`mood` 与 `tags`，即可参与模型语义匹配。

---

## `manifest.json` Schema v2 字段速览

- **顶层字段**：`schemaVersion`（固定 `2`）、`version`（语义化版本号）、`packs[]`（`id` / `name` / `description`）、`emojis[]`。
- **单条 `emojis[]` 字段**：
  - `id`：全局唯一短 ID（跨套系重名建议 `<pack-prefix>-<slug>`）
  - `pack`：所属套系 ID，对应 `packs[].id`
  - `file`：相对仓库根目录路径，**统一使用正斜杠 `/`**
  - `caption`：展示配文或图上台词
  - `mood`：简短情绪描述，供模型零读图快速匹配
  - `tags`：中英文关键词数组
  - `sha256` / `sizeBytes`：完整 64 位小写 SHA-256 哈希与精确字节大小（单图上限 `720 KiB`）

---

## 许可证摘要

本仓库采用 **Code vs. Assets 双轨许可**：

- **脚本与清单结构（`scripts/`、`package.json`、`manifest.json` Schema）**：采用 **MIT License**，详见 [`LICENSE`](./LICENSE)。
- **表情包图片资产（`packs/**`）**：按各套系独立许可（包含 `CC-BY-NC-SA-4.0` 与 `MIT`），详见 [`THIRD_PARTY_LICENSES.md`](./THIRD_PARTY_LICENSES.md) 及各套系目录内的 `ATTRIBUTION.md`。

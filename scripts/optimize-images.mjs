import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");
const MAX_IMAGE_BYTES = 720 * 1024;
const HEADER_READ_BYTES = 64 * 1024;
const SUPPORTED_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const SKIP_DIRS = new Set([".git", "node_modules", "scripts", ".originals-backup"]);
const IS_WINDOWS = process.platform === "win32";
const IS_CASE_INSENSITIVE_OS = process.platform === "win32" || process.platform === "darwin";
const PROBE_TIMEOUT_MS = 4000;
const FFMPEG_TIMEOUT_MS = 30_000;
const PILLOW_BATCH_TIMEOUT_MS = 120_000;

const DEFAULT_CONCURRENCY = Math.min(8, Math.max(2, os.cpus()?.length || 4));

const PILLOW_BATCH_SCRIPT = [
  "import json, sys",
  "from concurrent.futures import ThreadPoolExecutor",
  "from PIL import Image, ImageOps",
  "Image.MAX_IMAGE_PIXELS = 25_000_000",
  "payload = json.loads(sys.stdin.read())",
  "max_sz = int(payload['maxSize'])",
  "qual = int(payload['quality'])",
  "method = int(payload['method'])",
  "workers = max(1, int(payload['concurrency']))",
  "jobs = payload['jobs']",
  "resample = Image.Resampling.LANCZOS if hasattr(Image, 'Resampling') else Image.LANCZOS",
  "def convert_one(job):",
  "    src, dst = job['src'], job['tmpOut']",
  "    try:",
  "        with Image.open(src) as raw_im:",
  "            if getattr(raw_im, 'is_animated', False) or getattr(raw_im, 'n_frames', 1) > 1:",
  "                return {'index': job['index'], 'ok': True, 'skipped': 'animated'}",
  "            im = ImageOps.exif_transpose(raw_im) or raw_im",
  "            try:",
  "                has_alpha = ('A' in im.getbands()) or ('transparency' in im.info)",
  "                target_mode = 'RGBA' if has_alpha else 'RGB'",
  "                if im.mode != target_mode:",
  "                    converted = im.convert(target_mode)",
  "                    if im is not raw_im:",
  "                        im.close()",
  "                    im = converted",
  "                im.thumbnail((max_sz, max_sz), resample)",
  "                im.save(dst, 'WEBP', quality=qual, method=method)",
  "            finally:",
  "                if im is not raw_im:",
  "                    im.close()",
  "        return {'index': job['index'], 'ok': True}",
  "    except Exception as exc:",
  "        return {'index': job['index'], 'ok': False, 'error': str(exc)}",
  "with ThreadPoolExecutor(max_workers=workers) as ex:",
  "    results = list(ex.map(convert_one, jobs))",
  "sys.stdout.write(json.dumps(results, ensure_ascii=False))",
].join("\n");

const HELP_TEXT = `用法: node scripts/optimize-images.mjs [选项]
选项:
  --target <path>        目标文件或目录（相对仓库根目录，默认: packs）
  --repo <dir>           仓库根目录（默认: 脚本所在仓库根目录）
  --max-size <n>         最大边长像素（整数 >= 64，默认: 400）
  --quality <n>          WebP 质量（整数 1..100，默认: 82）
  --method <n>           WebP 压缩等级（整数 0..6，默认: 4）
  --concurrency, -j <n>  并发数（整数 1..16，默认: ${DEFAULT_CONCURRENCY}）
  --encoder <mode>       编码器: auto | pillow | ffmpeg（默认: auto）
  --dry-run              仅预览候选图片，不修改文件
  --replace              执行替换压缩
  --no-backup            不备份原图到 .originals-backup/
  --reencode-webp        强制重新编码已达标的 WebP 图片
  -h, --help             显示帮助信息
`;

function toBuffer(input) {
  if (!input || input.byteLength === undefined) return null;
  if (Buffer.isBuffer(input)) return input;
  return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

/**
 * 纯 JS 检测 GIF、动态 WebP 与 APNG。
 * @param {Buffer|Uint8Array} input
 * @returns {boolean}
 */
export function isAnimatedImageBuffer(input) {
  const buf = toBuffer(input);
  if (!buf || buf.length < 6) return false;

  const head6 = buf.toString("ascii", 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") {
    return true;
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    let off = 12;
    while (off + 8 <= buf.length) {
      const fourcc = buf.toString("ascii", off, off + 4);
      const chunkSize = buf.readUInt32LE(off + 4);
      const payloadStart = off + 8;
      if (fourcc === "ANIM" || fourcc === "ANMF") {
        return true;
      }
      if (fourcc === "VP8X") {
        if (chunkSize >= 1 && payloadStart < buf.length && (buf[payloadStart] & 0x02) !== 0) {
          return true;
        }
      }
      const padded = chunkSize + (chunkSize & 1);
      const nextOff = payloadStart + padded;
      if (nextOff <= off || nextOff > buf.length) {
        break;
      }
      off = nextOff;
    }
    return false;
  }

  // APNG: PNG signature + acTL chunk before IDAT
  const isPng =
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a;
  if (isPng) {
    let off = 8;
    while (off + 8 <= buf.length) {
      const len = buf.readUInt32BE(off);
      const type = buf.toString("ascii", off + 4, off + 8);
      if (type === "acTL") {
        return true;
      }
      if (type === "IDAT" || type === "IEND") {
        return false;
      }
      const nextOff = off + 12 + len;
      if (nextOff <= off || nextOff > buf.length) {
        break;
      }
      off = nextOff;
    }
    return false;
  }

  return false;
}

/**
 * 纯 JS 解析 WebP VP8X / VP8L / VP8 宽高。
 * @param {Buffer|Uint8Array} input
 * @returns {{ width: number, height: number } | null}
 */
export function parseWebpDimensions(input) {
  const buf = toBuffer(input);
  if (
    !buf ||
    buf.length < 12 ||
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WEBP"
  ) {
    return null;
  }

  let off = 12;
  while (off + 8 <= buf.length) {
    const fourcc = buf.toString("ascii", off, off + 4);
    const chunkSize = buf.readUInt32LE(off + 4);
    const payloadStart = off + 8;

    if (fourcc === "VP8X") {
      if (chunkSize >= 10 && payloadStart + 10 <= buf.length) {
        const width =
          1 +
          (buf[payloadStart + 4] |
            (buf[payloadStart + 5] << 8) |
            (buf[payloadStart + 6] << 16));
        const height =
          1 +
          (buf[payloadStart + 7] |
            (buf[payloadStart + 8] << 8) |
            (buf[payloadStart + 9] << 16));
        return { width, height };
      }
      return null;
    }

    if (fourcc === "VP8L") {
      if (chunkSize >= 5 && payloadStart + 5 <= buf.length && buf[payloadStart] === 0x2f) {
        const b0 = buf[payloadStart + 1];
        const b1 = buf[payloadStart + 2];
        const b2 = buf[payloadStart + 3];
        const b3 = buf[payloadStart + 4];
        const width = 1 + (((b1 & 0x3f) << 8) | b0);
        const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        return { width, height };
      }
      return null;
    }

    if (fourcc === "VP8 ") {
      if (
        chunkSize >= 10 &&
        payloadStart + 10 <= buf.length &&
        buf[payloadStart + 3] === 0x9d &&
        buf[payloadStart + 4] === 0x01 &&
        buf[payloadStart + 5] === 0x2a
      ) {
        const width = buf.readUInt16LE(payloadStart + 6) & 0x3fff;
        const height = buf.readUInt16LE(payloadStart + 8) & 0x3fff;
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
      return null;
    }

    const padded = chunkSize + (chunkSize & 1);
    const nextOff = payloadStart + padded;
    if (nextOff <= off || nextOff > buf.length) {
      break;
    }
    off = nextOff;
  }

  return null;
}

function parseStrictInt(raw, flag, min, max) {
  const trimmed = String(raw ?? "").trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`${flag} 需要整数值（收到: ${JSON.stringify(raw)}）`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < min || (max !== undefined && num > max)) {
    const range = max === undefined ? `>= ${min}` : `${min}..${max}`;
    throw new Error(`${flag} 超出合法范围 ${range}（收到: ${trimmed}）`);
  }
  return num;
}

function takeFlagValue(argv, index, flag) {
  if (index + 1 >= argv.length) {
    throw new Error(`${flag} 缺少参数值`);
  }
  const value = argv[index + 1];
  if (value === "" || value.startsWith("--")) {
    throw new Error(`${flag} 缺少参数值（收到: ${JSON.stringify(value)}）`);
  }
  return value;
}

export function parseArgs(argv = []) {
  const opts = {
    target: "packs",
    repo: null,
    maxSize: 400,
    quality: 82,
    method: 4,
    concurrency: DEFAULT_CONCURRENCY,
    encoder: "auto",
    dryRun: false,
    replace: false,
    noBackup: false,
    reencodeWebp: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "--target") {
      opts.target = takeFlagValue(argv, i, a);
      i += 1;
    } else if (a.startsWith("--target=")) {
      const value = a.slice("--target=".length);
      if (!value) throw new Error("--target 缺少参数值");
      opts.target = value;
    } else if (a === "--repo") {
      opts.repo = takeFlagValue(argv, i, a);
      i += 1;
    } else if (a.startsWith("--repo=")) {
      const value = a.slice("--repo=".length);
      if (!value) throw new Error("--repo 缺少参数值");
      opts.repo = value;
    } else if (a === "--max-size") {
      opts.maxSize = parseStrictInt(takeFlagValue(argv, i, a), a, 64);
      i += 1;
    } else if (a.startsWith("--max-size=")) {
      opts.maxSize = parseStrictInt(a.slice("--max-size=".length), "--max-size", 64);
    } else if (a === "--quality") {
      opts.quality = parseStrictInt(takeFlagValue(argv, i, a), a, 1, 100);
      i += 1;
    } else if (a.startsWith("--quality=")) {
      opts.quality = parseStrictInt(a.slice("--quality=".length), "--quality", 1, 100);
    } else if (a === "--method") {
      opts.method = parseStrictInt(takeFlagValue(argv, i, a), a, 0, 6);
      i += 1;
    } else if (a.startsWith("--method=")) {
      opts.method = parseStrictInt(a.slice("--method=".length), "--method", 0, 6);
    } else if (a === "--concurrency" || a === "-j") {
      opts.concurrency = parseStrictInt(takeFlagValue(argv, i, a), a, 1, 16);
      i += 1;
    } else if (a.startsWith("--concurrency=")) {
      opts.concurrency = parseStrictInt(a.slice("--concurrency=".length), "--concurrency", 1, 16);
    } else if (a.startsWith("-j=")) {
      opts.concurrency = parseStrictInt(a.slice("-j=".length), "-j", 1, 16);
    } else if (a === "--encoder") {
      opts.encoder = takeFlagValue(argv, i, a).toLowerCase();
      i += 1;
    } else if (a.startsWith("--encoder=")) {
      const value = a.slice("--encoder=".length);
      if (!value) throw new Error("--encoder 缺少参数值");
      opts.encoder = value.toLowerCase();
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    } else if (a === "--replace") {
      opts.replace = true;
    } else if (a === "--no-backup") {
      opts.noBackup = true;
    } else if (a === "--reencode-webp") {
      opts.reencodeWebp = true;
    } else {
      throw new Error(`未知参数: ${a}`);
    }
  }

  if (!["auto", "pillow", "ffmpeg"].includes(opts.encoder)) {
    throw new Error(`--encoder 非法值: ${opts.encoder}（仅支持 auto / pillow / ffmpeg）`);
  }

  return opts;
}

function toPosix(p) {
  return p.replace(/\\/g, "/");
}

function normComparePath(p) {
  const resolved = path.resolve(p);
  return IS_CASE_INSENSITIVE_OS ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(rootDir, targetPath, allowEqual = false) {
  const rel = path.relative(rootDir, targetPath);
  if (rel === "") return allowEqual;
  return (
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith("../") &&
    !path.isAbsolute(rel)
  );
}

function isHiddenOrTempName(name) {
  return name.startsWith(".") || /\.tmp(\.|$)/i.test(name);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(src, dst, maxRetries = 4) {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      await fs.rename(src, dst);
      return;
    } catch (err) {
      const code = err?.code;
      if ((code === "EPERM" || code === "EBUSY") && attempt < maxRetries) {
        await sleep(50 * 2 ** attempt);
        continue;
      }
      throw err;
    }
  }
}

async function unlinkWithRetry(targetPath, maxRetries = 4) {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      await fs.unlink(targetPath);
      return;
    } catch (err) {
      const code = err?.code;
      if (code === "ENOENT") return;
      if ((code === "EPERM" || code === "EBUSY") && attempt < maxRetries) {
        await sleep(50 * 2 ** attempt);
        continue;
      }
      throw err;
    }
  }
}

async function readFileHeader(fullPath, sizeBytes, maxBytes = HEADER_READ_BYTES) {
  const len = Math.min(maxBytes, sizeBytes);
  if (len <= 0) return Buffer.alloc(0);
  const handle = await fs.open(fullPath, "r");
  try {
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await handle.read(buf, 0, len, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function computeSha256(fullPath) {
  const buf = await fs.readFile(fullPath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function collectFiles(targetPath, out = []) {
  const stat = await fs.lstat(targetPath);
  if (stat.isSymbolicLink()) return out;
  if (stat.isFile()) {
    if (isHiddenOrTempName(path.basename(targetPath))) return out;
    out.push({ fullPath: targetPath, sizeBytes: stat.size });
    return out;
  }
  const entries = await fs.readdir(targetPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    if (ent.name.startsWith(".")) continue;
    const full = path.join(targetPath, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      await collectFiles(full, out);
      continue;
    }
    if (/\.tmp(\.|$)/i.test(ent.name)) continue;
    if (!ent.isFile()) continue;
    out.push({ fullPath: full, sizeBytes: (await fs.stat(full)).size });
  }
  return out;
}

function checkCommand(cmd, args) {
  try {
    execFileSync(cmd, args, {
      stdio: "ignore",
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export function hasFfmpegLibwebp() {
  try {
    const out = execFileSync("ffmpeg", ["-hide_banner", "-encoders"], {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return /\blibwebp\b/.test(out);
  } catch {
    return false;
  }
}

function detectPythonWithPillow() {
  const candidates = IS_WINDOWS
    ? [
        { cmd: "python", prefixArgs: [] },
        { cmd: "py", prefixArgs: ["-3"] },
        { cmd: "python3", prefixArgs: [] },
      ]
    : [
        { cmd: "python3", prefixArgs: [] },
        { cmd: "python", prefixArgs: [] },
      ];
  const probeArgs = [
    "-c",
    "import PIL; from PIL import Image, ImageOps, features; assert features.check('webp')",
  ];
  for (const spec of candidates) {
    if (checkCommand(spec.cmd, [...spec.prefixArgs, ...probeArgs])) {
      return spec;
    }
  }
  return null;
}

async function convertWithFfmpegAsync(src, dst, maxSize, quality, method) {
  const filter = `scale='min(${maxSize},iw)':'min(${maxSize},ih)':force_original_aspect_ratio=decrease`;
  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-i",
      src,
      "-vf",
      filter,
      "-c:v",
      "libwebp",
      "-quality",
      String(quality),
      "-compression_level",
      String(method),
      "-f",
      "webp",
      dst,
    ],
    {
      timeout: FFMPEG_TIMEOUT_MS,
      windowsHide: true,
    }
  );
}

function runPillowBatch(pythonSpec, jobs, opts, onChildChange) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (onChildChange) onChildChange(null);
      fn(value);
    };

    const child = spawn(pythonSpec.cmd, [...pythonSpec.prefixArgs, "-c", PILLOW_BATCH_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
    });
    if (onChildChange) onChildChange(child);

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore kill errors
      }
      finish(reject, new Error(`Pillow 批量编码超时（>${PILLOW_BATCH_TIMEOUT_MS / 1000}s）`));
    }, PILLOW_BATCH_TIMEOUT_MS);

    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (err) => finish(reject, err));
    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (code !== 0) {
        finish(reject, new Error(stderr || `Pillow 批量进程异常退出 (code=${code})`));
        return;
      }
      try {
        finish(resolve, JSON.parse(stdout));
      } catch (err) {
        finish(
          reject,
          new Error(`解析 Pillow 输出失败: ${err?.message || err}${stderr ? ` | ${stderr}` : ""}`)
        );
      }
    });
    const payload = JSON.stringify({
      maxSize: opts.maxSize,
      quality: opts.quality,
      method: opts.method,
      concurrency: opts.concurrency,
      jobs: jobs.map((j) => ({ index: j.index, src: j.src, tmpOut: j.tmpOut })),
    });
    child.stdin.end(payload, "utf8");
  });
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (true) {
        const i = cursor;
        cursor += 1;
        if (i >= items.length) break;
        results[i] = await worker(items[i], i);
      }
    })
  );
  return results;
}

export async function runOptimizeImages(options = {}) {
  const startedAt = Date.now();
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const log = (msg) => stdout.write(`${msg}\n`);
  const logErr = (msg) => stderr.write(`${msg}\n`);

  const opts = options.opts ?? parseArgs(options.argv ?? []);
  if (opts.help) {
    stdout.write(HELP_TEXT);
    return { ok: true, exitCode: 0, help: true };
  }

  const repoRoot = path.resolve(options.repoRoot || opts.repo || DEFAULT_REPO_ROOT);
  const manifestPath = path.join(repoRoot, "manifest.json");
  const backupRoot = path.join(repoRoot, ".originals-backup");

  let realRepoRoot;
  try {
    realRepoRoot = await fs.realpath(repoRoot);
  } catch (err) {
    logErr(`[optimize-images] 无法访问仓库根目录 ${repoRoot}: ${err?.message || err}`);
    return { ok: false, exitCode: 1, error: err?.message || String(err) };
  }

  const resolvedTarget = path.resolve(realRepoRoot, opts.target);
  if (!isInsideRoot(realRepoRoot, resolvedTarget, true)) {
    logErr(
      `[optimize-images] --target 越界：目标路径必须位于仓库目录内（收到: ${opts.target} -> ${resolvedTarget}）`
    );
    return { ok: false, exitCode: 1, error: "target out of bounds" };
  }

  let realTarget;
  let targetLstat;
  try {
    targetLstat = await fs.lstat(resolvedTarget);
    realTarget = await fs.realpath(resolvedTarget);
  } catch (err) {
    logErr(`[optimize-images] 无法访问目标路径 ${resolvedTarget}: ${err?.message || err}`);
    return { ok: false, exitCode: 1, error: err?.message || String(err) };
  }

  if (!isInsideRoot(realRepoRoot, realTarget, true)) {
    logErr(
      `[optimize-images] --target 越界（符号链接真实路径位于仓库外）：${opts.target} -> ${realTarget}`
    );
    return { ok: false, exitCode: 1, error: "target symlink out of bounds" };
  }

  let allFiles;
  try {
    allFiles = targetLstat.isSymbolicLink() ? [] : await collectFiles(realTarget);
  } catch (err) {
    logErr(`[optimize-images] 扫描目标路径失败 ${realTarget}: ${err?.message || err}`);
    return { ok: false, exitCode: 1, error: err?.message || String(err) };
  }

  const relTarget = path.relative(realRepoRoot, realTarget);
  const pythonSpec = detectPythonWithPillow();
  const hasPillow = Boolean(pythonSpec);
  const hasFfmpeg = hasFfmpegLibwebp();

  let selectedEncoder = "none";
  if (opts.encoder === "pillow") {
    selectedEncoder = hasPillow ? "pillow" : "none";
  } else if (opts.encoder === "ffmpeg") {
    selectedEncoder = hasFfmpeg ? "ffmpeg" : "none";
  } else {
    selectedEncoder = hasPillow ? "pillow" : hasFfmpeg ? "ffmpeg" : "none";
  }

  if (!opts.dryRun && !opts.replace) {
    log("[optimize-images] 提示：未指定 --replace，默认以预览模式（--dry-run）运行。");
    opts.dryRun = true;
  }

  if (!opts.dryRun && selectedEncoder === "none") {
    logErr(
      opts.encoder === "pillow"
        ? "[optimize-images] 未检测到支持 WebP 的 Python Pillow，请安装 Pillow 或改用 --encoder=ffmpeg。"
        : opts.encoder === "ffmpeg"
          ? "[optimize-images] 未检测到支持 libwebp 的 ffmpeg，请安装带 libwebp 的 ffmpeg 或改用 --encoder=pillow。"
          : "[optimize-images] 未检测到支持 WebP 的 Python Pillow 或带 libwebp 的 ffmpeg，无法执行 WebP 转换。"
    );
    return { ok: false, exitCode: 1, error: "no webp encoder available" };
  }

  const candidates = [];
  const skippedWebpKeys = new Map();
  let skippedGif = 0;
  let skippedAnimated = 0;
  let skippedAlreadyOptimized = 0;
  let skippedOther = 0;
  let totalAlreadyOptimizedBytes = 0;

  for (const f of allFiles) {
    const ext = path.extname(f.fullPath).toLowerCase();
    if (ext === ".gif") {
      skippedGif += 1;
      continue;
    }
    if (!SUPPORTED_EXTS.has(ext)) {
      skippedOther += 1;
      continue;
    }
    if (f.sizeBytes === 0) {
      logErr(`  ⚠ 跳过空文件: ${toPosix(path.relative(realRepoRoot, f.fullPath))}`);
      skippedOther += 1;
      continue;
    }
    if (ext === ".png" || ext === ".webp") {
      let head;
      try {
        head = await readFileHeader(f.fullPath, f.sizeBytes);
      } catch (err) {
        logErr(
          `  ⚠ 跳过无法读取的文件 ${toPosix(path.relative(realRepoRoot, f.fullPath))}: ${err?.message || err}`
        );
        skippedOther += 1;
        continue;
      }
      if (isAnimatedImageBuffer(head)) {
        skippedAnimated += 1;
        if (ext === ".webp") {
          skippedWebpKeys.set(
            path.resolve(f.fullPath).toLowerCase(),
            toPosix(path.relative(realRepoRoot, f.fullPath))
          );
        }
        continue;
      }
      if (ext === ".webp" && !opts.reencodeWebp) {
        const dims = parseWebpDimensions(head);
        if (dims && Math.max(dims.width, dims.height) <= opts.maxSize && f.sizeBytes <= MAX_IMAGE_BYTES) {
          skippedAlreadyOptimized += 1;
          totalAlreadyOptimizedBytes += f.sizeBytes;
          skippedWebpKeys.set(
            path.resolve(f.fullPath).toLowerCase(),
            toPosix(path.relative(realRepoRoot, f.fullPath))
          );
          continue;
        }
      }
    }
    candidates.push(f);
  }

  const totalBefore = candidates.reduce((s, f) => s + f.sizeBytes, 0) + totalAlreadyOptimizedBytes;
  const encoderLabel =
    selectedEncoder === "pillow"
      ? `pillow (${opts.concurrency} 线程批量, method=${opts.method})`
      : selectedEncoder === "ffmpeg"
        ? `ffmpeg (${Math.min(4, opts.concurrency)} 并发, level=${opts.method})`
        : "none";

  log(
    `[optimize-images] 目标: ${toPosix(relTarget || ".")} | 上限: ${opts.maxSize}px | 质量: ${opts.quality} | 模式: ${opts.dryRun ? "DRY-RUN" : "REPLACE"} | 编码器: ${encoderLabel}`
  );
  log(
    `  候选图片: ${candidates.length} 张（总体积 ${formatBytes(totalBefore)}）| 跳过 GIF: ${skippedGif} | 跳过动图(WebP/APNG): ${skippedAnimated} | 跳过已优化: ${skippedAlreadyOptimized} | 跳过其他: ${skippedOther}`
  );

  if (opts.dryRun) {
    for (const f of candidates.slice(0, 15)) {
      const rel = toPosix(path.relative(realRepoRoot, f.fullPath));
      log(`  - ${rel} (${formatBytes(f.sizeBytes)})`);
    }
    if (candidates.length > 15) {
      log(`  ... 还有 ${candidates.length - 15} 张`);
    }
    return {
      ok: true,
      exitCode: 0,
      dryRun: true,
      candidates: candidates.length,
      skippedGif,
      skippedAnimated,
      skippedAlreadyOptimized,
      skippedOther,
      converted: 0,
      keptOriginal: 0,
      manifestUpdated: 0,
      failed: 0,
      totalBefore,
      totalAfter: totalBefore,
    };
  }

  if (candidates.length === 0) {
    log("  无可转换图片，已跳过。");
    return {
      ok: true,
      exitCode: 0,
      dryRun: false,
      candidates: 0,
      skippedGif,
      skippedAnimated,
      skippedAlreadyOptimized,
      skippedOther,
      converted: 0,
      keptOriginal: 0,
      manifestUpdated: 0,
      failed: 0,
      totalBefore,
      totalAfter: totalAlreadyOptimizedBytes,
    };
  }

  const stamp = `${process.pid}.${Date.now()}`;
  const jobs = await Promise.all(
    candidates.map(async (f, index) => {
      const relOld = toPosix(path.relative(realRepoRoot, f.fullPath));
      const parsed = path.parse(f.fullPath);
      const dstPath = path.join(parsed.dir, `${parsed.name}.webp`);
      const relNew = toPosix(path.relative(realRepoRoot, dstPath));
      let isSameFile = normComparePath(f.fullPath) === normComparePath(dstPath);
      if (!isSameFile) {
        try {
          const [srcStat, dstStat] = await Promise.all([fs.stat(f.fullPath), fs.stat(dstPath)]);
          if (
            srcStat.ino !== 0 &&
            dstStat.ino !== 0 &&
            srcStat.dev === dstStat.dev &&
            srcStat.ino === dstStat.ino
          ) {
            isSameFile = true;
          }
        } catch {
          // dstPath does not exist
        }
      }
      const tmpOut = path.join(parsed.dir, `.${parsed.name}.${stamp}.${index}.webp.tmp`);
      return {
        index,
        src: f.fullPath,
        sizeBytes: f.sizeBytes,
        relOld,
        dstPath,
        relNew,
        isSameFile,
        tmpOut,
        ok: false,
        skipped: null,
        error: null,
      };
    })
  );

  // 检测不同源文件映射到同一目标 .webp 路径的冲突（全平台按小写键检测以防跨平台冲突）
  const dstGroups = new Map();
  for (const job of jobs) {
    const key = path.resolve(job.dstPath).toLowerCase();
    if (!dstGroups.has(key)) dstGroups.set(key, []);
    dstGroups.get(key).push(job);
  }
  const dstCollisions = [];
  for (const [key, group] of dstGroups.entries()) {
    if (group.length > 1) {
      dstCollisions.push(group.map((j) => j.relOld).concat(`-> ${group[0].relNew}`));
    } else if (!group[0].isSameFile && skippedWebpKeys.has(key)) {
      dstCollisions.push([group[0].relOld, skippedWebpKeys.get(key), `-> ${group[0].relNew}`]);
    }
  }
  if (dstCollisions.length > 0) {
    logErr(
      `[optimize-images] 检测到 ${dstCollisions.length} 组输出路径冲突（多个源文件映射到同一 .webp 目标），已中止以防静默覆盖：`
    );
    for (const items of dstCollisions) {
      const target = items[items.length - 1];
      const sources = items.slice(0, -1);
      logErr(`  ✗ ${sources.join(" + ")} ${target}`);
    }
    return {
      ok: false,
      exitCode: 1,
      error: "output path collision",
      collisions: dstCollisions,
    };
  }

  let activeChild = null;
  const activeTmpPaths = new Set(jobs.map((j) => j.tmpOut));
  let interrupted = false;

  const killActiveChild = () => {
    if (activeChild) {
      try {
        activeChild.kill();
      } catch {
        // ignore kill errors
      }
      activeChild = null;
    }
  };

  const cleanupTmpFiles = async () => {
    const paths = [...activeTmpPaths];
    activeTmpPaths.clear();
    await Promise.allSettled(paths.map((p) => fs.unlink(p).catch(() => {})));
  };

  const handleSignal = (signal, exitCode) => {
    if (interrupted) return;
    interrupted = true;
    killActiveChild();
    logErr(`\n[optimize-images] 收到 ${signal}，正在清理临时文件并退出...`);
    cleanupTmpFiles().finally(() => {
      process.exit(exitCode);
    });
  };
  const onSigInt = () => handleSignal("SIGINT", 130);
  const onSigTerm = () => handleSignal("SIGTERM", 143);
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  let totalAfter = totalAlreadyOptimizedBytes;
  let converted = 0;
  let keptOriginal = 0;
  let manifestUpdated = 0;
  let failed = 0;
  const convertedRecords = [];

  try {
    // 1. 批量并行编码到隐藏临时文件
    if (selectedEncoder === "pillow") {
      try {
        const batchResults = await runPillowBatch(pythonSpec, jobs, opts, (child) => {
          activeChild = child;
        });
        const byIndex = new Map(batchResults.map((r) => [r.index, r]));
        for (const job of jobs) {
          const res = byIndex.get(job.index);
          if (res?.ok && res?.skipped === "animated") {
            job.ok = true;
            job.skipped = "animated";
          } else if (res?.ok) {
            job.ok = true;
          } else {
            job.error = res?.error || "Pillow 未返回结果";
          }
        }
      } catch (err) {
        if (!hasFfmpeg || opts.encoder === "pillow") {
          throw err;
        }
        logErr(
          `  ⚠ Pillow 批量通道失败（${err?.message || err}），自动回退到 ffmpeg 并发编码...`
        );
        for (const job of jobs) {
          job.ok = false;
          job.error = err?.message || String(err);
        }
      }

      const failedJobs = jobs.filter((j) => !j.ok);
      if (failedJobs.length > 0 && hasFfmpeg && opts.encoder !== "pillow") {
        await runPool(failedJobs, Math.min(4, opts.concurrency), async (job) => {
          try {
            await convertWithFfmpegAsync(
              job.src,
              job.tmpOut,
              opts.maxSize,
              opts.quality,
              opts.method
            );
            job.ok = true;
            job.error = null;
          } catch (err) {
            job.error = `Pillow & ffmpeg 均失败: ${err?.message || err}`;
          }
        });
      }
    } else {
      await runPool(jobs, Math.min(4, opts.concurrency), async (job) => {
        try {
          await convertWithFfmpegAsync(job.src, job.tmpOut, opts.maxSize, opts.quality, opts.method);
          job.ok = true;
        } catch (err) {
          job.error = err?.message || String(err);
        }
      });
    }

    // 2. 原子替换与不覆盖原图备份
    for (const job of jobs) {
      if (job.skipped === "animated") {
        await fs.unlink(job.tmpOut).catch(() => {});
        activeTmpPaths.delete(job.tmpOut);
        totalAfter += job.sizeBytes;
        skippedAnimated += 1;
        continue;
      }

      if (!job.ok) {
        await fs.unlink(job.tmpOut).catch(() => {});
        activeTmpPaths.delete(job.tmpOut);
        totalAfter += job.sizeBytes;
        failed += 1;
        logErr(`  ✗ 转换失败 ${job.relOld}: ${job.error}`);
        continue;
      }

      try {
        const outStat = await fs.stat(job.tmpOut);
        if (job.isSameFile && outStat.size >= job.sizeBytes) {
          await fs.unlink(job.tmpOut).catch(() => {});
          activeTmpPaths.delete(job.tmpOut);
          totalAfter += job.sizeBytes;
          keptOriginal += 1;
          continue;
        }

        if (!opts.noBackup) {
          const backupPath = path.join(backupRoot, job.relOld);
          await fs.mkdir(path.dirname(backupPath), { recursive: true });
          try {
            await fs.copyFile(job.src, backupPath, fsConstants.COPYFILE_EXCL);
          } catch (err) {
            if (err?.code !== "EEXIST") throw err;
          }
        }

        await renameWithRetry(job.tmpOut, job.dstPath);
        activeTmpPaths.delete(job.tmpOut);
        if (!job.isSameFile) {
          await unlinkWithRetry(job.src);
        }

        totalAfter += outStat.size;
        converted += 1;
        convertedRecords.push({
          relOld: job.relOld,
          relNew: job.relNew,
          sizeBytes: outStat.size,
          sha256: await computeSha256(job.dstPath),
        });
      } catch (err) {
        await fs.unlink(job.tmpOut).catch(() => {});
        activeTmpPaths.delete(job.tmpOut);
        totalAfter += job.sizeBytes;
        failed += 1;
        logErr(`  ✗ 落盘失败 ${job.relOld}: ${err?.message || err}`);
      }
    }

    // 3. 编码结束后新鲜读取 manifest.json 并原子写回
    if (convertedRecords.length > 0) {
      let manifest = null;
      try {
        const raw = (await fs.readFile(manifestPath, "utf8")).replace(/^\uFEFF/, "");
        manifest = JSON.parse(raw);
      } catch {
        manifest = null;
      }

      if (manifest && Array.isArray(manifest.emojis)) {
        const manifestByExactRel = new Map();
        const manifestByLowerRel = new Map();
        for (const e of manifest.emojis) {
          if (e && typeof e.file === "string") {
            const norm = toPosix(e.file.trim()).replace(/^\.\//, "");
            manifestByExactRel.set(norm, e);
            manifestByLowerRel.set(norm.toLowerCase(), e);
          }
        }
        for (const rec of convertedRecords) {
          const entry =
            manifestByExactRel.get(rec.relOld) ||
            manifestByLowerRel.get(rec.relOld.toLowerCase());
          if (entry) {
            entry.file = rec.relNew;
            entry.sizeBytes = rec.sizeBytes;
            entry.sha256 = rec.sha256;
            manifestUpdated += 1;
          }
        }
        if (manifestUpdated > 0) {
          const tmpManifest = `${manifestPath}.${process.pid}.${Date.now()}.tmp`;
          let renamed = false;
          try {
            await fs.writeFile(tmpManifest, JSON.stringify(manifest, null, 2) + "\n", "utf8");
            await renameWithRetry(tmpManifest, manifestPath);
            renamed = true;
          } finally {
            if (!renamed) {
              await fs.unlink(tmpManifest).catch(() => {});
            }
          }
        }
      }
    }
  } finally {
    process.removeListener("SIGINT", onSigInt);
    process.removeListener("SIGTERM", onSigTerm);
    killActiveChild();
    await cleanupTmpFiles();
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  const saved = totalBefore - totalAfter;
  const pct = totalBefore > 0 ? ((saved / totalBefore) * 100).toFixed(1) : "0.0";
  log(
    `  完成：转换 ${converted} 张 | 保持原图 ${keptOriginal} 张 | 跳过动图 ${skippedAnimated} 张 | 跳过已优化 ${skippedAlreadyOptimized} 张 | 失败 ${failed} 张 | 更新清单 ${manifestUpdated} 条 | 体积 ${formatBytes(totalBefore)} -> ${formatBytes(totalAfter)}（节省 ${formatBytes(saved)} / ${pct}%）| 耗时 ${elapsedSec}s`
  );

  return {
    ok: failed === 0,
    exitCode: failed > 0 ? 1 : 0,
    dryRun: false,
    candidates: candidates.length,
    skippedGif,
    skippedAnimated,
    skippedAlreadyOptimized,
    skippedOther,
    converted,
    keptOriginal,
    manifestUpdated,
    failed,
    totalBefore,
    totalAfter,
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runOptimizeImages({ argv: process.argv.slice(2) })
    .then((result) => {
      if (result.exitCode !== 0) process.exit(result.exitCode);
    })
    .catch((err) => {
      console.error("[optimize-images] 执行失败:", err?.message || err);
      process.exit(1);
    });
}

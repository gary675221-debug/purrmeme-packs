import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MANIFEST_PATH = path.join(REPO_ROOT, "manifest.json");
const BACKUP_ROOT = path.join(REPO_ROOT, ".originals-backup");
const SUPPORTED_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const SKIP_DIRS = new Set([".git", "node_modules", "scripts", ".originals-backup"]);
const IS_WINDOWS = process.platform === "win32";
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

function parseArgs(argv) {
  const opts = {
    target: "packs",
    maxSize: 400,
    quality: 82,
    method: 4,
    concurrency: DEFAULT_CONCURRENCY,
    encoder: "auto",
    dryRun: false,
    replace: false,
    noBackup: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--target" && argv[i + 1]) {
      opts.target = argv[++i];
    } else if (a.startsWith("--target=")) {
      opts.target = a.slice("--target=".length);
    } else if (a === "--max-size" && argv[i + 1]) {
      opts.maxSize = Math.max(64, Number(argv[++i]) || 400);
    } else if (a.startsWith("--max-size=")) {
      opts.maxSize = Math.max(64, Number(a.slice("--max-size=".length)) || 400);
    } else if (a === "--quality" && argv[i + 1]) {
      opts.quality = Math.min(100, Math.max(1, Number(argv[++i]) || 82));
    } else if (a.startsWith("--quality=")) {
      opts.quality = Math.min(100, Math.max(1, Number(a.slice("--quality=".length)) || 82));
    } else if (a === "--method" && argv[i + 1]) {
      const m = Number(argv[++i]);
      opts.method = Number.isFinite(m) ? Math.min(6, Math.max(0, Math.round(m))) : 4;
    } else if (a.startsWith("--method=")) {
      const m = Number(a.slice("--method=".length));
      opts.method = Number.isFinite(m) ? Math.min(6, Math.max(0, Math.round(m))) : 4;
    } else if ((a === "--concurrency" || a === "-j") && argv[i + 1]) {
      opts.concurrency = Math.min(16, Math.max(1, Number(argv[++i]) || DEFAULT_CONCURRENCY));
    } else if (a.startsWith("--concurrency=")) {
      opts.concurrency = Math.min(
        16,
        Math.max(1, Number(a.slice("--concurrency=".length)) || DEFAULT_CONCURRENCY)
      );
    } else if (a === "--encoder" && argv[i + 1]) {
      opts.encoder = String(argv[++i]).toLowerCase();
    } else if (a.startsWith("--encoder=")) {
      opts.encoder = a.slice("--encoder=".length).toLowerCase();
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    } else if (a === "--replace") {
      opts.replace = true;
    } else if (a === "--no-backup") {
      opts.noBackup = true;
    }
  }
  if (!["auto", "pillow", "ffmpeg"].includes(opts.encoder)) {
    opts.encoder = "auto";
  }
  return opts;
}

function toPosix(p) {
  return p.replace(/\\/g, "/");
}

function normComparePath(p) {
  const resolved = path.resolve(p);
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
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

async function computeSha256(fullPath) {
  const buf = await fs.readFile(fullPath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function collectFiles(targetPath, out = []) {
  const stat = await fs.stat(targetPath);
  if (stat.isFile()) {
    out.push({ fullPath: targetPath, sizeBytes: stat.size });
    return out;
  }
  const entries = await fs.readdir(targetPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    const full = path.join(targetPath, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
      await collectFiles(full, out);
      continue;
    }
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
      dst,
    ],
    {
      timeout: FFMPEG_TIMEOUT_MS,
      windowsHide: true,
    }
  );
}

function runPillowBatch(pythonSpec, jobs, opts) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const child = spawn(pythonSpec.cmd, [...pythonSpec.prefixArgs, "-c", PILLOW_BATCH_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
    });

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

async function main() {
  const startedAt = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  const resolvedTarget = path.resolve(REPO_ROOT, opts.target);
  const relTarget = path.relative(REPO_ROOT, resolvedTarget);
  if (
    relTarget === ".." ||
    relTarget.startsWith(`..${path.sep}`) ||
    relTarget.startsWith("../") ||
    path.isAbsolute(relTarget)
  ) {
    console.error(
      `[optimize-images] --target 越界：目标路径必须位于仓库目录内（收到: ${opts.target} -> ${resolvedTarget}）`
    );
    process.exit(1);
  }

  let allFiles;
  try {
    allFiles = await collectFiles(resolvedTarget);
  } catch (err) {
    console.error(`[optimize-images] 无法访问目标路径 ${resolvedTarget}: ${err?.message || err}`);
    process.exit(1);
  }

  const pythonSpec = detectPythonWithPillow();
  const hasPillow = Boolean(pythonSpec);
  const hasFfmpeg = checkCommand("ffmpeg", ["-version"]);

  let selectedEncoder = "none";
  if (opts.encoder === "pillow") {
    selectedEncoder = hasPillow ? "pillow" : "none";
  } else if (opts.encoder === "ffmpeg") {
    selectedEncoder = hasFfmpeg ? "ffmpeg" : "none";
  } else {
    // 默认优先多线程 Python Pillow（批量百图 ~4s），不可用时回退 ffmpeg
    selectedEncoder = hasPillow ? "pillow" : hasFfmpeg ? "ffmpeg" : "none";
  }

  if (!opts.dryRun && !opts.replace) {
    console.log("[optimize-images] 提示：未指定 --replace，默认以预览模式（--dry-run）运行。");
    opts.dryRun = true;
  }

  if (!opts.dryRun && selectedEncoder === "none") {
    console.error(
      opts.encoder === "pillow"
        ? "[optimize-images] 未检测到支持 WebP 的 Python Pillow，请安装 Pillow 或改用 --encoder=ffmpeg。"
        : opts.encoder === "ffmpeg"
          ? "[optimize-images] 未检测到 ffmpeg，请安装 ffmpeg 或改用 --encoder=pillow。"
          : "[optimize-images] 未检测到 Python Pillow 或 ffmpeg，无法执行 WebP 转换。"
    );
    process.exit(1);
  }

  const candidates = [];
  let skippedGif = 0;
  let skippedOther = 0;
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
    candidates.push(f);
  }

  const totalBefore = candidates.reduce((s, f) => s + f.sizeBytes, 0);
  const encoderLabel =
    selectedEncoder === "pillow"
      ? `pillow (${opts.concurrency} 线程批量, method=${opts.method})`
      : selectedEncoder === "ffmpeg"
        ? `ffmpeg (${Math.min(4, opts.concurrency)} 并发, level=${opts.method})`
        : "none";

  console.log(
    `[optimize-images] 目标: ${toPosix(relTarget || ".")} | 上限: ${opts.maxSize}px | 质量: ${opts.quality} | 模式: ${opts.dryRun ? "DRY-RUN" : "REPLACE"} | 编码器: ${encoderLabel}`
  );
  console.log(
    `  候选图片: ${candidates.length} 张（总体积 ${formatBytes(totalBefore)}）| 跳过 GIF: ${skippedGif} | 跳过其他: ${skippedOther}`
  );

  if (opts.dryRun) {
    for (const f of candidates.slice(0, 15)) {
      const rel = toPosix(path.relative(REPO_ROOT, f.fullPath));
      console.log(`  - ${rel} (${formatBytes(f.sizeBytes)})`);
    }
    if (candidates.length > 15) {
      console.log(`  ... 还有 ${candidates.length - 15} 张`);
    }
    return;
  }

  if (candidates.length === 0) {
    console.log("  无可转换图片，已跳过。");
    return;
  }

  let manifest = null;
  const manifestByExactRel = new Map();
  const manifestByLowerRel = new Map();
  try {
    const raw = (await fs.readFile(MANIFEST_PATH, "utf8")).replace(/^\uFEFF/, "");
    manifest = JSON.parse(raw);
    if (Array.isArray(manifest.emojis)) {
      for (const e of manifest.emojis) {
        if (e && typeof e.file === "string") {
          const norm = toPosix(e.file.trim()).replace(/^\.\//, "");
          manifestByExactRel.set(norm, e);
          manifestByLowerRel.set(norm.toLowerCase(), e);
        }
      }
    }
  } catch {
    manifest = null;
  }

  const stamp = `${process.pid}.${Date.now()}`;
  const jobs = candidates.map((f, index) => {
    const relOld = toPosix(path.relative(REPO_ROOT, f.fullPath));
    const parsed = path.parse(f.fullPath);
    const dstPath = path.join(parsed.dir, `${parsed.name}.webp`);
    const relNew = toPosix(path.relative(REPO_ROOT, dstPath));
    const isSameFile = normComparePath(f.fullPath) === normComparePath(dstPath);
    const tmpOut = `${dstPath}.${stamp}.${index}.tmp.webp`;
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
      error: null,
    };
  });

  // 检测不同源文件映射到同一目标 .webp 路径的冲突（如 foo.png 与 foo.webp 同目录共存）
  const dstGroups = new Map();
  for (const job of jobs) {
    const key = normComparePath(job.dstPath);
    if (!dstGroups.has(key)) dstGroups.set(key, []);
    dstGroups.get(key).push(job);
  }
  const dstCollisions = [...dstGroups.values()].filter((group) => group.length > 1);
  if (dstCollisions.length > 0) {
    console.error(
      `[optimize-images] 检测到 ${dstCollisions.length} 组输出路径冲突（多个源文件映射到同一 .webp 目标），已中止以防静默覆盖：`
    );
    for (const group of dstCollisions) {
      console.error(`  ✗ ${group.map((j) => j.relOld).join(" + ")} -> ${group[0].relNew}`);
    }
    process.exit(1);
  }

  // 1. 批量并行编码到临时文件
  if (selectedEncoder === "pillow") {
    try {
      const batchResults = await runPillowBatch(pythonSpec, jobs, opts);
      const byIndex = new Map(batchResults.map((r) => [r.index, r]));
      for (const job of jobs) {
        const res = byIndex.get(job.index);
        if (res?.ok) {
          job.ok = true;
        } else {
          job.error = res?.error || "Pillow 未返回结果";
        }
      }
    } catch (err) {
      if (!hasFfmpeg || opts.encoder === "pillow") {
        throw err;
      }
      console.warn(
        `  ⚠ Pillow 批量通道失败（${err?.message || err}），自动回退到 ffmpeg 并发编码...`
      );
      for (const job of jobs) {
        job.ok = false;
        job.error = err?.message || String(err);
      }
    }

    // 针对个别 Pillow 失败的图片，如有 ffmpeg 则自动单项回退
    const failedJobs = jobs.filter((j) => !j.ok);
    if (failedJobs.length > 0 && hasFfmpeg && opts.encoder !== "pillow") {
      await runPool(failedJobs, Math.min(4, opts.concurrency), async (job) => {
        try {
          await convertWithFfmpegAsync(job.src, job.tmpOut, opts.maxSize, opts.quality, opts.method);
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

  // 2. 原子替换、原图备份与 manifest 更新
  let totalAfter = 0;
  let converted = 0;
  let keptOriginal = 0;
  let manifestUpdated = 0;
  let failed = 0;

  for (const job of jobs) {
    if (!job.ok) {
      await fs.unlink(job.tmpOut).catch(() => {});
      totalAfter += job.sizeBytes;
      failed += 1;
      console.error(`  ✗ 转换失败 ${job.relOld}: ${job.error}`);
      continue;
    }

    try {
      const outStat = await fs.stat(job.tmpOut);
      if (job.isSameFile && outStat.size >= job.sizeBytes) {
        await fs.unlink(job.tmpOut).catch(() => {});
        totalAfter += job.sizeBytes;
        keptOriginal += 1;
        continue;
      }

      if (!opts.noBackup) {
        const backupPath = path.join(BACKUP_ROOT, job.relOld);
        await fs.mkdir(path.dirname(backupPath), { recursive: true });
        await fs.copyFile(job.src, backupPath);
      }

      await renameWithRetry(job.tmpOut, job.dstPath);
      if (!job.isSameFile) {
        await fs.unlink(job.src);
      }

      totalAfter += outStat.size;
      converted += 1;

      const entry =
        manifestByExactRel.get(job.relOld) || manifestByLowerRel.get(job.relOld.toLowerCase());
      if (entry) {
        entry.file = job.relNew;
        entry.sizeBytes = outStat.size;
        entry.sha256 = await computeSha256(job.dstPath);
        manifestUpdated += 1;
      }
    } catch (err) {
      await fs.unlink(job.tmpOut).catch(() => {});
      totalAfter += job.sizeBytes;
      failed += 1;
      console.error(`  ✗ 落盘失败 ${job.relOld}: ${err?.message || err}`);
    }
  }

  if (manifest && manifestUpdated > 0) {
    const tmpManifest = `${MANIFEST_PATH}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpManifest, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    await renameWithRetry(tmpManifest, MANIFEST_PATH);
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  const saved = totalBefore - totalAfter;
  const pct = totalBefore > 0 ? ((saved / totalBefore) * 100).toFixed(1) : "0.0";
  console.log(
    `  完成：转换 ${converted} 张 | 保持原图 ${keptOriginal} 张 | 失败 ${failed} 张 | 更新清单 ${manifestUpdated} 条 | 体积 ${formatBytes(totalBefore)} -> ${formatBytes(totalAfter)}（节省 ${formatBytes(saved)} / ${pct}%）| 耗时 ${elapsedSec}s`
  );
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("[optimize-images] 执行失败:", err?.message || err);
  process.exit(1);
});

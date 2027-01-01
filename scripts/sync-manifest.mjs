import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");
const MAX_IMAGE_BYTES = 720 * 1024; // 720 KiB，确保 Base64 Data URI < 1 MiB
const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);
const SKIP_DIRS = new Set([".git", "node_modules", "scripts", ".originals-backup"]);

const HELP_TEXT = `用法: node scripts/sync-manifest.mjs [选项]
选项:
  --write        扫描新图并更新 manifest.json（与 --check 互斥）
  --check        仅校验完整性（默认模式，与 --write 互斥）
  --strict       严格模式（重复哈希也会导致失败）
  --repo <dir>   指定仓库根目录（默认: 脚本所在仓库根目录）
  -h, --help     显示帮助信息
`;

export function makeSafeId(raw, fallback = "emoji") {
  const base = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || fallback;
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

export function parseSyncArgs(argv = []) {
  const opts = {
    writeMode: false,
    checkMode: false,
    strictMode: false,
    repo: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "--write") {
      opts.writeMode = true;
    } else if (a === "--check") {
      opts.checkMode = true;
    } else if (a === "--strict") {
      opts.strictMode = true;
    } else if (a === "--repo") {
      opts.repo = takeFlagValue(argv, i, a);
      i += 1;
    } else if (a.startsWith("--repo=")) {
      const value = a.slice("--repo=".length);
      if (!value) throw new Error("--repo 缺少参数值");
      opts.repo = value;
    } else {
      throw new Error(`未知参数: ${a}`);
    }
  }
  if (opts.writeMode && opts.checkMode) {
    throw new Error("不能同时指定 --write 和 --check");
  }
  return opts;
}

function toPosix(p) {
  return p.replace(/\\/g, "/");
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

function cleanLabel(filePath) {
  const stem = path.parse(filePath).name;
  return stem.replace(/[_-]+/g, " ").trim() || stem;
}

function inferPack(relPosix) {
  const parts = relPosix.split("/").filter(Boolean);
  if (parts.length <= 1) return "default";
  if (parts[0].toLowerCase() === "packs" && parts.length >= 3) return parts[1];
  return parts[0];
}

async function computeSha256(fullPath) {
  const buf = await fs.readFile(fullPath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function scanImages(repoRoot, dir, out = []) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    if (ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      await scanImages(repoRoot, full, out);
      continue;
    }
    if (/\.tmp(\.|$)/i.test(ent.name)) continue;
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) continue;
    const relPosix = toPosix(path.relative(repoRoot, full));
    const stat = await fs.stat(full);
    const sha256 = await computeSha256(full);
    out.push({ relPosix, fullPath: full, sizeBytes: stat.size, sha256 });
  }
  return out;
}

export async function runSyncManifest(options = {}) {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const log = (msg) => stdout.write(`${msg}\n`);
  const logWarn = (msg) => stderr.write(`${msg}\n`);

  const parsed = options.argv ? parseSyncArgs(options.argv) : null;
  if (parsed?.help) {
    stdout.write(HELP_TEXT);
    return { ok: true, exitCode: 0, help: true };
  }

  const writeMode = options.writeMode ?? parsed?.writeMode ?? false;
  const strictMode = options.strictMode ?? parsed?.strictMode ?? false;
  if (writeMode && options.checkMode) {
    throw new Error("不能同时指定 --write 和 --check");
  }

  const repoRoot = path.resolve(options.repoRoot || parsed?.repo || DEFAULT_REPO_ROOT);
  const manifestPath = path.join(repoRoot, "manifest.json");

  const rawManifest = (await fs.readFile(manifestPath, "utf8")).replace(/^\uFEFF/, "");
  const manifest = JSON.parse(rawManifest);
  const packs = Array.isArray(manifest.packs) ? manifest.packs : [];
  const emojis = Array.isArray(manifest.emojis) ? manifest.emojis : [];

  const diskFiles = await scanImages(repoRoot, repoRoot);
  const diskByExactRel = new Map(diskFiles.map((f) => [f.relPosix, f]));
  const diskByRel = new Map(diskFiles.map((f) => [f.relPosix.toLowerCase(), f]));

  // 检测仅大小写不同导致碰撞的文件路径（如 Cat.webp 与 cat.webp）
  const byLowerRel = new Map();
  for (const f of diskFiles) {
    const key = f.relPosix.toLowerCase();
    if (!byLowerRel.has(key)) byLowerRel.set(key, []);
    byLowerRel.get(key).push(f.relPosix);
  }
  const caseCollisions = [...byLowerRel.entries()].filter(([, files]) => files.length > 1);

  const packIds = new Set(packs.map((p) => String(p?.id || "").trim()).filter(Boolean));
  const usedIds = new Set();
  const seenIds = new Map();
  const seenFiles = new Map();
  const manifestByRel = new Map();

  const missingFiles = [];
  const invalidPaths = [];
  const staleMeta = [];
  const missingPackRefs = [];
  const missingPackIds = new Set();
  const emptyIds = [];
  const duplicateIds = [];
  const duplicateFiles = [];
  let updatedCount = 0;

  for (let idx = 0; idx < emojis.length; idx += 1) {
    const entry = emojis[idx];
    if (!entry || typeof entry !== "object") continue;

    const rawId = typeof entry.id === "string" ? entry.id.trim() : "";
    const entryRef =
      typeof entry.file === "string" && entry.file.trim() ? entry.file.trim() : `emojis[${idx}]`;
    if (!rawId) {
      emptyIds.push(entryRef);
    } else {
      const lowerId = rawId.toLowerCase();
      if (seenIds.has(lowerId)) {
        duplicateIds.push({ id: rawId, first: seenIds.get(lowerId), duplicate: entryRef });
      } else {
        seenIds.set(lowerId, entryRef);
      }
      usedIds.add(lowerId);
    }

    if (typeof entry.file !== "string") continue;
    if (entry.file.includes("\\")) {
      invalidPaths.push(entry.file);
    }
    const normRel = toPosix(entry.file.trim()).replace(/^\.\//, "");
    const lowerRel = normRel.toLowerCase();
    if (seenFiles.has(lowerRel)) {
      duplicateFiles.push({
        file: normRel,
        first: seenFiles.get(lowerRel),
        duplicate: rawId || `emojis[${idx}]`,
      });
    } else {
      seenFiles.set(lowerRel, rawId || `emojis[${idx}]`);
    }
    manifestByRel.set(lowerRel, entry);

    const hasStringPack = typeof entry.pack === "string";
    const packId = hasStringPack ? entry.pack.trim() : "";
    const packWhitespaceMismatch = hasStringPack && entry.pack !== packId;
    if (packId && !packIds.has(packId)) {
      missingPackIds.add(packId);
      missingPackRefs.push(`${rawId || normRel}: pack "${packId}" 未在 packs[] 定义`);
    }

    const disk = diskByExactRel.get(normRel) || diskByRel.get(lowerRel);
    if (!disk) {
      missingFiles.push(normRel);
      if (packWhitespaceMismatch) {
        staleMeta.push({
          id: rawId || normRel,
          file: normRel,
          hashMismatch: false,
          sizeMismatch: false,
          slashMismatch: false,
          packMismatch: true,
        });
        if (writeMode) {
          entry.pack = packId;
          updatedCount += 1;
        }
      }
      continue;
    }

    const hashMismatch = entry.sha256 !== disk.sha256;
    const sizeMismatch = entry.sizeBytes !== disk.sizeBytes;
    const slashMismatch = entry.file !== normRel;
    if (hashMismatch || sizeMismatch || slashMismatch || packWhitespaceMismatch) {
      staleMeta.push({
        id: rawId || normRel,
        file: normRel,
        hashMismatch,
        sizeMismatch,
        slashMismatch,
        packMismatch: packWhitespaceMismatch,
      });
      if (writeMode) {
        entry.file = normRel;
        if (hasStringPack) entry.pack = packId;
        entry.sha256 = disk.sha256;
        entry.sizeBytes = disk.sizeBytes;
        updatedCount += 1;
      }
    }
  }

  const unindexed = diskFiles.filter((f) => !manifestByRel.has(f.relPosix.toLowerCase()));
  const oversized = diskFiles.filter((f) => f.sizeBytes > MAX_IMAGE_BYTES);

  // 重复哈希检测
  const byHash = new Map();
  for (const f of diskFiles) {
    if (!byHash.has(f.sha256)) byHash.set(f.sha256, []);
    byHash.get(f.sha256).push(f.relPosix);
  }
  const duplicateHashes = [...byHash.entries()].filter(([, files]) => files.length > 1);

  let addedCount = 0;
  if (writeMode) {
    for (const f of unindexed) {
      const pack = inferPack(f.relPosix);
      if (!packIds.has(pack)) {
        packs.push({ id: pack, name: pack, description: "" });
        packIds.add(pack);
      }
      const baseSlug = makeSafeId(path.parse(f.relPosix).name, "emoji");
      const packSlug = makeSafeId(pack, "pack");
      let id = baseSlug;
      if (usedIds.has(id.toLowerCase())) {
        id = `${packSlug}-${baseSlug}`;
      }
      let suffix = 2;
      while (usedIds.has(id.toLowerCase())) {
        id = `${packSlug}-${baseSlug}-${suffix}`;
        suffix += 1;
      }
      usedIds.add(id.toLowerCase());
      const label = cleanLabel(f.relPosix);
      emojis.push({
        id,
        pack,
        file: f.relPosix,
        caption: label,
        mood: "",
        tags: [label],
        sha256: f.sha256,
        sizeBytes: f.sizeBytes,
      });
      addedCount += 1;
    }

    for (const missingPackId of missingPackIds) {
      if (!packIds.has(missingPackId)) {
        packs.push({ id: missingPackId, name: missingPackId, description: "" });
        packIds.add(missingPackId);
      }
    }

    manifest.schemaVersion = manifest.schemaVersion || 2;
    manifest.packs = packs;
    manifest.emojis = emojis;

    const tmpPath = `${manifestPath}.${process.pid}.${Date.now()}.tmp`;
    let renamed = false;
    try {
      await fs.writeFile(tmpPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
      await renameWithRetry(tmpPath, manifestPath);
      renamed = true;
    } finally {
      if (!renamed) {
        await fs.unlink(tmpPath).catch(() => {});
      }
    }
  }

  log(
    `[sync-manifest] 模式: ${writeMode ? "WRITE" : "CHECK"} | 磁盘图片: ${diskFiles.length} | 清单条目: ${emojis.length} | 套系: ${packs.length}`
  );
  if (caseCollisions.length) {
    logWarn(
      `  ✗ 大小写路径碰撞 (${caseCollisions.length} 组，在 Windows/macOS 默认文件系统下会冲突): ${caseCollisions.map(([, fsList]) => fsList.join(" <-> ")).join(" | ")}`
    );
  }
  if (emptyIds.length) {
    log(`  ✗ 缺失或空 ID (${emptyIds.length}): ${emptyIds.join(", ")}`);
  }
  if (duplicateIds.length) {
    log(
      `  ✗ 重复 ID (${duplicateIds.length}): ${duplicateIds.map((d) => `${d.id} (${d.first} <-> ${d.duplicate})`).join(" | ")}`
    );
  }
  if (duplicateFiles.length) {
    log(
      `  ✗ 重复文件路径引用 (${duplicateFiles.length}): ${duplicateFiles.map((d) => `${d.file} (${d.first} <-> ${d.duplicate})`).join(" | ")}`
    );
  }
  if (missingFiles.length) {
    log(`  ✗ 缺失文件 (${missingFiles.length}): ${missingFiles.join(", ")}`);
  }
  if (unindexed.length) {
    log(
      `  ${writeMode ? "✓ 已自动入库" : "✗ 未入库文件"} (${unindexed.length}): ${unindexed.slice(0, 10).map((f) => f.relPosix).join(", ")}${unindexed.length > 10 ? " ..." : ""}`
    );
  }
  if (staleMeta.length) {
    log(
      `  ${writeMode ? "✓ 已刷新校验" : "✗ 元数据/哈希/体积过期"} (${staleMeta.length}): ${staleMeta.slice(0, 10).map((s) => s.id).join(", ")}${staleMeta.length > 10 ? " ..." : ""}`
    );
  }
  if (invalidPaths.length) {
    log(`  ✗ 非正斜杠路径 (${invalidPaths.length}): ${invalidPaths.join(", ")}`);
  }
  if (missingPackRefs.length && !writeMode) {
    log(`  ✗ 未定义套系引用 (${missingPackRefs.length}): ${missingPackRefs.join("; ")}`);
  }
  if (duplicateHashes.length) {
    log(
      `  ⚠ 重复哈希 (${duplicateHashes.length} 组): ${duplicateHashes.map(([, fsList]) => fsList.join(" == ")).join(" | ")}`
    );
  }
  if (oversized.length) {
    log(
      `  ⚠ 超过 720 KiB (${oversized.length}): ${oversized.map((f) => `${f.relPosix} (${Math.ceil(f.sizeBytes / 1024)} KiB)`).join(", ")}`
    );
  }

  let exitCode = 0;
  if (writeMode) {
    log(`  完成：新增 ${addedCount} 条，更新校验 ${updatedCount} 条。`);
    const strictFail =
      strictMode &&
      (missingFiles.length > 0 ||
        oversized.length > 0 ||
        caseCollisions.length > 0 ||
        emptyIds.length > 0 ||
        duplicateIds.length > 0 ||
        duplicateFiles.length > 0 ||
        duplicateHashes.length > 0);
    if (strictFail) exitCode = 1;
  } else {
    const hasError =
      missingFiles.length > 0 ||
      unindexed.length > 0 ||
      staleMeta.length > 0 ||
      invalidPaths.length > 0 ||
      missingPackRefs.length > 0 ||
      oversized.length > 0 ||
      caseCollisions.length > 0 ||
      emptyIds.length > 0 ||
      duplicateIds.length > 0 ||
      duplicateFiles.length > 0 ||
      (strictMode && duplicateHashes.length > 0);
    if (hasError) {
      log("  校验未通过：请运行 npm run sync 或先处理超限/缺失/重复条目。");
      exitCode = 1;
    } else {
      log("  ✓ 全部校验通过！");
    }
  }

  return {
    ok: exitCode === 0,
    exitCode,
    writeMode,
    strictMode,
    diskCount: diskFiles.length,
    emojiCount: emojis.length,
    packCount: packs.length,
    addedCount,
    updatedCount,
    missingFiles,
    unindexed: unindexed.map((f) => f.relPosix),
    staleMeta,
    invalidPaths,
    missingPackRefs,
    missingPackIds: [...missingPackIds],
    oversized: oversized.map((f) => ({ file: f.relPosix, sizeBytes: f.sizeBytes })),
    caseCollisions,
    emptyIds,
    duplicateIds,
    duplicateFiles,
    duplicateHashes,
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
  runSyncManifest({ argv: process.argv.slice(2) })
    .then((result) => {
      if (result.exitCode !== 0) process.exit(result.exitCode);
    })
    .catch((err) => {
      console.error("[sync-manifest] 执行失败:", err?.message || err);
      process.exit(1);
    });
}

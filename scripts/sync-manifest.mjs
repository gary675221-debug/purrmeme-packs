import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MANIFEST_PATH = path.join(REPO_ROOT, "manifest.json");
const MAX_IMAGE_BYTES = 720 * 1024; // 720 KiB，确保 Base64 Data URI < 1 MiB
const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);
const SKIP_DIRS = new Set([".git", "node_modules", "scripts", ".originals-backup"]);

const args = new Set(process.argv.slice(2));
const writeMode = args.has("--write");
const strictMode = args.has("--strict");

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

async function scanImages(dir, out = []) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
      await scanImages(full, out);
      continue;
    }
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) continue;
    const relPosix = toPosix(path.relative(REPO_ROOT, full));
    const stat = await fs.stat(full);
    const sha256 = await computeSha256(full);
    out.push({ relPosix, fullPath: full, sizeBytes: stat.size, sha256 });
  }
  return out;
}

async function main() {
  const rawManifest = (await fs.readFile(MANIFEST_PATH, "utf8")).replace(/^\uFEFF/, "");
  const manifest = JSON.parse(rawManifest);
  const packs = Array.isArray(manifest.packs) ? manifest.packs : [];
  const emojis = Array.isArray(manifest.emojis) ? manifest.emojis : [];

  const diskFiles = await scanImages(REPO_ROOT);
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

  const packIds = new Set(packs.map((p) => String(p.id || "").trim()).filter(Boolean));
  const usedIds = new Set();
  const manifestByRel = new Map();

  const missingFiles = [];
  const invalidPaths = [];
  const staleMeta = [];
  const missingPackRefs = [];
  let updatedCount = 0;

  for (const entry of emojis) {
    if (!entry || typeof entry.file !== "string") continue;
    if (entry.file.includes("\\")) {
      invalidPaths.push(entry.file);
    }
    const normRel = toPosix(entry.file.trim()).replace(/^\.\//, "");
    manifestByRel.set(normRel.toLowerCase(), entry);
    if (entry.id) usedIds.add(String(entry.id).toLowerCase());

    if (entry.pack && !packIds.has(entry.pack)) {
      missingPackRefs.push(`${entry.id}: pack "${entry.pack}" 未在 packs[] 定义`);
    }

    const disk = diskByExactRel.get(normRel) || diskByRel.get(normRel.toLowerCase());
    if (!disk) {
      missingFiles.push(normRel);
      continue;
    }

    const hashMismatch = entry.sha256 !== disk.sha256;
    const sizeMismatch = entry.sizeBytes !== disk.sizeBytes;
    const slashMismatch = entry.file !== normRel;
    if (hashMismatch || sizeMismatch || slashMismatch) {
      staleMeta.push({
        id: entry.id || normRel,
        file: normRel,
        hashMismatch,
        sizeMismatch,
        slashMismatch,
      });
      if (writeMode) {
        entry.file = normRel;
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
      const baseSlug = path.parse(f.relPosix).name;
      let id = baseSlug;
      if (usedIds.has(id.toLowerCase())) {
        id = `${pack}-${baseSlug}`;
      }
      let suffix = 2;
      while (usedIds.has(id.toLowerCase())) {
        id = `${pack}-${baseSlug}-${suffix}`;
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

    for (const ref of missingPackRefs) {
      const match = ref.match(/pack "([^"]+)"/);
      if (match && !packIds.has(match[1])) {
        packs.push({ id: match[1], name: match[1], description: "" });
        packIds.add(match[1]);
      }
    }

    manifest.schemaVersion = manifest.schemaVersion || 2;
    manifest.packs = packs;
    manifest.emojis = emojis;

    const tmpPath = `${MANIFEST_PATH}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    await renameWithRetry(tmpPath, MANIFEST_PATH);
  }

  console.log(
    `[sync-manifest] 模式: ${writeMode ? "WRITE" : "CHECK"} | 磁盘图片: ${diskFiles.length} | 清单条目: ${emojis.length} | 套系: ${packs.length}`
  );
  if (caseCollisions.length) {
    console.warn(
      `  ⚠ 大小写路径碰撞 (${caseCollisions.length} 组，在 Windows/macOS 默认文件系统下会冲突): ${caseCollisions.map(([, fsList]) => fsList.join(" <-> ")).join(" | ")}`
    );
  }
  if (missingFiles.length) {
    console.log(`  ✗ 缺失文件 (${missingFiles.length}): ${missingFiles.join(", ")}`);
  }
  if (unindexed.length) {
    console.log(
      `  ${writeMode ? "✓ 已自动入库" : "✗ 未入库文件"} (${unindexed.length}): ${unindexed.slice(0, 10).map((f) => f.relPosix).join(", ")}${unindexed.length > 10 ? " ..." : ""}`
    );
  }
  if (staleMeta.length) {
    console.log(
      `  ${writeMode ? "✓ 已刷新校验" : "✗ 哈希/体积过期"} (${staleMeta.length}): ${staleMeta.slice(0, 10).map((s) => s.id).join(", ")}${staleMeta.length > 10 ? " ..." : ""}`
    );
  }
  if (invalidPaths.length) {
    console.log(`  ✗ 非正斜杠路径 (${invalidPaths.length}): ${invalidPaths.join(", ")}`);
  }
  if (missingPackRefs.length && !writeMode) {
    console.log(`  ✗ 未定义套系引用 (${missingPackRefs.length}): ${missingPackRefs.join("; ")}`);
  }
  if (duplicateHashes.length) {
    console.log(
      `  ⚠ 重复哈希 (${duplicateHashes.length} 组): ${duplicateHashes.map(([, fsList]) => fsList.join(" == ")).join(" | ")}`
    );
  }
  if (oversized.length) {
    console.log(
      `  ⚠ 超过 720 KiB (${oversized.length}): ${oversized.map((f) => `${f.relPosix} (${Math.ceil(f.sizeBytes / 1024)} KiB)`).join(", ")}`
    );
  }

  if (writeMode) {
    console.log(`  完成：新增 ${addedCount} 条，更新校验 ${updatedCount} 条。`);
    if (strictMode && (missingFiles.length > 0 || oversized.length > 0)) {
      process.exit(1);
    }
    process.exit(0);
  }

  const hasError =
    missingFiles.length > 0 ||
    unindexed.length > 0 ||
    staleMeta.length > 0 ||
    invalidPaths.length > 0 ||
    missingPackRefs.length > 0 ||
    oversized.length > 0;
  if (hasError) {
    console.log("  校验未通过：请运行 npm run sync 或先处理超限/缺失文件。");
    process.exit(1);
  }
  console.log("  ✓ 全部校验通过！");
}

main().catch((err) => {
  console.error("[sync-manifest] 执行失败:", err?.message || err);
  process.exit(1);
});

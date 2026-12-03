#!/usr/bin/env node
/**
 * make-release-candidates.cjs — 从 dist/ 里的构建产物生成 release-candidates.json
 *
 * DBX Store 的定时同步器（dbx-store: scripts/sync-release-candidate.mjs）会下载
 * 插件 Release 中的 release-candidates.json，据此创建/更新 candidates/<plugin-id>.json。
 *
 * 结构由同步器的断言决定，不是自定义格式：
 *   {
 *     "plugin": { "id": "...", "publisher": "...", "version": "...", "permissions": [] },
 *     "artifacts": [ { "target": "...", "url": "...", "sha256": "...", "size": 123 } ]
 *   }
 * 同步器要求 plugin 是对象且 id/publisher/version 为字符串，artifacts 为非空数组。
 * 旧版写成 { plugin: "<id>", version, candidates: [...] }，同步器读 identity.id 时
 * 得到 undefined，每个小时静默跳过该仓库（只有一条 warning），永远不会自动开 PR。
 * 2026-12-02 官方审查指出并修复。
 *
 * 用法：
 *   node build/make-release-candidates.cjs [distDir]
 *
 * 环境变量：
 *   GITHUB_REPOSITORY   owner/repo，用于拼 Release 下载地址
 *   RELEASE_TAG         Release 的 tag（如 v0.1.4），缺省时用 version
 *
 * 产物：<distDir>/release-candidates.json
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const DIST = path.resolve(process.argv[2] || path.join(__dirname, "..", "dist"));
const PLUGIN_ROOT = path.join(__dirname, "..");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "manifest.json"), "utf8"));

const repo = process.env.GITHUB_REPOSITORY || "<owner>/<repo>";
const tag = process.env.RELEASE_TAG || `v${MANIFEST.version}`;

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

if (!fs.existsSync(DIST)) {
  console.error(`dist 目录不存在: ${DIST}，请先构建`);
  process.exit(1);
}

const artifactFiles = fs.readdirSync(DIST).filter(f => f.endsWith(".artifact.json"));
if (artifactFiles.length === 0) {
  console.error(`dist 目录下没有 .artifact.json: ${DIST}`);
  process.exit(1);
}

const artifactList = [];
for (const name of artifactFiles.sort()) {
  const meta = JSON.parse(fs.readFileSync(path.join(DIST, name), "utf8"));
  const dbxp = path.join(DIST, path.basename(meta.url || name.replace(/\.artifact\.json$/, ".dbxp")));
  if (!fs.existsSync(dbxp)) {
    console.error(`artifact 对应的包不存在: ${dbxp}`);
    process.exit(1);
  }
  // artifact.json 的 url 只有文件名；发布到 Release 后拼出真实下载地址
  artifactList.push({
    target: meta.target,
    url: `https://github.com/${repo}/releases/download/${tag}/${path.basename(dbxp)}`,
    sha256: sha256(dbxp),
    size: fs.statSync(dbxp).size,
  });
}

// 与 artifact.json 交叉核对，防止改过 dist 后放出不一致的清单
for (const c of artifactList) {
  const artifactPath = path.join(DIST, `${MANIFEST.id}-${c.target}.artifact.json`);
  if (!fs.existsSync(artifactPath)) continue;
  const meta = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
  if (meta.sha256 && meta.sha256 !== c.sha256) {
    console.error(`sha256 不一致: ${c.target} artifact=${meta.sha256} 实算=${c.sha256}`);
    process.exit(1);
  }
  if (meta.size && meta.size !== c.size) {
    console.error(`size 不一致: ${c.target} artifact=${meta.size} 实算=${c.size}`);
    process.exit(1);
  }
}

// 同步器要求：plugin 必须是对象，id/publisher/version 必须是非空字符串；
// artifacts 必须是非空数组，每项含 target/url/sha256/size。
const out = {
  plugin: {
    id: MANIFEST.id,
    publisher: MANIFEST.publisher,
    version: MANIFEST.version,
    // 同步器会用它覆盖 .dbx-store.json 里的 permissions（以包内 manifest 为准）；
    // 空数组时回退到元数据，所以这里如实写空。
    permissions: Array.isArray(MANIFEST.permissions) ? MANIFEST.permissions : [],
  },
  artifacts: artifactList,
};

const outPath = path.join(DIST, "release-candidates.json");
fs.writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n", "utf8");
console.log(`已生成 ${outPath}`);
for (const c of artifactList) console.log(`  ${c.target}  ${c.size}  ${c.sha256}`);

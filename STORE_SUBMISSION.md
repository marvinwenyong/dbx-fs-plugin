# 提交 DBX 官方商店的步骤

本文件记录把 `com.mawen.dbxfs` 上架到 DBX 官方商店需要做的事。

**当前状态：0.1.4 已推送并发布 Release，CI 三资产齐全，候选哈希已回填，PR #571 已更新并回复复审。**
PR [`t8y2/dbx-store#571`](https://github.com/t8y2/dbx-store/pull/571) 的 2026-12-03
复审确认 0.1.3 的 `search` P0 已真实修好，但又复现两个缺陷：敏感文件黑名单漏项
（`id_ecdsa` / `id_dsa` / `.netrc` / `.env-prod` 等）、`write_file` 经悬空符号链接写出授权根。
0.1.4 已修复，验收 107/107 通过，旧版反向验证 20 项 FAIL；Release CI 产物
sha256 `7781cef40b967160e17a03fb8475aecd694e45a0d6fcdb8cc331a3c6721914ee` /
34,442,478 字节，已三重核对并回填全部候选文件。

> 上架 PR 提交到 [`t8y2/dbx-store`](https://github.com/t8y2/dbx-store)，**不是** `t8y2/dbx`。
> 后者只接受插件 Host、Manifest/Marketplace Schema、SDK、CLI、Packager、文档与官方示例的修改。

## 商店同步机制（读 dbx-store 源码确认）

- 商店定时 Workflow 读 `automation/plugin-sources.json` 中 `autoUpdate: true` 的仓库，
  发现最新公开 Release，读取其中的 `release-candidates.json`，自动创建/更新
  `candidates/<plugin-id>.json`。
- **`release-candidates.json` 的结构由同步器断言决定**（`scripts/sync-release-candidate.mjs`）：
  `{ "plugin": { "id", "publisher", "version", "permissions" }, "artifacts": [ { "target", "url", "sha256", "size" } ] }`。
  旧版自定义的 `{ plugin: "<id>", version, candidates: [] }` 会让同步器读到
  `identity.id === undefined`，每小时静默跳过（只有一条 warning），永远不开候选 PR。
  0.1.3 已修正。
- **因此插件源码仓必须在 GitHub**（同步用 GitHub App），且 Release 必须公开、
  必须包含 `.dbxp` + `.artifact.json` + `release-candidates.json` 三样。
- 本仓库 `.github/workflows/plugin-release.yml` 已在后两步自动完成：
  构建 → 验收 → 生成 `release-candidates.json` → 上传 Release。
- 首次上架需在 `automation/plugin-sources.json` 增加本仓库条目（`autoUpdate: true`），
  由维护者合并；之后版本更新全自动。

## 前置条件

| 项 | 状态 |
|---|---|
| 公开源码仓库 | ✅ GitHub 主仓 `marvinwenyong/dbx-fs-plugin`，已推送 |
| `manifest.json` 的 `source` / `homepage` | ✅ 已指向 GitHub 主仓 |
| `.dbx-store.json` | ✅ 已建（name/description/tags/permissions/license/releaseNotes） |
| `release-candidates.json` 结构 | ✅ 0.1.3 起符合同步器断言（plugin 对象 + artifacts 数组） |
| `LICENSE` | ✅ 0.1.3 补 MIT 全文 |
| darwin / linux 目标产物 | ⬜ 仅 windows-x64（已验证）；PR 描述必须写明平台范围；workflow 内留了 matrix 扩展注释 |
| 真实 DBX 安装验证 | ⬜ 需人工按 README §6.1 执行（0.1.4 重装后跑 permission_status 闭环） |
| 0.1.4 Release CI 哈希 | ✅ 已回填并三重核对（候选 = artifact = 下载包实算） |
| namespace 一致性 | ✅ PR 描述已确认插件 id `com.mawen.dbxfs`、publisher `mawen`、manifest 三处一致；`mawen` 保持 `unverified` |

## 步骤

1. **推送源码到 GitHub 主仓**（详见 `PUBLISH-GITHUB.md`）：0.1.4 修复提交 `a223c64` 已推送；随后 `a73e849` 补了 CI 手动触发入口（不改包内源码）
2. **打 GitHub Release**（tag `v0.1.4`）：workflow 自动构建候选包、跑验收、生成并上传 `release-candidates.json`
3. **读取 Release 真实哈希并回填候选文件**
   - `.artifact.json` 与 `release-candidates.json` 交叉核对一致
   - 回填 `release-candidates.json` 与 `store-submission/candidates/com.mawen.dbxfs.json` 的 version / url / sha256 / size
   - 用 `verify_release_assets.py` 校验候选与 Release 资产一致后再提交
4. **更新 PR #571 的候选文件并回复复审**
   - fork 中 `automation/plugin-sources.json` 只追加一条，**不要整文件覆盖** main 新增的 10 条 source
   - 恢复 `any-stories` 前一行缩进
   - PR 描述补充：仅 windows-x64；namespace 三处一致；0.1.4 安全修复与 107 项测试
5. **等待 DBX Store 审核并签名**
   - 由 Store 用官方仓库密钥统一 Ed25519 签名
   - 审核通过前**不要**自行填写 `signingKeyId` 或 `verified: true`
   - 审核前候选 PR 里不能出现 `.dbxp` 二进制、私钥或 Token
   - 开发者**不运行 keygen、不自行填写 `signingKeyId`**（它属于商店 artifact metadata，不是 Manifest 字段）
6. **合并候选 PR**，安装包进入官方目录

## 注意事项

- 已发布资产不可覆盖；任何字节变化都必须递增插件版本并重新审核
- `artifact.json` 中的 `target` / `url` / `sha256` / `size` 绑定确切字节
- 人工审核决定插件能否展示；签名只保证审核后的安装包没被替换，**不能替代源码审查**，也不是 Sidecar 的操作系统沙箱
- Sidecar 以当前用户权限运行，不属于操作系统沙箱——README §4 的黑名单与授权根约束是插件自己的防护，必须保留

## 本地候选包与 Release 实际值

```
# 本地构建（Node 22.23.4，0.1.4，仅参考；不可用于商店候选）
dist/com.mawen.dbxfs-0.1.4-windows-x64.dbxp        34,415,512 字节
sha256: 719b504e63c020b601e9c7554901049db3ba3e4650a80c235a7c04c662411f70

# Release v0.1.4 CI 产物（商店候选使用此值）
com.mawen.dbxfs-0.1.4-windows-x64.dbxp             34,442,478 字节
sha256: 7781cef40b967160e17a03fb8475aecd694e45a0d6fcdb8cc331a3c6721914ee

# 历史：Release v0.1.3 CI 产物（复审打回，不再作为候选）
com.mawen.dbxfs-0.1.3-windows-x64.dbxp             34,439,543 字节
sha256: 6b46cc6c585273a266f4717cf4cab05378986e43a9f7c86a1a7dced80e02e0d5
```

0.1.4 已做三重核对：候选 JSON = Release `.artifact.json` = 下载包实算 sha256，三者一致。

该包为**未签名审核候选包**，本地安装需在 DBX 插件中心开启「允许安装未签名开发包」。
`.dbxp` 二进制**不进入 git 历史**（`.gitignore` 排除 `dist/`），只作为 Release 资产发布。

> 本地与 CI 字节不同是正常的：SEA 产物内嵌整个 Node 运行时，Node 24 与 Node 22
> 产出的可执行文件不同。**商店候选哈希只能用 Release 上 `release-candidates.json`
> 的实际值。**

### 版本记录

| 版本 | 状态 | 说明 |
|---|---|---|
| 0.1.0 | 已废弃 | `initialize` 返回的 `capabilities` 误用对象而非字符串数组，DBX 报 `invalid 'capabilities': expected an array of strings`，工具未暴露 |
| 0.1.1 | 已安装但授权不可用 | 修复 capabilities 后工具可见，但 `connection/test` 报「未配置 root_path」——DBX 真实载荷把授权配置放在 `connection.external_config` 里，平铺查找落空 |
| 0.1.2 | 已提交 PR #571，审查未通过 | 授权配置改为递归查找（优先 `connection` 子树），修复 `provider.id` 抢先导致的 session 键错配；新增脱敏诊断日志；验收测试 68 项。**官方审查发现 `search` 绕过敏感文件黑名单与目录边界，必须修复后才能签名上架** |
| 0.1.3 | 已发布，复审打回 | 修复 `search` 旁路（`searchSafe()`：lstat 跳符号链接 + realpath 边界 + 黑名单）；加固授权根 realpath、delete 根保护、Windows ADS 拦截；补 MIT LICENSE；修正 `release-candidates.json` 结构；验收测试 82 项。复审又发现黑名单漏项与悬空链接写出 |
| 0.1.4 | **本地修复完成，待 PR** | 黑名单统一为 `isDeniedName()` 模式判定，覆盖 `id_ecdsa`/`id_dsa`/`.netrc`/`.env-prod`/`.env_prod`/`credentials*`；`write_file` 用 `lstat` + `O_NOFOLLOW` 拒绝悬空符号链接写出授权根；验收 107 项，旧版反向验证 20 项 FAIL；Release CI 哈希待回填 |

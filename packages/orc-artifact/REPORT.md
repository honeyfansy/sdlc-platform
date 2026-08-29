# P5 M-ORC-04 产物契约库（存）— 实现报告

包：`packages/orc-artifact`（`@dlc/orc-artifact`）
实现：`ArtifactStore` 接缝（put / resolve / head / delete）+ 抽象存储后端（InMemory / FileSystem）
依据：`DEVELOPMENT.md`、`contracts-internal/src/seams.ts`（ArtifactStore 冻结接缝）、`contracts/src/generated/types.ts`（ArtifactRef/MetaHeader）、`接缝设计-编排层与引擎契约-v0.3.md` §契约#2、`reports/Phase3-架构模式选择-系统架构师-pattern卡片.md` PD-04（不可变版本化）、`数据模式选型-Phase3第1轮.md` PD-S1（路径规范 `artifacts/{projectId}/{stageId}/{artifactId}@{version}.{ext}`）。

## 1. 实现了什么

| 能力 | 说明 |
|---|---|
| **Claim Check** | 内容经 `StorageBackend` 落外部存储，`ArtifactStoreImpl` 注册表只存 `ArtifactRef`（uri/checksum/血缘），不含内容。`StorageBackend` 抽象 + `InMemoryStorage`（Map）与 `FileSystemStorage`（本地目录，含路径穿越/绝对路径防护）两个实现，行为一致（同一组单测参数化跑两端）。 |
| **幂等覆盖写 + checksum** | `put()` 用 `node:crypto` sha256 实时计算；同 `artifactId` 且内容 checksum 一致 → 幂等不重写，返回已存 ref（Temporal 活动重试/边车 run 重放的契约前提）；内容变化 → 版本递增 + checksum 更新。`string` 与 `Uint8Array`（含 Buffer）统一转 Buffer 处理，同一内容两种表示互相幂等。 |
| **不可变版本化存储** | 内容变化写**新键**（uri 派生规则见 §3），旧版本内容保留 → 旧 ref 仍可解析（血缘/审计可追溯），与 PD-04 否决"真覆盖写"一致。 |
| **血缘元数据** | `metaHeader.based_on`（合并保留：调用方覆盖/追加，未提供则沿用已存）、`producedBy`（变化时未提供沿用、提供则更新为最新生产者）、`version`（存储记录为权威，递增时忽略调用方传入版本）、`stage`/`type`（调用方携带，随 ref 保留）。 |
| **resolve / head / delete** | resolve 按 uri 取内容 + 校验 ref.checksum（不一致 → `ArtifactChecksumError`，覆盖损坏/篡改/陈旧引用检测）；head 按 artifactId 返回**最新**记录 `{exists, checksum, version}`（只查元数据，不触后端）；delete 按 artifactId 移除记录 + 当前版本内容键，不存在时静默成功（幂等）。 |

## 2. 接口一致性

- `class ArtifactStoreImpl implements ArtifactStore` 显式标注（TS 结构检查保证与接缝一致），签名未增删改。
- 依赖边界（AT-1）：src 只 import `@dlc/contracts` + `@dlc/contracts-internal`（纯类型 `import type`）+ `node:*` 内建 + 包内相对路径；eslint `dlc/no-cross-package-imports` 与 `arch:check` 均通过。
- 未修改 `contracts/`、`contracts-internal/`、`eslint.config.js`、根 `package.json`、`turbo.json` 等冻结文件；仅在本包 `package.json` 追加 `@dlc/contracts-internal: workspace:*` 依赖（配合 `pnpm install` 链接，lockfile 仅增本包 importer 条目）。

## 3. 版本递增规则（明确）

支持格式：`v<N>`（如 v1）或 `v<M>.<N>[.<P>…]`（如 v1.0.0）。其他格式（`v`、`1`、`draft`、`v1.x` 等）在 `put()` 时抛 `ArtifactVersionError`（首写与递增同样校验，保证版本链确定性）。

递增规则（`src/version.ts`）：

1. **单段 `vN` → 整数 +1**：v1→v2、v9→v10、v0→v1。
2. **多段 `vM.N.P…` → 修订位取第 2 段（minor）+1，其后各段归零**：v1.0.0→v1.1.0（与契约示例一致）、v2.3.4→v2.4.0、v1.0→v1.1、v1.0.0.0→v1.1.0.0、v1.9.9→v1.10.0。
3. 输出统一无前导零（v01 → v1）。
4. 版本**以存储记录为权威**：首写采纳调用方 version；递增从已存版本计算，忽略调用方传入的 version。

> 说明：契约原文"每次修订 +1"未限定 semver 段位；取 minor 为修订位是依据示例 "v1.0.0→v1.1.0" 的显式映射（patch 视为细节位，修订时归零）。

## 4. uri 派生规则（版本递增时）

`uri` 由调用方提供（接缝如此定义），存储键 = uri（不透明字符串）。递增时写新键（不可变版本化），`deriveUri` 规则（`src/store.ts`）：

1. uri 含占位符 `@{version}` → 全部替换为 `@<新版本>`（首写也填充，保证返回的 ref.uri 可直接解析）。
2. uri 含 `@<旧版本>` 字面量（`@` 后紧跟完整旧版本串，后继字符不得为数字，避免 `@v1` 误匹配 `@v10`）→ 替换为 `@<新版本>` —— 覆盖路径规范 `artifacts/{projectId}/{stageId}/{artifactId}@{version}.{ext}`（PD-S1）。
3. 都不含（调用方给了非版本化键）→ 追加 `@<新版本>` 后缀（退化但保持版本化不可变）。

约定：**artifactId 为身份**。同 artifactId 同内容但换 uri → 幂等返回已存 ref（uri 不重写）；`head` 对旧版本 ref 也返回最新记录。

## 5. 单测覆盖（vitest，64 用例全绿）

- `src/version.test.ts`（8）：版本格式校验、单段/多段递增、进位、非法格式抛错。
- `src/storage.test.ts`（15）：两个后端 put/get/exists/delete、覆盖写、缺失键抛 `ArtifactNotFoundError`、幂等删除、非法键抛 `ArtifactKeyError`、FS 落盘路径验证、键越界防护 —— **参数化（describe.each）在两端运行，即"两个 StorageBackend 行为一致"的验证**。
- `src/store.test.ts`（41）：checksum 幂等（同内容不重写/跨表示 string↔Uint8Array 幂等/换 uri 仍幂等）、变化→版本递增+checksum 更新+uri 版本化重写、v1→v2→v3 链、semver 端到端 v1.0.0→v1.1.0、占位符/非版本化 uri 派生、based_on 血缘保留（幂等重放 + 变化时覆盖/追加/沿用）、producedBy/version/stage 保留、head/resolve/delete 全路径、resolve 篡改→`ArtifactChecksumError`、缺失→`ArtifactNotFoundError`、put 非法版本/空 artifactId 抛错、二进制内容 —— **同一组用例在两个后端参数化运行**。

## 6. TODO(seams) 与发现的问题

1. **`ArtifactResolveResult.content: string`（接缝）**：二进制产物 resolve 只能按 UTF-8 解码（有损）；字节在存储中完整保留，仅接缝返回面受限。`src/store.ts` 已加 `// TODO(seams)`：建议接缝改为 `string | Uint8Array`，由集成阶段主 agent 裁决。
2. **`delete(ref)` 签名（观察，非阻塞）**：实际只用到 `artifactId` 与最新记录的 uri，传完整 `ArtifactRef` 略冗余（`delete(artifactId: string)` 即可）；未改接缝，仅记录。
3. **`head` 无 `size` 字段**：PD-S1 建议 head 含 size，但冻结接缝为 `{exists, checksum?, version?}`，以接缝为准。
4. **版本格式严格性**：`put` 拒绝非 `vN`/`vM.N[.P…]` 版本串（首写即校验）——若未来需要任意版本标签（如 `draft`），需放宽并定义递增规则，留给集成阶段。

## 7. 集成阶段遗留（MVP 范围外，本包已按接口隔离）

- **注册表为进程内 Map**：内容经后端落盘（FS 可跨进程），但元数据（版本链）未持久化；DB/索引持久化、多实例一致性留集成阶段。
- **并发写同一 artifactId 无锁**：依赖 Temporal 活动级串行 / 集成阶段 DB 租约（AT-4 边车禁自建锁同理）。
- **孤儿/缺失对账 + GC**：delete 只移除当前版本内容键，历史版本键成为孤儿；Phase6 FR050708 对账 job 属主即 M-ORC-04，本包未实现。
- **真实 S3/MinIO**：按 PD-S1 演进（本地 FS → MinIO/S3 兼容 → 云 OSS），本阶段用内存/文件系统 stub，不起真实 S3。

## 8. 验证结果

- `pnpm --dir packages/orc-artifact test`：3 文件 / 64 用例全绿。
- `pnpm --dir packages/orc-artifact lint`：零错误（含 AT-1 边界规则）。
- `pnpm --dir packages/orc-artifact build`：通过，dist 干净（测试文件已从编译排除）。
- 根 `pnpm lint`：10/10 包成功（含本包）。
- 根 `pnpm build` / `pnpm test`：**当前被并行开发中的其他包 WIP 拉红** —— `@dlc/orc-config#build`（`config-service.ts` 缺 `@dlc/contracts-internal` 依赖 + `template-repository.ts` TS2532，均为该包并行 agent 未完成步骤）与 `@dlc/orc-flow#test`（state-machine/flow-engine 4 个语义用例失败，该包 WIP）。均与本包改动无关（本包在根管线中 build/lint/test 全绿；失败文件均为其他 agent 未跟踪的新增文件）。建议：P2 补 `@dlc/contracts-internal` workspace 依赖（同本包做法），P1 修复其语义用例。

# P5 M-ORC-04 产物契约库（存）— 实现报告

包：`packages/orc-artifact`（`@dlc/orc-artifact`）
实现：`ArtifactStore` 接缝（put / resolve / head / delete）+ 抽象存储后端（InMemory / FileSystem）+ **元数据仓储抽象（InMemory / Postgres，DB 接线第二步）**
依据：`DEVELOPMENT.md`、`contracts-internal/src/seams.ts`（ArtifactStore 冻结接缝）、`contracts/src/generated/types.ts`（ArtifactRef/MetaHeader）、`接缝设计-编排层与引擎契约-v0.3.md` §契约#2、`reports/Phase3-架构模式选择-系统架构师-pattern卡片.md` PD-04（不可变版本化）、`数据模式选型-Phase3第1轮.md` PD-S1（路径规范 `artifacts/{projectId}/{stageId}/{artifactId}@{version}.{ext}`）、`packages/orc-config/src/postgres-template-repository.ts`（第一步 Postgres 接线样板）。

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

## 5. 单测覆盖（vitest，78 用例全绿）

- `src/version.test.ts`（8）：版本格式校验、单段/多段递增、进位、非法格式抛错。
- `src/storage.test.ts`（15）：两个后端 put/get/exists/delete、覆盖写、缺失键抛 `ArtifactNotFoundError`、幂等删除、非法键抛 `ArtifactKeyError`、FS 落盘路径验证、键越界防护 —— **参数化（describe.each）在两端运行，即"两个 StorageBackend 行为一致"的验证**。
- `src/store.test.ts`（41）：checksum 幂等（同内容不重写/跨表示 string↔Uint8Array 幂等/换 uri 仍幂等）、变化→版本递增+checksum 更新+uri 版本化重写、v1→v2→v3 链、semver 端到端 v1.0.0→v1.1.0、占位符/非版本化 uri 派生、based_on 血缘保留（幂等重放 + 变化时覆盖/追加/沿用）、producedBy/version/stage 保留、head/resolve/delete 全路径、resolve 篡改→`ArtifactChecksumError`、缺失→`ArtifactNotFoundError`、put 非法版本/空 artifactId 抛错、二进制内容 —— **同一组用例在两个后端参数化运行**。
- `src/postgres-artifact-metadata.test.ts`（8，真实 Postgres 集成）：set→get 往返（meta_header JSONB 深层相等）、UPSERT 幂等覆盖（行数不增）、produced_by 可空、delete 幂等、复杂 based_on JSONB 往返、**持久化验证（新 Pool 新实例可读 + 直查库佐证）**、构造注入（连接串/配置对象/注入 Pool + close 只释放自建 Pool）、无参构造 DATABASE_URL 兜底。
- `src/store-postgres.test.ts`（6，真实 Postgres 集成）：put→head（元数据落 Postgres）、put 幂等（版本不递增）、内容变化→版本递增+uri 重写+血缘经 DB 保留、**持久化验证（新实例新内容后端 head 仍读到）**、**重启后版本链延续（v1→v2 基于库中记录递增）**、delete 移除元数据行且幂等。

## 6. TODO(seams) 与发现的问题

1. **`ArtifactResolveResult.content: string`（接缝）**：二进制产物 resolve 只能按 UTF-8 解码（有损）；字节在存储中完整保留，仅接缝返回面受限。`src/store.ts` 已加 `// TODO(seams)`：建议接缝改为 `string | Uint8Array`，由集成阶段主 agent 裁决。
2. **`delete(ref)` 签名（观察，非阻塞）**：实际只用到 `artifactId` 与最新记录的 uri，传完整 `ArtifactRef` 略冗余（`delete(artifactId: string)` 即可）；未改接缝，仅记录。
3. **`head` 无 `size` 字段**：PD-S1 建议 head 含 size，但冻结接缝为 `{exists, checksum?, version?}`，以接缝为准。
4. **版本格式严格性**：`put` 拒绝非 `vN`/`vM.N[.P…]` 版本串（首写即校验）——若未来需要任意版本标签（如 `draft`），需放宽并定义递增规则，留给集成阶段。

## 7. 集成阶段遗留（MVP 范围外，本包已按接口隔离）

- **元数据持久化已可注入**（DB 接线第二步，见 §9）：默认 InMemory（单测/单进程），注入 `PostgresArtifactMetadataStore` 即落库。仍遗留：**读模型**（按 type/stage/时间范围/血缘查询的只读投影，表已平铺 type/stage 标量列便于加索引）、**多实例一致性与 DB 租约**（并发写同 artifactId 的锁语义留集成阶段）、**审计流**（元数据变更事件/历史版本行的完整审计，当前只有最新记录 + StorageBackend 历史内容键）。
- **并发写同一 artifactId 无锁**：依赖 Temporal 活动级串行 / 集成阶段 DB 租约（AT-4 边车禁自建锁同理）。
- **孤儿/缺失对账 + GC**：delete 只移除当前版本内容键，历史版本键成为孤儿；Phase6 FR050708 对账 job 属主即 M-ORC-04，本包未实现。
- **真实 S3/MinIO**：按 PD-S1 演进（本地 FS → MinIO/S3 兼容 → 云 OSS），本阶段用内存/文件系统 stub，不起真实 S3。

## 8. 验证结果

- `pnpm --dir packages/orc-artifact test`：5 文件 / 78 用例全绿（64 原有 + 14 新增；含真实 Postgres 集成与持久化验证）。
- `pnpm --dir packages/orc-artifact lint`：零错误（含 AT-1 边界规则）。
- `pnpm --dir packages/orc-artifact build`：通过，dist 干净（测试文件已从编译排除；`src/sql` 随 build cpSync 到 `dist/sql`，DDL 真源运行时读取）。
- 根 `pnpm lint`：11/11 包成功；根 `pnpm build`：11/11 成功；根 `pnpm test`：22/22 成功。
- `pnpm arch:check`：**6/6 PASS**（AT-1~AT-6）。

## 9. DB 接线第二步：ArtifactStore 元数据接 Postgres

> 复用第一步（`packages/orc-config` 的 `PostgresTemplateRepository`）的接线模式：构造注入 Pool/连接串/无参自建（DATABASE_URL 优先）、幂等建表（DDL 真源在 `src/sql/`、build 时随包复制、运行时读取）、注入 Pool 由组合根管理 `close()`。

### 9.1 元数据仓储抽象（`src/artifact-metadata.ts`）

```ts
interface ArtifactMetadataStore {
  get(artifactId: string): Promise<ArtifactRef | undefined>; // 最新记录
  set(artifactId: string, ref: ArtifactRef): Promise<void>;  // 幂等覆盖
  delete(artifactId: string): Promise<void>;                 // 幂等删除
}
```

- `InMemoryArtifactMetadataStore`：进程内 Map，**行为即原 ArtifactStoreImpl.registry 语义**（put 幂等/版本递增/head/delete 全部不变）。
- `ArtifactStoreImpl` 构造改为 `(storage: StorageBackend, metadata?: ArtifactMetadataStore)`，缺省 `new InMemoryArtifactMetadataStore()` —— **向后兼容**，现有测试零改动（64 用例全绿）；`registry` 的同步读写全部替换为 `await this.metadata.get/set/delete`（put 幂等判断、head、delete 均异步化）。

### 9.2 artifact_meta 表结构（`src/sql/001-artifact-meta.sql`，DDL 真源）

```sql
CREATE TABLE IF NOT EXISTS artifact_meta (
  artifact_id  text   NOT NULL,
  type         text   NOT NULL,   -- ArtifactRef.type（契约#2 联合，平铺便于索引）
  stage        text   NOT NULL,
  version      text   NOT NULL,
  uri          text   NOT NULL,
  checksum     text   NOT NULL,
  produced_by  text,              -- ArtifactRef.producedBy? 可空
  meta_header  jsonb  NOT NULL,   -- MetaHeader（based_on 嵌套）JSON.stringify / pg 自动解析
  PRIMARY KEY (artifact_id)       -- 一行 = 一个 artifactId 的**最新**记录（head 语义）
);
```

### 9.3 UPSERT（`PostgresArtifactMetadataStore.set`）

`INSERT ... ON CONFLICT (artifact_id) DO UPDATE SET type/stage/version/uri/checksum/produced_by/meta_header = EXCLUDED.*` —— 同 artifactId 幂等覆盖：内容变化时 `ArtifactStoreImpl` 先计算新版本再覆盖最新行（行数恒为 1，测试断言佐证）。**版本链语义不变**：历史版本内容键保留在 StorageBackend（不可变版本化），本表只存最新 ref。

### 9.4 元数据 vs 内容分离（Claim Check 保持）

- **内容**：仍走 `StorageBackend`（InMemoryStorage / FileSystemStorage 已外置文件），本任务未触碰。
- **元数据**：`ArtifactRef`（uri/checksum/血缘/版本）可落 Postgres —— `ArtifactStoreImpl` 只通过 `ArtifactMetadataStore` 接口访问，注入 Postgres 实现即"重启不丢"（持久化验证：put 后新 Pool 新实例 head 仍读到；重启后 put 不同内容基于库中 v1 递增为 v2）。
- `head` 只查元数据不触后端；`resolve` 按 uri 取内容（不查元数据）—— 读路径与之前完全一致。

### 9.5 依赖与测试

- 新增依赖：`pg`（dependencies）、`@types/pg` / `@types/node`（devDependencies）；lockfile 仅增本包 importer 条目。
- 测试（真实 Postgres，env `TEST_DATABASE_URL` 优先，缺省本地开发库）：`src/postgres-artifact-metadata.test.ts`（8，仓储级）+ `src/store-postgres.test.ts`（6，Store 级）。两个文件共享 `artifact_meta` 表，`vitest.config.ts` 设 `fileParallelism: false` 串行执行避免跨文件竞态（并行 worker 各自 DELETE/写入会互相污染断言）。
- 遗留 TODO：**读模型**（type/stage/时间范围/血缘查询的只读投影，标量列已平铺待加索引）、**审计**（历史版本行/元数据变更事件流，当前只有最新记录）、多实例一致性（DB 租约）—— 均建议**复用本模式**（`ArtifactMetadataStore` 抽象 + Postgres 实现 + `ensureXxxSchema` 幂等建表），留集成阶段主 agent 裁决。

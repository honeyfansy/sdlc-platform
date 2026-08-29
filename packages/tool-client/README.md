# @dlc/tool-client

工具层共享包（M-TOOL-01）：**真实边车 HTTP 客户端**（`SidecarHttpClient`），实现
`@dlc/contracts-internal` 的 `ToolExecutor` 接缝（`executeStage` / `health`），把编排层
与 Python 边车（`packages/sidecar`，`POST /v1/stages/run` + `GET /v1/health`）对接。

## 定位

- **从 `@dlc/api` 下沉的共享叶子包**：api 与 worker 两个组合根都可 import（此前 SidecarHttpClient
  留在 api 包内，worker 无法使用，只能退而用 `StubToolExecutor` 假结果）。
- **依赖边界（AT-1）**：只 import `@dlc/contracts`（数据契约 + L1 校验器）与
  `@dlc/contracts-internal`（`ToolExecutor` / `ToolHealth` 接口，`import type`）；不 import 任何
  orc-* 实现，不 import 其他组合根。
- **行为零改动**：HTTP 契约对齐、错误语义（`SidecarHttpError` / `SidecarProtocolError`）、
  测试全部自 api 原样下沉，仅换包位置。

## 导出

```ts
export {
  SidecarHttpClient,      // implements ToolExecutor（executeStage / health）
  SidecarHttpError,       // 非 2xx：status + body 摘要
  SidecarProtocolError,   // 2xx 但响应体非法（非 JSON / L1 校验不过）
  type SidecarClientOptions, // { fetchImpl?, timeoutMs? }
} from '@dlc/tool-client';
```

## 用法

### api（组合根，re-export 保持对外 API 兼容）

```ts
// packages/api/src/index.ts 内：SidecarHttpClient 等从本包 re-export
export { SidecarHttpClient, SidecarHttpError, SidecarProtocolError, type SidecarClientOptions } from '@dlc/tool-client';

// packages/api/src/compose.ts：assemble({ sidecarBaseUrl }) 即切换真实边车
import { SidecarHttpClient } from '@dlc/tool-client';
// toolExecutor = options.sidecarBaseUrl ? new SidecarHttpClient(options.sidecarBaseUrl) : new MockToolExecutor()
```

### worker（Temporal worker，默认装配即真实边车）

```ts
// packages/worker/src/worker.ts：defaultActivityDeps() 已切到真实边车
import { SidecarHttpClient } from '@dlc/tool-client';

export function defaultActivityDeps(): ActivityDeps {
  // baseUrl 缺省读 env DLC_SIDECAR_BASE → http://localhost:8000；构造不发网络请求
  return { toolExecutor: new SidecarHttpClient(), /* ... */ };
}
```

`StubToolExecutor`（确定性 SUCCESS 占位）仍在 worker 保留导出，供测试/确定性回退使用；
worker 集成测试经 `setActivityDeps` 注入内存 mock，不起真实边车。

## 遗留 TODO

- [ ] `assemble({ sidecarBaseUrl })` / `defaultActivityDeps()` 缺省已接真实边车；`server.ts`
      bootstrap 是否显式传 baseUrl 待集成阶段定（缺省走 env / localhost:8000）。
- [ ] 真实边车（Python）起后补一个不注入 fetchImpl 的冒烟联调（可选，勿进单测）。
- [ ] 超时/重试策略（当前单次 30s 超时，无重试）如集成阶段需要可在 `SidecarClientOptions` 扩展，
      需先更新本包测试再改实现。

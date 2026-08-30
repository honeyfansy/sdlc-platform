# @dlc/plugin-runtime

Cordis 式插件化运行时地基：证明「运行时插件系统」在 sdlc-platform 能落地，并给出第一个
可替换 seam 的完整闭环。设计决策见 [ADR-plugin-runtime.md](./ADR-plugin-runtime.md)。

## 组成

```
src/
  boot.ts          最小启动胶水：new Context → Loader → include/group builtin →
                   mountRootInclude → await → 激活审计（pending 点名缺服务 / failed 抛原始堆栈）
  dump-config.ts   离线复算组合树（与 boot 共用 include 的 patch 算法，!!js 不求值原样打印）
  cli.ts           最小 CLI：--dump-config / --boot / --patch <file>
  seam-example/    execution seam 三件套：Definition(execution.ts) + Provider(provider-mock.ts)
                   + Consumer(consumer.ts, inject:['execution'])
config/
  empty.cordis.yml     空 profile 根（条目列表 []）
  demo.cordis.patch.yml  demo 组合层：insert Provider + Consumer（含 !!js 表达式演示）
vendor/             本地 vendor 的 cordis 系依赖（file: 相对引用，不依赖 registry）
ADR-plugin-runtime.md  决策记录
```

## 快速验证

```sh
pnpm --filter @dlc/plugin-runtime exec tsx src/cli.ts --dump-config   # 组合树（可加载 YAML）
pnpm --filter @dlc/plugin-runtime exec tsx src/cli.ts --boot          # 真实 boot，seam 闭环
SDLC_DEMO_LABEL=prod pnpm --filter @dlc/plugin-runtime exec tsx src/cli.ts --boot  # !!js 惰性求值
```

## 约定（新增 seam 的最小动作）

1. `src/seam-example/<name>.ts`：`export abstract class <Name>Runtime extends Service`，
   `super(ctx, '<key>')` + `declare module '@deepseek-ai/cordis'` 补 `ctx.<key>` 类型；
2. Provider：实现类 `export default`（loader 的 unwrapExports 取 default）；
3. Consumer：`{ name, inject: ['<key>'], apply(ctx, config) }`，`export default`；
4. 在 patch 文件 insert 行：`name: '../src/seam-example/<file>.ts'`（相对 config/ 目录）。

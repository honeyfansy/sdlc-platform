/**
 * @dlc/baseline-scripts — 基线三选一自动计算脚本（WBS 2.4）。
 *
 * 零依赖 CLI（Node >= 24 直接跑 .ts，type stripping；不 import 任何 @dlc/* / 三方库）：
 * 把「基线三选一结果 + 度量快照」物化为可复算 BaselineFile JSON（存为文件后，
 * 随时可重算同口径数字）。
 *
 * 用法：
 *   node src/cli.ts --strategy <A|B|C> --metric <name> <value> [--metric <name> <value> ...]
 *   node src/cli.ts --help
 *
 * 示例：
 *   node src/cli.ts --strategy C --metric traceability 85 --metric defectLeakage 12
 *   # → 打印 BaselineFile JSON（strategy=C 时 note 标注"混合基线"）
 */
import { buildBaselineFileFromStrategy } from './index.ts';
import type { BaselineStrategy } from './index.ts';

const USAGE = `基线三选一自动计算脚本（WBS 2.4）— 度量基线实物化

用法：
  node src/cli.ts --strategy <A|B|C> --metric <name> <value> [--metric <name> <value> ...]
  node src/cli.ts --help

选项：
  --strategy <A|B|C>   基线策略三选一：
                         A = 历史缺陷库回溯（优先）
                         B = 人工快照 ≥2 周
                         C = 首双周显式基线（标"混合"）
  --metric <name> <value>  度量快照键值对，可重复（如 --metric traceability 85）。
                         name 须为标识符（/^[A-Za-z][A-Za-z0-9_]*$/），value 须为数字。
  --help                打印本用法并退出。

输出：
  标准输出打印 BaselineFile JSON（可复算基线文件内容；重定向到文件即物化基线）。

示例：
  node src/cli.ts --strategy C --metric traceability 85 --metric defectLeakage 12 > baseline.json
`;

const STRATEGY_RE = /^[ABC]$/;
const METRIC_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

interface CliOptions {
  strategy: BaselineStrategy;
  metrics: Record<string, number>;
}

function fail(message: string): never {
  process.stderr.write(`错误：${message}\n\n${USAGE}`);
  process.exit(1);
}

/** 解析 argv（零依赖手写解析；不引三方 CLI 库） */
function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { strategy: 'C', metrics: {} };
  let hasStrategy = false;
  let i = 0;

  if (argv.length === 0) fail('缺少 --strategy <A|B|C>');

  while (i < argv.length) {
    const arg = argv[i] as string;
    if (arg === '--strategy') {
      const value = argv[i + 1];
      if (value === undefined || !STRATEGY_RE.test(value)) {
        fail(`--strategy 需要一个取值（A|B|C）`);
      }
      options.strategy = value as BaselineStrategy;
      hasStrategy = true;
      i += 2;
      continue;
    }
    if (arg === '--metric') {
      const name = argv[i + 1];
      const rawValue = argv[i + 2];
      if (name === undefined || rawValue === undefined) {
        fail(`--metric 需要 <name> <value> 两个参数`);
      }
      if (!METRIC_NAME_RE.test(name)) {
        fail(`度量名不合法：${name}（须匹配 /^[A-Za-z][A-Za-z0-9_]*$/）`);
      }
      const value = Number(rawValue);
      if (!Number.isFinite(value)) {
        fail(`度量值不是有限数字：${rawValue}`);
      }
      options.metrics[name] = value;
      i += 3;
      continue;
    }
    fail(`未知参数：${arg}`);
  }

  if (!hasStrategy) fail('缺少 --strategy <A|B|C>');
  return options;
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    process.exit(argv.length === 0 ? 1 : 0);
  }

  const { strategy, metrics } = parseArgs(argv);
  const file = buildBaselineFileFromStrategy({ strategy, metrics });
  process.stdout.write(`${JSON.stringify(file, null, 2)}\n`);
}

main();

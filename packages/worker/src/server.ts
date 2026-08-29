/**
 * @dlc/worker 进程入口（真实 Temporal server 联调）。
 *
 * 连 Temporal frontend → createWorker（注册 activity + 打包 workflow）→ worker.run() 阻塞轮询。
 * 容器/本地启动：`node dist/server.js`（见 部署-测试环境-docker-compose.md）。
 *
 * env：
 *   TEMPORAL_ADDRESS     Temporal frontend gRPC 地址（默认 127.0.0.1:7233）
 *   TEMPORAL_NAMESPACE   namespace（默认 default，与 client 一致）
 *   TEMPORAL_TASK_QUEUE  taskQueue（默认 dlc-task-queue，与 client 一致）
 */
import { NativeConnection } from '@temporalio/worker';
import { createWorker } from './worker.js';

const address = process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233';
const namespace = process.env.TEMPORAL_NAMESPACE ?? 'default';
const taskQueue = process.env.TEMPORAL_TASK_QUEUE ?? 'dlc-task-queue';

try {
  const connection = await NativeConnection.connect({ address });
  console.log(
    `[@dlc/worker] connected to Temporal ${address} (namespace=${namespace}, taskQueue=${taskQueue})`,
  );
  const worker = await createWorker({ connection, namespace, taskQueue });
  console.log('[@dlc/worker] worker ready, polling...');
  await worker.run(); // 阻塞直到 shutdown
} catch (err) {
  console.error('[@dlc/worker] failed to start:', err);
  process.exit(1);
}

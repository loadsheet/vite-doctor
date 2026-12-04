import { parentPort, workerData } from "node:worker_threads";
import {
  runFileRuleShard,
  type FileRuleWorkerMessage,
  type FileRuleWorkerPlan,
} from "./core/internal/file-rule-shards.js";
import { viteDoctorExtensions } from "./doctor.js";

if (!parentPort) throw new Error("file-rules-worker runs only as a worker thread.");
const port = parentPort;
// The Doctor Run starts this worker with its shard plan; Node types workerData as any.
const plan = workerData as FileRuleWorkerPlan;
const send = (message: FileRuleWorkerMessage) => port.postMessage(message);

try {
  await runFileRuleShard(
    plan,
    await viteDoctorExtensions({ root: plan.root, framework: plan.framework }),
    send,
  );
} catch (error) {
  send({ error: error instanceof Error ? error.message : String(error) });
} finally {
  port.close();
}

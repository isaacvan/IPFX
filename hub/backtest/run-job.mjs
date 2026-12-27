// Runs one evaluation on its own thread, so the approval page stays responsive while a test grinds through years of minutes.
import { workerData, parentPort } from 'node:worker_threads';
import { evaluate, feedback } from './evaluate.mjs';

try {
  const result = evaluate(workerData.spec, { dataDir: workerData.dataDir, trials: workerData.trials });
  parentPort.postMessage({ ok: true, result, note: feedback(result) });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String(e.message || e) });
}

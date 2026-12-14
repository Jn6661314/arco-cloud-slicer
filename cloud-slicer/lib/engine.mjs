// Engine host wrapper: one worker thread per job queue slot, protocol v2 via nodeWorkerTransport.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { EngineConnection, nodeWorkerTransport } from '../engine/protocol/pdist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, '..', 'engine', 'muon3d-slicer-engine-0.6.0-m1.9');
const manifest = JSON.parse(fs.readFileSync(path.join(DIST, 'manifest.json'), 'utf8'));

export async function createEngineSession(onLog = () => {}) {
  const worker = new Worker(pathToFileURL(path.join(DIST, manifest.host.file)));
  const connection = new EngineConnection(nodeWorkerTransport(worker));
  let closed = false;

  worker.on('error', (e) => onLog('worker error: ' + e.message));
  const hello = await connection.open({ name: 'arco-cloud-slicer', version: '1.0.0' });
  await connection.request('load', { variant: 'st' });
  onLog(`engine ${hello.engine.version} / Orca ${hello.engine.orca.version}`);

  return {
    hello,
    connection,
    async slice({ configs, objects, output = { toolpaths: false, toolpathExtras: false } }, hooks = {}) {
      if (closed) throw new Error('engine session closed');
      return connection.request('slice', { configs, objects, output }, hooks);
    },
    close() {
      if (closed) return;
      closed = true;
      try { connection.close(); } catch {}
      try { worker.terminate(); } catch {}
    },
  };
}

// Simple serial queue: slices are CPU-heavy, run one at a time to bound memory in the sandbox.
const queue = [];
let running = false;
const CONCURRENCY = 1;
let active = 0;

async function drain() {
  while (queue.length && active < CONCURRENCY) {
    const job = queue.shift();
    active++;
    running = true;
    let session;
    try {
      session = await createEngineSession(job.onLog);
      const result = await session.slice(job.request, {
        onProgress: (p) => job.onProgress?.(p),
        onWarning: (w) => job.onWarning?.(w),
      });
      job.resolve(result);
    } catch (e) {
      job.reject(e);
    } finally {
      session?.close();
      active--;
      if (!queue.length) running = false;
    }
  }
}

export function enqueueSlice(request, hooks = {}) {
  return new Promise((resolve, reject) => {
    queue.push({ request, resolve, reject, ...hooks });
    drain();
  });
}

export function queueStatus() { return { queued: queue.length, active, running }; }

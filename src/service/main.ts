// Started by OpenChamber with the app's own runtime (Node, Electron as Node, or Bun).
// Listens on 127.0.0.1 only; the host proxies the section's requests and adds the token.
import http from 'node:http';

import { createCpuMemCollector } from './collectors/cpu-mem.ts';
import { readDisks } from './collectors/disks.ts';
import { createDetailsCollector } from './collectors/details.ts';
import { createGpuCollector } from './collectors/gpu.ts';
import { createHelper } from './collectors/windows.ts';
import { currentPlatform, detectContainer } from './env.ts';
import { createChosenPace, readSavedPace } from './chosen-pace.ts';
import { createSampler } from './sampler.ts';
import { intervalFrom } from '../shared/stats.ts';

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
if (!port || !token) {
  console.error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  process.exit(1);
}

const platform = currentPlatform();
const container = await detectContainer(platform);
const now = () => Date.now();
const helper = platform === 'win32' ? createHelper() : null;

const chosenPace = createChosenPace(() => readSavedPace(process.env), now);

const sampler = createSampler({
  now,
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
  platform,
  container,
  cpuMem: createCpuMemCollector(platform, container, now),
  gpu: createGpuCollector(platform, helper),
  disks: () => readDisks(platform, container, helper),
  details: createDetailsCollector(platform, helper),
  stopHelpers: () => helper?.stop(),
});

const send = (res: http.ServerResponse, status: number, body: object): void => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    send(res, 401, { error: 'unauthorized' });
    return;
  }
  const { pathname, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (pathname === '/health') {
    send(res, 200, { ok: true });
    return;
  }
  if (pathname === '/stats' && req.method === 'GET') {
    chosenPace(intervalFrom(searchParams.get('interval'))).then(
      (interval) => sampler.stats(searchParams.get('details') === '1', interval),
    ).then(
      (stats) => send(res, 200, stats),
      () => send(res, 503, { error: 'not-ready' }),
    );
    return;
  }
  send(res, 404, { error: 'not-found' });
});

const shutdown = () => {
  sampler.stop();
  server.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(port, '127.0.0.1');

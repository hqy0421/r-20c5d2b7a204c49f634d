// End-to-end verification for the hot/cold station routing requirements.
// Runs the real production build in headless Chromium and drives the same
// StudioSession the UI uses (exposed as window.WorkerCurve.session).
//
//   node scripts/station-check.mjs [evidence-path]
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startServer } from './serve.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = join(root, '.local');
const candidates = [
  process.env.WORKERCURVE_CHROMIUM,
  '/usr/local/bin/solocoder-chromium',
  '/usr/bin/chromium',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
let executable;
for (const path of candidates) {
  if (await access(path).then(() => true, () => false)) {
    executable = path;
    break;
  }
}
if (!executable) throw new Error('No local Chromium executable found');

const build = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: root, stdio: 'inherit' });
if (build.status !== 0) throw new Error('Production build failed');

await mkdir(out, { recursive: true });
const profile = await mkdtemp(join(out, 'station-check-'));
const requests = [];
const { server, manifest, url } = await startServer(0, requests);
const workerUrls = [];
const pageErrors = [];
let context;

const pathsSince = i => requests.slice(i).map(request => request.path);

try {
  context = await chromium.launchPersistentContext(profile, {
    executablePath: executable,
    headless: true,
    viewport: { width: 1480, height: 1100 },
  });
  context.setDefaultTimeout(30000);
  const page = context.pages()[0] ?? await context.newPage();
  page.on('worker', worker => workerUrls.push(new URL(worker.url()).pathname));
  page.on('pageerror', error => pageErrors.push(error.message));

  const noticeText = () => page.locator('#studio-notice').textContent();
  const waitNotice = (value, isRegex = false) => page.waitForFunction(
    ({ value, isRegex }) => {
      const text = document.getElementById('studio-notice').textContent;
      return isRegex ? new RegExp(value).test(text) : text === value;
    },
    { value, isRegex },
    { timeout: 20000 },
  );

  await page.goto(url, { waitUntil: 'networkidle' });
  assert.deepEqual(pageErrors, [], 'page errors on load');
  const bootPaths = pathsSince(0);
  assert.ok(bootPaths.includes('/' + manifest.app));
  assert.ok(bootPaths.every(path => !/station-|worker-kernel-|page-kernel-/.test(path)),
    'no kernel/station asset may load before a real operation');
  assert.equal(workerUrls.length, 0);

  // The scenario uses the two-plate Register sheet: exactly two jobs, one per
  // pool station on a fresh idle pool.
  await page.locator('#drawing-sample').selectOption('register');
  await page.waitForFunction(() => globalThis.WorkerCurve?.session?.desk?.document?.id === 'register');
  await page.locator('#grade').selectOption('press');

  // --- 1. Explicit preheat really loads both Worker kernels ---------------
  const beforePreheat = requests.length;
  await page.locator('#preheat-workers').click();
  await waitNotice('Worker kernels preheated');
  const preheatPaths = pathsSince(beforePreheat);
  const preheatState = await page.evaluate(() => {
    const s = globalThis.WorkerCurve.session;
    return {
      slots: s.pool.status().slots,
      ledgerRows: s.ledger.rows.length,
      tickets: s.queue.entries.length,
    };
  });
  assert.ok(preheatPaths.some(path => /\/assets\/station-/.test(path)),
    'preheat must create the Worker realm bootstrap: ' + preheatPaths.join(','));
  assert.ok(preheatPaths.some(path => path.includes('worker-kernel-')),
    'preheat must actually import the Worker kernel: ' + preheatPaths.join(','));
  assert.ok(workerUrls.length >= 2, 'two Worker realms should exist');
  assert.deepEqual(preheatState.slots.map(slot => [slot.number, slot.warm, slot.cold, slot.started]),
    [[1, true, false, true], [2, true, false, true]]);
  assert.equal(preheatState.ledgerRows, 0, 'preheat must not create a proof score');
  assert.equal(preheatState.tickets, 0, 'preheat must not create a cutting ticket');
  assert.deepEqual(pageErrors, []);

  // --- 2. Rebuild station 2 only: it goes cold, station 1 stays hot -------
  await page.locator('#rebuild-station-2').click();
  await waitNotice('Station 2 rebuilt', true);
  const rebuiltState = await page.evaluate(() => globalThis.WorkerCurve.session.pool.status().slots
    .map(slot => ({ number: slot.number, warm: slot.warm, cold: slot.cold, started: slot.started })));
  assert.deepEqual(rebuiltState, [
    { number: 1, warm: true, cold: false, started: true },
    { number: 2, warm: false, cold: true, started: false },
  ]);

  // --- 3. The first real proof after rebuild is a 1-hot + 1-cold mix ------
  const beforeProof = requests.length;
  await page.locator('#trace-drawing').click();
  await waitNotice('Tracing complete');
  const proofState = await page.evaluate(() => {
    const s = globalThis.WorkerCurve.session;
    const row = s.ledger.latest();
    return {
      ledgerRows: s.ledger.rows.length,
      tickets: s.queue.entries.length,
      mode: row?.mode,
      combinationKey: row?.combinationKey,
      combinationSlots: row?.combination?.slots,
      traces: s.proof?.traces?.map(trace => ({ slot: trace.slot, cold: trace.cold, mode: trace.mode })),
      pool: s.pool.status().slots.map(slot => ({ number: slot.number, warm: slot.warm, completed: slot.completed })),
    };
  });
  const proofPaths = pathsSince(beforeProof);
  assert.equal(proofState.mode, 'worker');
  assert.equal(proofState.combinationKey, 'worker|1W,2C');
  assert.deepEqual(proofState.combinationSlots, [{ slot: 1, cold: false }, { slot: 2, cold: true }]);
  assert.deepEqual(proofState.traces, [
    { slot: 1, cold: false, mode: 'worker' },
    { slot: 2, cold: true, mode: 'worker' },
  ]);
  assert.ok(proofPaths.some(path => /\/assets\/station-/.test(path)), 'rebuilt station fetches a new bootstrap');
  assert.ok(proofPaths.some(path => path.includes('worker-kernel-')),
    'rebuilt cold station must reload the kernel: ' + proofPaths.join(','));
  assert.deepEqual(proofState.pool.map(slot => [slot.number, slot.warm, slot.completed]),
    [[1, true, 1], [2, true, 1]], 'both stations completed one plate and are warm afterwards');
  assert.equal(proofState.ledgerRows, 1, 'the one real proof creates exactly one score');
  assert.equal(proofState.tickets, 0, 'tracing must not issue a cutting ticket');

  // --- 4. Seed the routing trap: fast all-hot history, slow mixed history ---
  const seeded = await page.evaluate(() => {
    const s = globalThis.WorkerCurve.session;
    const plan = {
      drawingId: s.desk.document.id,
      revision: s.desk.revision,
      quality: s.quality,
      runId: 'seed-combo',
    };
    const measurement = wallMs => ({
      wallMs, p95FrameMs: 20, p50FrameMs: 16, maxFrameMs: 20, missedFrames: 0,
      longMs: 0, longTaskSupported: true, visible: true, frameCount: 4,
      frameIntervals: [16, 16, 16], longTasks: [], resources: [],
      start: 0, end: wallMs,
    });
    const hotHot = [{ mode: 'worker', slot: 1, cold: false }, { mode: 'worker', slot: 2, cold: false }];
    const warmCold = [{ mode: 'worker', slot: 1, cold: false }, { mode: 'worker', slot: 2, cold: true }];
    for (let i = 0; i < 5; i++) {
      s.ledger.append(plan, 'main', { runId: plan.runId, samples: 1, traces: [] }, measurement(100));
    }
    for (let i = 0; i < 5; i++) {
      s.ledger.append(plan, 'worker', { runId: plan.runId, samples: 1, traces: warmCold }, measurement(900 + i));
    }
    for (let i = 0; i < 5; i++) {
      s.ledger.append(plan, 'worker', { runId: plan.runId, samples: 1, traces: hotHot }, measurement(10 + i));
    }
    // The next operation rebuilds station 2, so the combination to route for
    // is exactly one warm + one cold station.
    const mixCombo = [{ slot: 1, cold: false }, { slot: 2, cold: true }];
    return {
      plan,
      mixCombo,
      legacyMode: s.ledger.choose(plan).mode,
      comboChoice: s.ledger.choose(plan, mixCombo),
    };
  });
  assert.equal(seeded.legacyMode, 'worker', 'aggregate all-hot history would naively pick worker');
  assert.equal(seeded.comboChoice.mode, 'main', 'the actual mixed combo is slower and must route to main');
  assert.equal(seeded.comboChoice.lanes.worker.medianCost, 902);
  assert.equal(seeded.comboChoice.lanes.main.medianCost, 100);

  // Rebuild station 2 again so the upcoming auto proof is really 1-hot+1-cold.
  await page.locator('#rebuild-station-2').click();
  await waitNotice('Station 2 rebuilt', true);
  const mixNow = await page.evaluate(() => globalThis.WorkerCurve.session.pool.combinationForPlan(
    { jobs: globalThis.WorkerCurve.session.desk.document.layers.filter(l => l.visible) },
  ));
  assert.deepEqual(mixNow, [{ slot: 1, cold: false }, { slot: 2, cold: true }]);

  // --- 5. Auto routing on the real session picks main for the slow mix -----
  const beforeAuto = requests.length;
  await page.locator('#lane').selectOption('auto');
  await page.locator('#trace-drawing').click();
  await waitNotice('Tracing complete');
  const autoState = await page.evaluate(() => {
    const s = globalThis.WorkerCurve.session;
    const row = s.ledger.latest();
    return { mode: row?.mode, combinationKey: row?.combinationKey, tickets: s.queue.entries.length, rows: s.ledger.rows.length };
  });
  const autoPaths = pathsSince(beforeAuto);
  assert.equal(autoState.mode, 'main', 'session auto routing must honor the mixed-combo cohort');
  assert.ok(autoPaths.some(path => path.includes('page-kernel-')), 'main lane loads the page kernel');
  assert.ok(!autoPaths.some(path => /station-|worker-kernel-/.test(path)),
    'routing to main must not touch Worker stations: ' + autoPaths.join(','));
  assert.equal(autoState.tickets, 0, 'no ticket is created by tracing or preheating');
  assert.deepEqual(pageErrors, []);

  const evidence = {
    executable,
    url,
    manifest: { app: manifest.app, worker: manifest.worker },
    workerUrls,
    preheatPaths,
    rebuiltState,
    proofState,
    proofPaths,
    seeded,
    mixNow,
    autoState,
    autoPaths,
    pageErrors,
    requests: requests.map(request => request.path),
  };
  const target = process.argv[2] ? resolve(process.argv[2]) : join(out, 'station-check.json');
  await writeFile(target, JSON.stringify(evidence, null, 2) + '\n');
  console.log('PASS station hot/cold flow: preheat loads kernels without scores/tickets;');
  console.log('       rebuild isolates one cold station; mixed combo routes by its own cohort;');
  console.log('       slow mixed history (' + seeded.comboChoice.lanes.worker.medianCost + ' ms) beats all-hot trap ->', autoState.mode);
  console.log(target);
} finally {
  await context?.close();
  await new Promise(resolve => server.close(resolve));
}

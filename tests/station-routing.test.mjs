import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunLedger, normalizeCombination } from '../timing/ledger.js';
import { StationPool } from '../execution/pool.js';
import { planRun } from '../execution/plan.js';
import { registerSheet } from '../artwork/samples.js';
import { encodePlate } from '../geometry/packet.js';
import { StudioSession } from '../studio/session.js';

class FakeStation {
  constructor() {
    this.messages = [];
    this.closed = false;
  }

  postMessage(message, transfers = []) {
    this.messages.push(structuredClone(message, { transfer: transfers }));
    if (message.kind === 'warm') {
      queueMicrotask(() => {
        if (this.closed) return;
        this.onmessage?.({ data: { kind: 'warmed', warmId: message.warmId, cold: false } });
      });
    }
  }

  deliver(message) {
    this.onmessage({ data: message });
  }

  terminate() {
    this.closed = true;
  }
}

function registerPlan(serial = 1) {
  const document = registerSheet();
  return { document, plan: planRun(document, 1, 'press', serial) };
}

function doneFor(job, trace = {}) {
  return { kind: 'done', id: job.id, runId: job.runId, layerId: job.layerId, result: {}, trace };
}

function submitJob(pool, job, document) {
  return pool.submit(
    job,
    () => encodePlate(document.layers[job.order]),
    new AbortController().signal,
    () => {},
  );
}

test('preheat actually loads the kernel in every station and stays free of proofs and tickets', async () => {
  const endpoints = [];
  const pool = new StationPool(2, () => {
    const station = new FakeStation();
    endpoints.push(station);
    return station;
  });

  const status = await pool.preheat();
  assert.equal(endpoints.length, 2);
  assert.deepEqual(endpoints.map(station => station.messages.map(message => message.kind)), [
    ['warm'],
    ['warm'],
  ]);
  assert.deepEqual(status.slots.map(slot => [slot.number, slot.warm, slot.cold, slot.started]), [
    [1, true, false, true],
    [2, true, false, true],
  ]);
  assert.equal(pool.slots[0].completed, 0);
  assert.equal(pool.slots[1].completed, 0);

  // Preheating an already warm station is a no-op on the wire.
  await pool.preheat(2);
  assert.equal(endpoints[1].messages.length, 1);

  pool.close();
  assert.ok(endpoints.every(station => station.closed));
});

test('session preheat records no proof score and issues no cutting ticket', async () => {
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  const session = new StudioSession();
  const endpoints = [];
  session.pool = new StationPool(2, () => {
    const station = new FakeStation();
    endpoints.push(station);
    return station;
  });

  assert.equal(session.ledger.rows.length, 0);
  assert.equal(session.queue.entries.length, 0);
  await session.preheat();
  assert.equal(session.ledger.rows.length, 0);
  assert.equal(session.queue.entries.length, 0);
  assert.deepEqual(session.pool.status().slots.map(slot => slot.warm), [true, true]);

  session.rebuildStation(2);
  assert.deepEqual(
    session.pool.status().slots.map(slot => [slot.number, slot.cold, slot.warm]),
    [[1, false, true], [2, true, false]],
  );
  session.dispose();
  assert.ok(endpoints.every(station => station.closed));
});

test('rebuilding one station makes its next job cold while the other hot station stays live', async () => {
  const endpoints = [];
  const pool = new StationPool(2, () => {
    const station = new FakeStation();
    endpoints.push(station);
    return station;
  });
  const { document, plan } = registerPlan(1);
  await pool.preheat();

  const [first, second] = plan.jobs;
  const firstRun = submitJob(pool, first, document);
  const secondRun = submitJob(pool, second, document);
  assert.equal(endpoints[0].messages.at(-1).job.id, first.id);
  assert.equal(endpoints[1].messages.at(-1).job.id, second.id);

  endpoints[0].deliver(doneFor(first, { cold: false }));
  endpoints[1].deliver(doneFor(second, { cold: false }));
  const receiptFirst = await firstRun;
  const receiptSecond = await secondRun;
  assert.equal(receiptFirst.trace.slot, 1);
  assert.equal(receiptSecond.trace.slot, 2);
  assert.deepEqual(pool.status().slots.map(slot => slot.completed), [1, 1]);

  // Rebuild only station 2.
  const rebuilt = pool.rebuild(2);
  assert.equal(rebuilt.number, 2);
  assert.equal(rebuilt.cold, true);
  assert.equal(endpoints[1].closed, true);
  const warmStation = endpoints[0];
  assert.equal(pool.status().slots[0].warm, true);
  assert.equal(pool.status().slots[0].completed, 1);

  // The next proof is again a one-warm / one-cold combination.
  const next = registerPlan(2).plan;
  const [third, fourth] = next.jobs;
  const thirdRun = submitJob(pool, third, document);
  const fourthRun = submitJob(pool, fourth, document);

  assert.equal(endpoints.length, 3);
  assert.equal(endpoints[0], warmStation, 'Warm station realm must not be replaced');
  const rebuiltStation = endpoints[2];
  assert.notEqual(rebuiltStation, endpoints[1]);
  assert.equal(endpoints[0].messages.at(-1).job.id, third.id);
  assert.equal(rebuiltStation.messages.at(-1).job.id, fourth.id);

  warmStation.deliver(doneFor(third, { cold: false }));
  rebuiltStation.deliver(doneFor(fourth, { cold: true }));
  const receiptThird = await thirdRun;
  const receiptFourth = await fourthRun;

  assert.equal(receiptThird.trace.slot, 1);
  assert.equal(receiptThird.trace.cold, false);
  assert.equal(receiptFourth.trace.slot, 2);
  assert.equal(receiptFourth.trace.cold, true);
  assert.deepEqual(pool.status().slots.map(slot => slot.completed), [2, 2]);
  // The rebuilt station is warm again once its cold first job has loaded.
  assert.equal(pool.status().slots[1].warm, true);

  pool.close();
});

test('combinationForPlan reports the actual upcoming hot/cold mix', () => {
  const pool = new StationPool(2, () => new FakeStation());
  assert.deepEqual(pool.combinationForPlan({ jobs: [{}, {}] }), [
    { slot: 1, cold: true },
    { slot: 2, cold: true },
  ]);
  pool.slots[0].warm = true;
  assert.deepEqual(pool.combinationForPlan({ jobs: [{}, {}] }), [
    { slot: 1, cold: false },
    { slot: 2, cold: true },
  ]);
  assert.deepEqual(pool.combinationForPlan({ jobs: [{}] }), [{ slot: 1, cold: false }]);
  pool.close();
});

function routingLedger() {
  const ledger = new RunLedger();
  const base = { drawingId: 'drawing', revision: 2, quality: 'press', runId: 'base', jobs: [{ samples: 21000 }] };
  let serial = 0;
  const measurement = wallMs => ({ wallMs, p95FrameMs: 20, longMs: 0, visible: true, frameCount: 4 });
  const append = (mode, wallMs, traces, combination) => {
    const runId = 'run-' + (++serial);
    ledger.append(
      { ...base, runId },
      mode,
      { runId, samples: 42000, traces: traces ?? [] },
      measurement(wallMs),
      combination,
    );
  };
  return { ledger, base, append };
}

const HOT_HOT = [
  { mode: 'worker', slot: 1, cold: false },
  { mode: 'worker', slot: 2, cold: false },
];
const WARM_COLD = [
  { mode: 'worker', slot: 1, cold: false },
  { mode: 'worker', slot: 2, cold: true },
];

test('all-hot history must not route a slower one-hot-one-cold combination to workers', () => {
  const { ledger, base, append } = routingLedger();

  // Main-thread comparable score: steady ~100 ms cost.
  append('main', 100);
  append('main', 100);
  append('main', 100);
  // The mixed combination has its own, slower comparable history (~300 ms).
  append('worker', 300, WARM_COLD);
  append('worker', 320, WARM_COLD);
  append('worker', 280, WARM_COLD);
  // All-hot worker history is fast (~11 ms) and newest in the mode cohort.
  append('worker', 10, HOT_HOT);
  append('worker', 12, HOT_HOT);
  append('worker', 11, HOT_HOT);

  // Rows carry the derived combination signature.
  assert.equal(ledger.rows.some(row => row.combinationKey === 'worker|1W,2C'), true);
  assert.equal(ledger.rows.some(row => row.combinationKey === 'worker|1W,2W'), true);

  // Legacy mode-level routing is still worker (the all-hot scores dominate)...
  assert.equal(ledger.choose(base).mode, 'worker');

  // ...but routing for the actual one-hot-one-cold mix picks the main lane,
  // because that combination's own median cost (300) is slower than main (100).
  const mix = [{ slot: 1, cold: false }, { slot: 2, cold: true }];
  const choice = ledger.choose(base, mix);
  assert.equal(choice.mode, 'main');
  assert.equal(choice.lanes.worker.runs, 3);
  assert.equal(choice.lanes.worker.medianCost, 300);
  assert.equal(choice.lanes.main.medianCost, 100);
  assert.equal(choice.combination.key, 'worker|1W,2C');

  // The same decision is reachable through canonical keys, status-like objects
  // and the explicit combination alias.
  assert.equal(ledger.choose(base, 'worker|1W,2C').mode, 'main');
  assert.equal(ledger.choose(base, { slots: mix }).mode, 'main');
  assert.equal(ledger.chooseCombination(base, WARM_COLD).mode, 'main');
  assert.equal(
    ledger.choose(base, { worker: { slots: mix }, main: undefined }).mode,
    'main',
  );
});

test('a faster mixed combination still routes to workers on its own score', () => {
  const { ledger, base, append } = routingLedger();
  append('main', 100);
  append('main', 100);
  append('worker', 50, WARM_COLD);
  append('worker', 60, WARM_COLD);
  append('worker', 55, WARM_COLD);
  const choice = ledger.choose(base, [{ slot: 1, cold: false }, { slot: 2, cold: true }]);
  assert.equal(choice.mode, 'worker');
  assert.equal(choice.lanes.worker.medianCost, 55);
  assert.equal(choice.lanes.main.medianCost, 100);
});

test('combination context never mixes unrelated cohorts or breaks legacy choose', () => {
  const { ledger, base, append } = routingLedger();
  append('main', 16);
  append('main', 21);
  append('worker', 65);
  append('main', 20);
  // Hidden rows and other revisions stay out of every cohort.
  const newestMain = ledger.rows.find(row => row.mode === 'main');
  newestMain.measurement.visible = false;
  assert.equal(ledger.describe(base).main.runs, 2);
  // Legacy mode-level routing still works exactly as before.
  assert.equal(ledger.choose(base).mode, 'main');

  // An unknown cold-cold combination has no comparable worker history: the
  // router must not borrow the un-combined worker row (combo null) as if it
  // were the same mix; measured main history wins instead.
  const fresh = normalizeCombination([{ slot: 1, cold: true }, { slot: 2, cold: true }]);
  assert.equal(fresh.key, 'worker|1C,2C');
  const choice = ledger.choose(base, fresh);
  assert.equal(choice.mode, 'main');
  assert.equal(choice.lanes.worker.runs, 0);
  assert.equal(choice.lanes.main.runs, 2);
});

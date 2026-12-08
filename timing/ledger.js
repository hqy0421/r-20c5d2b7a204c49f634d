import { quantile } from './window.js';

function workKey(plan) {
  return JSON.stringify([plan.drawingId, plan.revision, plan.quality]);
}

export function laneCost(measurement) {
  const frame = measurement.p95FrameMs ?? 0;
  const blocking = measurement.longMs ?? 0;
  return measurement.wallMs + blocking + Math.max(0, frame - 20) * 2;
}

export function stationTotals(traces) {
  const slots = new Map();
  let transferred = 0;
  let computeMs = 0;
  let queueMs = 0;
  let importMs = 0;
  let detachedInputs = 0;
  let workerReplies = 0;
  const chunks = new Map();
  for (const trace of traces) {
    const ready = trace.ready ?? 0;
    const duration = (trace.finished ?? ready) - ready;
    const wait = (trace.sentAt ?? trace.queuedAt ?? 0) - (trace.queuedAt ?? 0);
    const importSpan = ready - (trace.received ?? ready);
    computeMs += Number.isFinite(duration) ? duration : 0;
    queueMs += Number.isFinite(wait) ? wait : 0;
    importMs += Number.isFinite(importSpan) ? importSpan : 0;
    const bytes = trace.mode === 'worker'
      ? (trace.bytesIn ?? 0) + (trace.bytesOut ?? 0)
      : 0;
    transferred += bytes;
    if (trace.mode === 'worker') {
      workerReplies++;
      if (trace.detached) detachedInputs++;
    }
    let slot = slots.get(trace.slot);
    if (!slot) {
      slot = { slot: trace.slot, plates: 0, computeMs: 0, bytes: 0 };
      slots.set(trace.slot, slot);
    }
    slot.plates++;
    slot.computeMs += Number.isFinite(duration) ? duration : 0;
    slot.bytes += bytes;
    for (const resource of trace.resources ?? []) {
      const key = [trace.timeOrigin, resource.path, resource.start].join('/');
      if (!chunks.has(key)) chunks.set(key, { ...resource, slot: trace.slot });
    }
  }
  return {
    transferred,
    computeMs,
    queueMs,
    importMs,
    detachedInputs,
    workerReplies,
    slots: [...slots.values()].sort((a, b) => a.slot - b.slot),
    resources: [...chunks.values()],
  };
}

/*
 * Station combinations
 * --------------------
 * A worker run can land on any mix of cold stations (the Worker realm and the
 * kernel module still have to be loaded) and warm stations (kernel already
 * cached in the realm). Routing must compare the combination that will actually
 * run, so every ledger row records the per-station thermal signature and
 * `choose(plan, combination)` only compares rows with the same signature.
 *
 * Station numbers are 1-based everywhere in this bench (pool status `number`,
 * trace `slot`, the Stations panel), while pool slot indices are 0-based.
 */

export const COLD = 'cold';
export const WARM = 'warm';

export function coldFromState(value) {
  if (typeof value === 'boolean') return value;
  if (value == null) return false;
  if (typeof value === 'number') return value === 1;
  const text = String(value).trim().toLowerCase();
  return text === 'cold' || text === 'c' || text === 'true' || text === '1';
}

// Normalize one station reference (trace, status slot, assignment or bare
// boolean cold flag) into `{ slot: 1-based number, cold }`.
export function normalizeStationEntry(item, fallbackSlot = 1) {
  if (item == null) return { slot: fallbackSlot, cold: false };
  if (typeof item === 'boolean') return { slot: fallbackSlot, cold: item };
  if (typeof item === 'number') {
    // Bare numbers are station numbers (1-based), matching trace.slot.
    return { slot: item, cold: false };
  }
  if (typeof item === 'string') {
    const text = item.trim().toLowerCase();
    const match = /^(\d+)\s*[:=-]?\s*(cold|warm|c|w)?$/.exec(text);
    if (match) {
      return {
        slot: Number(match[1]),
        cold: match[2] ? coldFromState(match[2]) : false,
      };
    }
    return { slot: fallbackSlot, cold: coldFromState(text) };
  }
  if (typeof item === 'object') {
    const slot = Number(
      item.slot ?? item.number ?? item.station ??
      (Number.isInteger(item.index) ? item.index + 1 : fallbackSlot),
    );
    const cold = item.cold != null
      ? coldFromState(item.cold)
      : item.warm != null ? !coldFromState(item.warm) : Boolean(item.coldState);
    return { slot, cold };
  }
  return { slot: fallbackSlot, cold: false };
}

// Canonical, order-independent key for a mode + station thermal signature.
export function combinationKey(mode, entries) {
  const slots = normalizeCombinationEntries(entries);
  const body = slots.map(entry => entry.slot + (entry.cold ? 'C' : 'W')).join(',');
  return mode + '|' + body;
}

export function normalizeCombinationEntries(input) {
  let list = [];
  if (Array.isArray(input)) {
    list = input;
  } else if (input && typeof input === 'object') {
    if (Array.isArray(input.slots)) list = input.slots;
    else if (Array.isArray(input.stations)) list = input.stations;
    else if (Array.isArray(input.assignments)) list = input.assignments;
    else if (Array.isArray(input.traces)) list = input.traces;
    else if (Array.isArray(input.entries)) list = input.entries;
    else if (Array.isArray(input.combination)) list = input.combination;
    else if (Array.isArray(input.rows)) list = input.rows;
  }
  const entries = list.map((item, index) => normalizeStationEntry(item, index + 1));
  // Keep the cold state of the first observation per station (the state at the
  // start of the run; later jobs on a warmed station report cold:false).
  const bySlot = new Map();
  for (const entry of entries) {
    if (!bySlot.has(entry.slot)) bySlot.set(entry.slot, entry);
  }
  return [...bySlot.values()].sort((a, b) => a.slot - b.slot);
}

const CANONICAL_KEY = /^(main|worker)\|(\d+[CW](?:,\d+[CW])*)?$/;

// Normalize any accepted combination description into `{ key, slots, label }`
// or `null` when no combination was supplied.
export function normalizeCombination(input, mode = 'worker') {
  if (input == null || input === '') return null;
  if (typeof input === 'string') {
    const canonical = CANONICAL_KEY.exec(input.trim());
    if (canonical) {
      const key = input.trim();
      const slots = (canonical[2] ?? '').split(',').filter(Boolean).map(token => {
        const match = /^(\d+)([CW])$/.exec(token);
        return { slot: Number(match[1]), cold: match[2] === 'C' };
      });
      return { key, slots, label: combinationLabel({ slots }) };
    }
    return { key: input, slots: [], label: input };
  }
  if (typeof input === 'object') {
    // A live StationPool exposes its slot objects with 0-based `index` and a
    // `warm` flag; a status snapshot exposes 1-based `number`/`cold`.
    const looksLikePool = !Array.isArray(input.slots) && typeof input.status === 'function';
    const poolSlots = looksLikePool
      ? input.status().slots
      : Array.isArray(input.slots) && input.slots.some(slot => slot && ('index' in slot || 'warm' in slot))
        ? input.slots
        : null;
    if (poolSlots) {
      const slots = normalizeCombinationEntries(poolSlots.map(slot => ({
        slot: Number.isInteger(slot.index) ? slot.index + 1 : slot.number ?? slot.slot,
        cold: slot.cold != null ? coldFromState(slot.cold) : !slot.warm,
      })));
      const key = combinationKey(mode, slots);
      return { key, slots, label: combinationLabel({ slots }) };
    }
    if (typeof input.key === 'string') {
      return { key: input.key, slots: [], label: input.label ?? input.key };
    }
    if (typeof input.combination === 'string') {
      return normalizeCombination(input.combination, mode);
    }
    const slots = normalizeCombinationEntries(input);
    if (!slots.length) return null;
    const key = combinationKey(mode, slots);
    return { key, slots, label: combinationLabel({ slots }) };
  }
  return null;
}

export function combinationLabel(combo) {
  const slots = combo?.slots ?? [];
  if (!slots.length) return combo?.label ?? combo?.key ?? 'custom combination';
  return slots
    .map(entry => 'station ' + entry.slot + ' ' + (entry.cold ? 'cold' : 'warm'))
    .join(' · ');
}

// Derive the slot-level combination actually recorded by a finished run.
export function combinationFromTraces(mode, traces) {
  const slots = normalizeCombinationEntries(traces ?? []);
  if (!slots.length) return null;
  return { key: combinationKey(mode, slots), slots, label: combinationLabel({ slots }) };
}

function normalizeChooseContext(context) {
  if (context == null) return null;
  if (typeof context === 'object' && !Array.isArray(context) &&
      ('worker' in context || 'main' in context)) {
    return {
      worker: normalizeCombination(context.worker ?? context.combination, 'worker'),
      main: normalizeCombination(context.main, 'main'),
    };
  }
  return { worker: normalizeCombination(context, 'worker'), main: null };
}

export class RunLedger {
  constructor(capacity = 24) {
    this.capacity = capacity;
    this.rows = [];
  }

  append(plan, mode, proof, measurement, combination) {
    if (plan.runId !== proof.runId) throw new Error('Timing belongs to a different run');
    let combo = null;
    if (combination !== undefined && combination !== null) {
      combo = normalizeCombination(combination, mode);
    } else if (proof?.traces?.length) {
      combo = combinationFromTraces(mode, proof.traces);
    }
    const row = {
      runId: plan.runId,
      key: workKey(plan),
      revision: plan.revision,
      drawingId: plan.drawingId,
      quality: plan.quality,
      mode,
      samples: proof.samples,
      measurement,
      cost: laneCost(measurement),
      stations: stationTotals(proof.traces ?? []),
      combinationKey: combo?.key ?? null,
      combination: combo ?? null,
    };
    this.rows.unshift(row);
    if (this.rows.length > this.capacity) this.rows.pop();
    return row;
  }

  cohort(plan, mode, combinationKeyValue = null) {
    const key = workKey(plan);
    return this.rows.filter(row =>
      row.key === key && row.mode === mode && row.measurement.visible &&
      row.measurement.frameCount > 0 &&
      (combinationKeyValue == null || row.combinationKey === combinationKeyValue),
    ).slice(0, 5);
  }

  // Rows for the exact station combination, newest-first within the cohort.
  combinationCohort(plan, mode, combination) {
    const combo = normalizeCombination(combination, mode);
    return this.cohort(plan, mode, combo?.key ?? null);
  }

  combinations(plan) {
    const key = workKey(plan);
    const found = new Map();
    for (const row of this.rows) {
      if (row.key !== key || !row.combinationKey) continue;
      if (!found.has(row.combinationKey)) {
        found.set(row.combinationKey, {
          key: row.combinationKey,
          label: row.combination?.label ?? row.combinationKey,
          mode: row.mode,
          runs: 0,
          medianCost: null,
        });
      }
      const entry = found.get(row.combinationKey);
      entry.runs++;
    }
    for (const entry of found.values()) {
      const rows = this.cohort(plan, entry.mode, entry.key);
      entry.runs = rows.length;
      entry.medianCost = quantile(rows.map(row => row.cost), 0.5);
    }
    return [...found.values()];
  }

  describe(plan, context = null) {
    const ctx = normalizeChooseContext(context);
    const lanes = {};
    for (const mode of ['main', 'worker']) {
      const combo = ctx ? (ctx[mode] ?? null) : null;
      const rows = this.cohort(plan, mode, combo?.key ?? null);
      lanes[mode] = {
        runs: rows.length,
        medianCost: quantile(rows.map(row => row.cost), 0.5),
        medianWall: quantile(rows.map(row => row.measurement.wallMs), 0.5),
        medianBlocking: quantile(rows.map(row => row.measurement.longMs ?? 0), 0.5),
        combination: combo,
      };
    }
    return lanes;
  }

  choose(plan, context, maybeContext) {
    // Backwards-compatible overload: choose(plan, modeString, combination).
    if (typeof context === 'string' && ['main', 'worker', 'auto'].includes(context) &&
        maybeContext !== undefined) {
      context = maybeContext;
    }
    if (context === undefined || context === null) return this.chooseByLaneHistory(plan);
    const ctx = normalizeChooseContext(context);
    const lanes = this.describe(plan, ctx);
    const worker = lanes.worker;
    const main = lanes.main;
    const label = combinationLabel(ctx.worker) || 'the planned station mix';
    if (main.runs && worker.runs) {
      const mode = main.medianCost < worker.medianCost ? 'main' : 'worker';
      return {
        mode,
        reason: 'Actual combination (' + label + ') measured lower cost on ' + mode,
        lanes,
        combination: ctx.worker,
      };
    }
    if (worker.runs) {
      return {
        mode: 'worker',
        reason: 'Only measured history for the actual combination (' + label + ')',
        lanes,
        combination: ctx.worker,
      };
    }
    if (main.runs) {
      return {
        mode: 'main',
        reason: 'No comparable worker combination history; main-lane history is available',
        lanes,
        combination: ctx.worker,
      };
    }
    const samples = plan.jobs.reduce((total, job) => total + job.samples, 0);
    return {
      mode: samples > 20000 ? 'worker' : 'main',
      reason: 'Drawing size estimate until the actual combination has a visible run',
      lanes,
      combination: ctx.worker,
    };
  }

  // Explicit name for the combination-aware decision and a pool-driven helper.
  chooseCombination(plan, combination) {
    return this.choose(plan, combination);
  }

  chooseForStations(plan, pool) {
    const combo = typeof pool?.combinationForPlan === 'function'
      ? pool.combinationForPlan(plan)
      : pool?.status?.().slots ?? null;
    return this.choose(plan, combo);
  }

  route(plan, context) {
    return this.choose(plan, context);
  }

  chooseByLaneHistory(plan) {
    const lanes = this.describe(plan);
    if (lanes.main.runs && lanes.worker.runs) {
      const mode = lanes.main.medianCost < lanes.worker.medianCost ? 'main' : 'worker';
      return { mode, reason: 'Lower measured editing cost', lanes };
    }
    const samples = plan.jobs.reduce((total, job) => total + job.samples, 0);
    return {
      mode: samples > 20000 ? 'worker' : 'main',
      reason: 'Drawing size estimate until both lanes have a visible run',
      lanes,
    };
  }

  latest() {
    return this.rows[0] ?? null;
  }
}

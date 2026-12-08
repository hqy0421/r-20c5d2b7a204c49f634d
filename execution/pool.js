import { inputTransfers } from '../geometry/packet.js';
import { assertReceipt, cancelled, checkSignal } from './plan.js';

export function browserStation() {
  return new Worker(new URL('./worker.js', import.meta.url), {
    type: 'module',
    name: 'plate-tracer',
  });
}

export class StationPool {
  constructor(size = 2, factory = browserStation) {
    if (!Number.isInteger(size) || size < 1 || size > 8) {
      throw new RangeError('Invalid station count');
    }
    this.factory = factory;
    this.waiting = [];
    this.closed = false;
    this.warmSerial = 0;
    this.slots = Array.from({ length: size }, (_, index) => ({
      index,
      worker: null,
      active: null,
      completed: 0,
      // `warm` means the kernel module is already loaded in this worker realm.
      // A freshly connected (or rebuilt) station starts cold and its first job
      // pays the real kernel load.
      warm: false,
      warming: null,
      warmers: new Map(),
    }));
  }

  slotStatus(slot) {
    return {
      number: slot.index + 1,
      index: slot.index,
      occupied: slot.active?.job.id ?? null,
      completed: slot.completed,
      started: Boolean(slot.worker),
      warm: slot.warm,
      cold: !slot.warm,
      kernelLoaded: slot.warm,
    };
  }

  status() {
    return {
      queued: this.waiting.map(entry => entry.job.id),
      slots: this.slots.map(slot => this.slotStatus(slot)),
    };
  }

  // Resolve a public station reference. Numeric arguments use the bench-wide
  // 1-based station number (status.number / trace.slot); a `{ index }` object
  // or a raw internal slot uses the 0-based index.
  resolveSlot(target) {
    if (target == null) return this.slots[0];
    if (typeof target === 'number') {
      if (Number.isInteger(target) && target >= 1 && this.slots[target - 1]) {
        return this.slots[target - 1];
      }
      if (Number.isInteger(target) && this.slots[target]) return this.slots[target];
      throw new RangeError('Unknown station number: ' + target);
    }
    if (typeof target === 'string') {
      const number = Number(target.trim());
      if (Number.isInteger(number) && number >= 1 && this.slots[number - 1]) {
        return this.slots[number - 1];
      }
      throw new RangeError('Unknown station: ' + target);
    }
    if (typeof target === 'object') {
      if (this.slots.includes(target)) return target;
      if (Number.isInteger(target.number) && this.slots[target.number - 1]) {
        return this.slots[target.number - 1];
      }
      if (Number.isInteger(target.slot) && this.slots[target.slot - 1]) {
        return this.slots[target.slot - 1];
      }
      if (Number.isInteger(target.index) && this.slots[target.index]) {
        return this.slots[target.index];
      }
    }
    throw new RangeError('Cannot resolve station reference');
  }

  // The thermal combination the next plan would use on an idle pool: jobs are
  // handed out in order to the first free slot, so the first min(jobs, slots)
  // stations carry the run. Returns ledger-compatible assignments.
  combinationForPlan(plan) {
    const jobCount = plan?.jobs?.length ?? 0;
    const count = Math.min(jobCount, this.slots.length);
    return this.slots.slice(0, count).map(slot => ({
      slot: slot.index + 1,
      cold: !slot.warm,
    }));
  }

  submit(job, getPacket, signal, progress) {
    checkSignal(signal);
    if (this.closed) throw new Error('Stations are closed');
    return new Promise((resolve, reject) => {
      const entry = {
        job,
        getPacket,
        signal,
        progress,
        resolve,
        reject,
        queuedAt: performance.now(),
        slot: null,
        detached: false,
      };
      entry.abort = () => {
        if (entry.slot) {
          entry.slot.worker.postMessage({ kind: 'stop', id: job.id });
        } else {
          this.waiting = this.waiting.filter(other => other !== entry);
          this.settle(entry, null, cancelled(signal.reason));
        }
      };
      signal.addEventListener('abort', entry.abort, { once: true });
      this.waiting.push(entry);
      this.dispatch();
    });
  }

  settle(entry, value, error) {
    entry.signal.removeEventListener('abort', entry.abort);
    entry.slot = null;
    if (error) entry.reject(error);
    else entry.resolve(value);
  }

  connect(slot) {
    const worker = this.factory();
    slot.worker = worker;
    slot.warm = false;
    worker.onmessage = event => {
      if (slot.worker === worker) this.receive(slot, event.data);
    };
    worker.onerror = event => {
      event.preventDefault?.();
      if (slot.worker === worker) {
        this.breakSlot(slot, new Error(event.message || 'Station went offline'));
      }
    };
    worker.onmessageerror = () => {
      if (slot.worker === worker) this.breakSlot(slot, new Error('Unreadable station reply'));
    };
  }

  takeWarmer(slot, message) {
    if (message.warmId != null && slot.warmers.has(message.warmId)) {
      const warmer = slot.warmers.get(message.warmId);
      slot.warmers.delete(message.warmId);
      return warmer;
    }
    if (message.id != null && slot.warmers.has(message.id)) {
      const warmer = slot.warmers.get(message.id);
      slot.warmers.delete(message.id);
      return warmer;
    }
    if (slot.warmers.size === 1) {
      const [warmId, warmer] = [...slot.warmers.entries()][0];
      slot.warmers.delete(warmId);
      return warmer;
    }
    return null;
  }

  // Explicit preheating: create the realm if needed and ask the worker to
  // actually import its kernel. This never submits tracing work, never records
  // a proof score and never issues a cutting ticket.
  async warmSlot(slot) {
    if (slot.warm && slot.worker) return this.slotStatus(slot);
    if (slot.warming) return slot.warming;
    slot.warming = (async () => {
      if (!slot.worker) this.connect(slot);
      const warmId = 'warm-' + (++this.warmSerial);
      const reply = new Promise((resolve, reject) => {
        slot.warmers.set(warmId, { resolve, reject });
      });
      try {
        slot.worker.postMessage({ kind: 'warm', warmId });
        const warmed = await reply;
        slot.warm = true;
        return { ...this.slotStatus(slot), warmed };
      } finally {
        slot.warming = null;
        slot.warmers.delete(warmId);
      }
    })();
    return slot.warming;
  }

  // Preheat one station (1-based number / slot reference) or every station.
  async preheat(target) {
    if (this.closed) throw new Error('Stations are closed');
    const slots = target == null ? this.slots : [this.resolveSlot(target)];
    await Promise.all(slots.map(slot => this.warmSlot(slot)));
    return this.status();
  }

  // Common teardown for a dead or explicitly rebuilt station: terminate the
  // realm, drop kernel thermal state and fail anything tied to the slot.
  teardownSlot(slot, error) {
    const worker = slot.worker;
    slot.worker = null;
    slot.warm = false;
    slot.warming = null;
    for (const [warmId, warmer] of slot.warmers) {
      slot.warmers.delete(warmId);
      warmer.reject(error);
    }
    worker?.terminate?.();
    const entry = slot.active;
    slot.active = null;
    if (entry) this.settle(entry, null, error);
  }

  breakSlot(slot, error) {
    this.teardownSlot(slot, error);
    this.dispatch();
  }

  // Rebuild one station (or all stations when called without a target). The
  // next job dispatched to that slot gets a fresh worker realm and therefore
  // loads the kernel cold; other slots keep their live, warm realms.
  rebuild(target) {
    if (this.closed) throw new Error('Stations are closed');
    if (target == null) {
      for (const slot of this.slots) this.teardownSlot(slot, new Error('Station rebuilt'));
      this.dispatch();
      return this.status();
    }
    const slot = this.resolveSlot(target);
    this.teardownSlot(slot, new Error('Station ' + (slot.index + 1) + ' rebuilt'));
    this.dispatch();
    return this.slotStatus(slot);
  }

  dispatch() {
    if (this.closed) return;
    for (const slot of this.slots) {
      if (slot.active || !this.waiting.length) continue;
      const entry = this.waiting.shift();
      slot.active = entry;
      entry.slot = slot;
      try {
        if (!slot.worker) this.connect(slot);
        const packet = entry.getPacket();
        const buffers = inputTransfers(packet);
        entry.sentAt = performance.now();
        slot.worker.postMessage({ kind: 'work', job: entry.job, packet }, buffers);
        entry.detached = buffers.every(buffer => buffer.byteLength === 0);
      } catch (error) {
        this.breakSlot(slot, error);
      }
    }
  }

  receive(slot, message) {
    if (message?.kind === 'warmed' || message?.kind === 'warm-ready') {
      const warmer = this.takeWarmer(slot, message);
      if (warmer) {
        slot.warm = true;
        warmer.resolve(message);
      }
      return;
    }
    if (message?.kind === 'warm-failed' || message?.kind === 'warm-error') {
      const warmer = this.takeWarmer(slot, message);
      warmer?.reject(new Error(message.reason || 'Station kernel failed to load'));
      return;
    }
    const entry = slot.active;
    if (!entry || message.id !== entry.job.id) return;
    try {
      assertReceipt(entry.job, message);
    } catch (error) {
      this.breakSlot(slot, error);
      return;
    }
    if (message.kind === 'progress') {
      if (!entry.signal.aborted) entry.progress(message.completed, message.total);
      return;
    }
    slot.active = null;
    if (entry.signal.aborted || message.kind === 'cancelled') {
      this.settle(entry, null, cancelled(entry.signal.reason));
    } else if (message.kind === 'done') {
      // The kernel has now been loaded in this realm, so later jobs are warm.
      slot.warm = true;
      slot.completed++;
      this.settle(entry, {
        ...message,
        trace: {
          ...message.trace,
          mode: 'worker',
          slot: slot.index + 1,
          detached: entry.detached,
          queuedAt: entry.queuedAt,
          sentAt: entry.sentAt,
          returnedAt: performance.now(),
        },
      });
    } else {
      this.settle(entry, null, new Error(message.reason || 'Unexpected station reply'));
    }
    this.dispatch();
  }

  close() {
    this.closed = true;
    const error = cancelled('Desk closed');
    for (const entry of this.waiting.splice(0)) this.settle(entry, null, error);
    for (const slot of this.slots) this.teardownSlot(slot, error);
  }
}

// Descriptive aliases used by benches and tooling that prefer verb names.
StationPool.prototype.warm = function warm(target) {
  return this.preheat(target);
};
StationPool.prototype.warmUp = function warmUp(target) {
  return this.preheat(target);
};
StationPool.prototype.warmStations = function warmStations(target) {
  return this.preheat(target);
};
StationPool.prototype.preload = function preload(target) {
  return this.preheat(target);
};
StationPool.prototype.rebuildSlot = function rebuildSlot(target) {
  return this.rebuild(target);
};
StationPool.prototype.rebuildStation = function rebuildStation(target) {
  return this.rebuild(target);
};
StationPool.prototype.restart = function restart(target) {
  return this.rebuild(target);
};
StationPool.prototype.restartSlot = function restartSlot(target) {
  return this.rebuild(target);
};

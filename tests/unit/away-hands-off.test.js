import { describe, it, expect } from 'vitest';
import { Scheduler } from '../../server/engine/Scheduler.js';

// Away mode only ever switches off lights it switched on itself. A light
// something else turned on (a Lutron/HomeKit automation, a wall switch, a
// person) is never its to touch, and a light someone changed is left alone.
const noop = () => {};
function make({ reported = {}, away = true } = {}) {
  const driven = [];
  const expected = {};
  const state = {}; // one persistent state object, like the real StateStore
  let onChange = null;
  const cfg = { zones: [{ id: 2 }, { id: 3 }, { id: 4 }], awayMode: { enabled: away } };
  const scheduler = new Scheduler({
    configStore: { get: () => cfg, on: (_e, cb) => { onChange = cb; } },
    stateStore: { get: () => state, save: noop },
    tracker: {
      reported: (z) => reported[z], expected: (z) => expected[z],
      expectCommand: (z, l) => { expected[z] = l; }, setExpected: noop,
    },
    enforcement: { isLatched: () => false, scheduledActionExecuted: noop, setActiveCluster: noop },
    devices: {
      connected: true, coerceLevel: (_z, l) => l,
      // the bridge echoes the new level back, as a real one does
      setLevelVerified: async (z, l) => { driven.push({ z, l }); reported[z] = l; },
    },
    notifier: { send: async () => {} },
    canAct: () => true,
  });
  return { scheduler, driven, reported, cfg, state, fireChange: () => onChange?.() };
}
const sim = (zone, level) => ({ zone, level, type: 'setLevel', source: { away: true, ruleId: level ? 'away-sim' : 'away-end-off' } });
const rule = (zone, level) => ({ zone, level, type: 'setLevel', source: { ruleId: 'r1' } });

describe('away mode only touches lights it turned on', () => {
  it('never picks a light that is already on (e.g. a foyer an automation lit)', async () => {
    const { scheduler, driven } = make({ reported: { 2: 100 } });
    await scheduler.executeAction(sim(2, 55));
    expect(driven).toHaveLength(0);
  });

  it('never switches off a light it did not turn on', async () => {
    const { scheduler, driven } = make({ reported: { 2: 100 } });
    await scheduler.executeAction(sim(2, 0)); // bedtime / trip-end all-off
    expect(driven).toHaveLength(0);
  });

  it('switches off a light it turned on, nobody touched', async () => {
    const { scheduler, driven } = make({ reported: { 2: 0 } });
    await scheduler.executeAction(sim(2, 55));
    await scheduler.executeAction(sim(2, 0));
    expect(driven).toEqual([{ z: 2, l: 55 }, { z: 2, l: 0 }]);
  });

  it('leaves a light it turned on alone once someone changes it, and forgets it', async () => {
    const { scheduler, driven, reported, state } = make({ reported: { 2: 0 } });
    await scheduler.executeAction(sim(2, 55));
    reported[2] = 100; // home early: turned it up by hand
    await scheduler.executeAction(sim(2, 0));
    expect(driven).toEqual([{ z: 2, l: 55 }]);
    expect(state.awayLit).toEqual({});
  });

  it('a light it turned on, then switched off by someone, is not switched back on or off', async () => {
    const { scheduler, driven, reported } = make({ reported: { 2: 0 } });
    await scheduler.executeAction(sim(2, 55));
    reported[2] = 0; // switched off at the wall
    await scheduler.executeAction(sim(2, 0));
    expect(driven).toEqual([{ z: 2, l: 55 }]);
  });

  it("always runs the user's own schedule, on and off", async () => {
    const { scheduler, driven } = make({ reported: { 2: 100, 3: 0 } });
    await scheduler.executeAction(rule(2, 0)); // the Shabbos schedule's own OFF
    await scheduler.executeAction(rule(3, 80));
    expect(driven).toEqual([{ z: 2, l: 0 }, { z: 3, l: 80 }]);
  });

  it('closes a light the schedule turned on from off, but not one that was already on', async () => {
    const { scheduler, driven, state } = make({ reported: { 2: 0, 3: 100 } });
    await scheduler.executeAction(rule(2, 80)); // was off: the schedule lit it
    await scheduler.executeAction(rule(3, 80)); // already on (an automation)
    expect(Object.keys(state.awayLit)).toEqual(['2']);
    await scheduler.executeAction(sim(2, 0)); // all off after havdalah
    await scheduler.executeAction(sim(3, 0));
    expect(driven).toEqual([{ z: 2, l: 80 }, { z: 3, l: 80 }, { z: 2, l: 0 }]);
  });

  it('turning away mode off switches off its own lights, but not ones changed by hand', async () => {
    const { scheduler, driven, reported, cfg, state, fireChange } = make({ reported: { 2: 0, 3: 0, 4: 100 } });
    await scheduler.executeAction(sim(2, 55));
    await scheduler.executeAction(sim(3, 60));
    await scheduler.executeAction(sim(4, 50)); // already on: never its
    reported[3] = 90; // turned up by hand
    driven.length = 0;
    cfg.awayMode = { enabled: false };
    scheduler.recompile = () => { scheduler.compiled = { actions: [], allActions: [], report: null, conflicts: [], clusters: [] }; };
    fireChange();
    await new Promise((r) => setTimeout(r, 20));
    expect(driven).toEqual([{ z: 2, l: 0 }]);
    expect(state.awayLit).toEqual({});
  });

  it('a restart catch-up never switches off a light away mode did not turn on', async () => {
    const { scheduler, driven } = make({ reported: { 2: 100 } });
    const now = Date.now();
    scheduler.now = () => now;
    scheduler.compiled = {
      actions: [], report: null, conflicts: [], clusters: [],
      allActions: [{ ...sim(2, 0), at: now - 60_000, expiresAt: now + 3600_000 }],
    };
    scheduler.config.get().zones = [{ id: 2 }];
    await scheduler.reconcile();
    expect(driven).toHaveLength(0);
  });

  it('with away mode off, nothing is remembered or gated', async () => {
    const { scheduler, driven, state } = make({ reported: { 2: 0 }, away: false });
    await scheduler.executeAction(rule(2, 80));
    expect(driven).toEqual([{ z: 2, l: 80 }]);
    expect(state.awayLit ?? {}).toEqual({});
  });
});

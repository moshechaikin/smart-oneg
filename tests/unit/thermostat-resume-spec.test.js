import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZoneStateTracker } from '../../server/safety/ZoneStateTracker.js';
import { StateStore } from '../../server/config/StateStore.js';

// A thermostat told to "resume program" (level 0) reports its schedule's
// setpoint, never 0. Comparing that to 0 logged "manual deviation detected"
// on every report and, with Child Lock on, would re-send the resume until the
// zone latched. Any report from a resumed thermostat is in spec; a held
// thermostat, and every other kind of zone, is still compared as before.
describe('a resumed thermostat is never a deviation', () => {
  let dir; let tracker; let deviations;
  const zones = [
    { id: 112, kind: 'thermostat' },
    { id: 3 }, // a plain light
  ];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thermo-'));
    const stateStore = new StateStore({ dataDir: dir, debounceMs: 10 });
    stateStore.load();
    tracker = new ZoneStateTracker({ stateStore, configStore: { get: () => ({ zones }) } });
    deviations = [];
    tracker.on('deviation', (d) => deviations.push(d));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('resume (expected 0): the schedule\'s setpoint, whatever it is, is in spec', () => {
    tracker.setExpected(112, 0);
    tracker.onZoneLevel({ id: 112, level: 71 });
    tracker.onZoneLevel({ id: 112, level: 66 }); // the program moved to its night setpoint
    expect(deviations).toEqual([]);
    expect(tracker.reported(112)).toBe(66); // still recorded for the device row
  });

  it('a held thermostat is still compared to its hold', () => {
    tracker.setExpected(112, 68);
    tracker.onZoneLevel({ id: 112, level: 74 });
    expect(deviations).toEqual([{ zone: 112, reported: 74, expected: 68 }]);
  });

  it('a light expected off that reports on is still a deviation', () => {
    tracker.setExpected(3, 0);
    tracker.onZoneLevel({ id: 3, level: 70 });
    expect(deviations).toEqual([{ zone: 3, reported: 70, expected: 0 }]);
  });
});

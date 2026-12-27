import { describe, it, expect } from 'vitest';
import { DateTime } from 'luxon';
import { applyAwayMode, seededRand, awayWindow, awayClusters, awayLastActionAt } from '../../server/engine/awayMode.js';

const TZ = 'America/New_York';
const at = (dateISO, hhmm) => DateTime.fromISO(`${dateISO}T${hhmm}`, { zone: TZ }).toMillis();
const zones = [{ id: 2 }, { id: 9, kind: 'fridge' }]; // 2 = plain light, 9 = appliance
const base = { enabled: true, from: '2025-07-01', to: '2025-07-31', jitterMin: 15, shortenPct: 30, quietFrom: '23:00', quietTo: '06:00', varyPct: 0, seed: 's1' };
// one assur window covering Fri Jul 4 evening → Sat Jul 5 night (a plain Shabbos)
const clusters = [{ startsAt: new Date(at('2025-07-04', '18:00')), endsAt: new Date(at('2025-07-05', '21:30')) }];
const opts = { awayMode: base, zones, tzid: TZ, clusters };

const mk = () => [
  { at: at('2025-07-04', '19:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'on' } },
  { at: at('2025-07-04', '22:00'), zone: 2, level: 0, type: 'setLevel', source: { ruleId: 'off' } },
  { at: at('2025-07-04', '18:00'), zone: 9, level: 100, type: 'setLevel', source: { ruleId: 'fridge' } }, // appliance
  { at: at('2025-07-04', '20:00'), zone: 2, times: 1, type: 'flash', source: { ruleId: 'flash' } },       // reminder
  { at: at('2025-08-15', '19:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'out' } },     // out of window
];
const byRule = (arr) => Object.fromEntries(arr.map((a) => [a.source.ruleId, a]));

describe('applyAwayMode', () => {
  it('pause ("do nothing"): a covered Shabbos runs nothing at all, erev and Motzei included; others are untouched', () => {
    const c = { id: 'c-0704', startsAt: new Date(at('2025-07-04', '18:00')), endsAt: new Date(at('2025-07-05', '21:30')) };
    const later = { id: 'c-0816', startsAt: new Date(at('2025-08-15', '19:30')), endsAt: new Date(at('2025-08-16', '20:40')) };
    const acts = [
      { at: at('2025-07-04', '14:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'erev', clusterId: c.id } },
      { at: at('2025-07-04', '19:00'), zone: 2, level: 0, type: 'setLevel', source: { ruleId: 'night', clusterId: c.id } },
      { at: at('2025-07-05', '12:00'), zone: 9, level: 100, type: 'setLevel', source: { ruleId: 'appliance', clusterId: c.id } },
      { at: at('2025-07-05', '17:00'), zone: 2, times: 1, type: 'flash', source: { ruleId: 'reminder', clusterId: c.id } },
      { at: at('2025-07-05', '21:45'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'motzei', clusterId: c.id } },
      { at: at('2025-08-15', '19:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'next-time', clusterId: later.id } },
    ];
    const out = applyAwayMode(acts, { ...opts, clusters: [c, later], awayMode: { ...base, pause: true, to: '2025-07-05' } });
    expect(out.map((a) => a.source.ruleId)).toEqual(['next-time']);
    expect(out.some((a) => a.source.away)).toBe(false); // no all-offs or simulated evenings
  });

  it('is a no-op when disabled or unconfigured', () => {
    const a = mk();
    expect(applyAwayMode(a, { ...opts, awayMode: { ...base, enabled: false } })).toBe(a);
    expect(applyAwayMode(a, { ...opts, awayMode: null })).toBe(a);
  });

  it('is deterministic — same seed/inputs give identical timestamps', () => {
    const r1 = applyAwayMode(mk(), opts).map((x) => `${x.zone}:${x.at}:${x.type}`).sort();
    const r2 = applyAwayMode(mk(), opts).map((x) => `${x.zone}:${x.at}:${x.type}`).sort();
    expect(r1).toEqual(r2);
    // a different seed generally shifts things
    const r3 = applyAwayMode(mk(), { ...opts, awayMode: { ...base, seed: 'other' } }).map((x) => `${x.zone}:${x.at}`).sort();
    expect(r3).not.toEqual(r1.map((s) => s.split(':').slice(0, 2).join(':')));
  });

  it('never touches appliances, reminders, or out-of-window actions', () => {
    const out = byRule(applyAwayMode(mk(), opts));
    expect(out.fridge.at).toBe(at('2025-07-04', '18:00'));
    expect(out.flash.at).toBe(at('2025-07-04', '20:00'));
    expect(out.out.at).toBe(at('2025-08-15', '19:00'));
  });

  it('jitters within ±jitterMin and keeps lights on for LESS time', () => {
    const out = byRule(applyAwayMode(mk(), opts));
    const jit = Math.abs(out.on.at - at('2025-07-04', '19:00'));
    expect(jit).toBeLessThanOrEqual(15 * 60_000);
    const origDur = at('2025-07-04', '22:00') - at('2025-07-04', '19:00');
    const newDur = out.off.at - out.on.at;
    expect(newDur).toBeLessThanOrEqual(origDur);   // shortened (or equal)
    expect(newDur).toBeGreaterThanOrEqual(5 * 60_000); // but never below the 5-min floor
  });

  it('keeps a midnight-crossing on/off pair atomic and ordered (never a stuck-ON)', () => {
    // ON Fri 23:00, OFF Sat 00:40 — different local days, ONE lit period.
    // The old per-calendar-day grouping could drop the OFF alone (light stuck
    // ON all night) or jitter the two independently into inverted order.
    const acts = () => [
      { at: at('2025-07-04', '23:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'on' } },
      { at: at('2025-07-05', '00:40'), zone: 2, level: 0, type: 'setLevel', source: { ruleId: 'off' } },
    ];
    // quiet hours disabled (empty window) so the 23:00 turn-on isn't suppressed
    const am = { ...base, quietFrom: '03:00', quietTo: '03:00', varyPct: 50 };
    for (const s of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
      const out = applyAwayMode(acts(), { ...opts, awayMode: { ...am, seed: s } });
      const on = out.find((a) => a.source.ruleId === 'on');
      const off = out.find((a) => a.source.ruleId === 'off');
      expect(Boolean(on)).toBe(Boolean(off));            // both survive or both drop
      if (on) expect(off.at).toBeGreaterThan(on.at);     // order can never invert
    }
  });

  it('caps daytime lit periods but keeps evening ones on longer', () => {
    const sunset = at('2025-07-05', '20:30'); // evening begins ~19:00
    const sunsetMs = () => sunset;
    const acts = [
      { at: at('2025-07-05', '08:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'dayOn' } },
      { at: at('2025-07-05', '17:00'), zone: 2, level: 0, type: 'setLevel', source: { ruleId: 'dayOff' } },   // 9h daytime
      { at: at('2025-07-05', '19:15'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'eveOn' } },
      { at: at('2025-07-05', '21:00'), zone: 2, level: 0, type: 'setLevel', source: { ruleId: 'eveOff' } },   // 1h45 evening
    ];
    const out = byRule(applyAwayMode(acts, { ...opts, sunsetMs, awayMode: { ...base, jitterMin: 0 } }));
    const dayDur = out.dayOff.at - out.dayOn.at;
    const eveDur = out.eveOff.at - out.eveOn.at;
    expect(dayDur).toBeLessThanOrEqual(120 * 60_000);  // daytime capped to <=2h (was 9h)
    expect(eveDur).toBeGreaterThan(90 * 60_000);        // evening kept most of its 1h45
  });

  it('an action away mode retimes drops its zman label; untouched ones keep it', () => {
    const sunsetMs = () => at('2025-07-05', '20:30');
    const havdalah = { zman: 'havdalah', offsetMin: 0 };
    const acts = [
      { at: at('2025-07-05', '09:11'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'morningOn', trigger: { zman: 'sunrise', offsetMin: 0 } } },
      { at: at('2025-07-05', '21:20'), zone: 2, level: 0, type: 'setLevel', source: { ruleId: 'motzeiOff', trigger: havdalah, label: 'End of Shabbos' } },
      { at: at('2025-07-05', '21:20'), zone: 9, level: 0, type: 'setLevel', source: { ruleId: 'fridgeOff', trigger: havdalah } }, // appliance: untouched
    ];
    const out = byRule(applyAwayMode(acts, { ...opts, sunsetMs, awayMode: { ...base, jitterMin: 0 } }));
    // the daytime cap pulled the havdalah OFF to the morning: it's no longer "at havdalah"
    expect(out.motzeiOff.at).toBeLessThan(at('2025-07-05', '12:00'));
    expect(out.motzeiOff.source.trigger).toBeUndefined();
    expect(out.motzeiOff.source).toMatchObject({ awayMoved: true, label: 'End of Shabbos', ruleId: 'motzeiOff' });
    // the ON kept its time (no jitter), so it keeps its label
    expect(out.morningOn.at).toBe(at('2025-07-05', '09:11'));
    expect(out.morningOn.source.trigger).toEqual({ zman: 'sunrise', offsetMin: 0 });
    expect(out.fridgeOff.source.trigger).toEqual(havdalah);
    expect(acts[1].source.trigger).toEqual(havdalah); // the input isn't mutated
  });

  it('drops turn-ONs that land in quiet hours', () => {
    const acts = [
      { at: at('2025-07-05', '03:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'lateOn' } },
      { at: at('2025-07-05', '03:30'), zone: 2, level: 0, type: 'setLevel', source: { ruleId: 'lateOff' } },
    ];
    const out = applyAwayMode(acts, opts);
    expect(out.some((a) => a.source.ruleId === 'lateOn')).toBe(false); // 3am turn-on suppressed
  });

  it('some zone-nights go dark when varyPct > 0 (deterministic)', () => {
    // find a date this seed drops, to prove the vary path works and is stable
    let dropped = null;
    for (let day = 1; day <= 28 && !dropped; day++) {
      const d = `2025-07-${String(day).padStart(2, '0')}`;
      if (seededRand('s1', 'vary', '2', d) < 0.5) dropped = d;
    }
    expect(dropped).toBeTruthy();
    const acts = [{ at: at(dropped, '20:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'x' } }];
    const varyClusters = [{ startsAt: new Date(at(dropped, '18:00')), endsAt: new Date(at(dropped, '23:59')) }];
    const out = applyAwayMode(acts, { awayMode: { ...base, varyPct: 50 }, zones, tzid: TZ, clusters: varyClusters });
    expect(out).toHaveLength(0);
  });

  // Open-ended window (`to: null`) — the vacation-home case, "away until I
  // turn it off". It must behave exactly like a window whose end is far in the
  // future, and it must never be treated as "unconfigured".
  describe('open-ended window (to: null)', () => {
    const openEnded = { ...base, to: null };
    const openOpts = { ...opts, awayMode: openEnded };

    it('still transforms — a missing `to` is not "unconfigured"', () => {
      const a = mk();
      const out = applyAwayMode(a, openOpts);
      expect(out).not.toBe(a); // not the identity no-op
      const on = byRule(out).on;
      expect(on.at).not.toBe(at('2025-07-04', '19:00')); // jittered like normal
    });

    it('a missing `from` IS still unconfigured', () => {
      const a = mk();
      expect(applyAwayMode(a, { ...opts, awayMode: { ...base, from: null, to: null } })).toBe(a);
    });

    it('matches a far-future bounded window exactly', () => {
      const bounded = applyAwayMode(mk(), { ...opts, awayMode: { ...base, to: '2099-12-31' } });
      const open = applyAwayMode(mk(), openOpts);
      const key = (arr) => arr.map((x) => `${x.zone}:${x.at}:${x.type}`).sort();
      expect(key(open)).toEqual(key(bounded));
    });

    it('covers clusters far beyond any fixed end date', () => {
      // a cluster years after `from` is still inside an open-ended window
      const future = [{ startsAt: new Date(at('2031-03-07', '18:00')), endsAt: new Date(at('2031-03-08', '21:30')) }];
      const acts = [
        { at: at('2031-03-07', '19:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'on' } },
        { at: at('2031-03-07', '22:00'), zone: 2, level: 0, type: 'setLevel', source: { ruleId: 'off' } },
      ];
      const out = applyAwayMode(acts, { awayMode: openEnded, zones, tzid: TZ, clusters: future });
      expect(byRule(out).on.at).not.toBe(at('2031-03-07', '19:00')); // transformed
      // the same actions under a window that ENDED in 2025 pass through untouched
      const bounded = applyAwayMode(acts, { awayMode: base, zones, tzid: TZ, clusters: future });
      expect(byRule(bounded).on.at).toBe(at('2031-03-07', '19:00'));
    });

    it('still ignores anything before `from`', () => {
      const early = [{ startsAt: new Date(at('2025-06-06', '18:00')), endsAt: new Date(at('2025-06-07', '21:30')) }];
      const acts = [{ at: at('2025-06-06', '19:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'early' } }];
      const out = applyAwayMode(acts, { awayMode: openEnded, zones, tzid: TZ, clusters: early });
      expect(byRule(out).early.at).toBe(at('2025-06-06', '19:00')); // untouched
    });
  });

  // Nobody is home Motzei Shabbos to turn the lights off, so away mode closes
  // out each covered Shabbos/Yom Tov by turning off every light still lit.
  describe('Motzei all-off', () => {
    const end = clusters[0].endsAt.getTime();
    const motzei = (out) => out.filter((a) => a.source.ruleId === 'away-motzei-off');

    it('turns off a light the schedule leaves on at havdalah', () => {
      const acts = [{ at: at('2025-07-05', '19:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'on' } }];
      const off = motzei(applyAwayMode(acts, { ...opts, awayMode: { ...base, quietFrom: '03:00', quietTo: '03:00' } }));
      expect(off).toHaveLength(1);
      expect(off[0]).toMatchObject({ zone: 2, level: 0, type: 'setLevel', at: end + 60_000 });
    });

    it('also covers a light lit on erev, before the away transform applies', () => {
      const acts = [{ at: at('2025-07-04', '10:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'erev' } }];
      expect(motzei(applyAwayMode(acts, opts))).toHaveLength(1);
    });

    it('adds nothing when the light is already off by havdalah', () => {
      expect(motzei(applyAwayMode(mk(), opts))).toHaveLength(0);
    });

    it('never touches appliances', () => {
      const acts = [{ at: at('2025-07-04', '18:00'), zone: 9, level: 100, type: 'setLevel', source: { ruleId: 'fridge' } }];
      expect(motzei(applyAwayMode(acts, opts))).toHaveLength(0);
    });

    it('only counts the cluster\'s own actions when the compiler tagged them', () => {
      const tagged = [{ ...clusters[0], id: 'c1' }];
      const acts = [
        // left on after a PREVIOUS Shabbos: not this cluster's doing
        { at: at('2025-07-04', '09:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'old', clusterId: 'c0' } },
      ];
      expect(motzei(applyAwayMode(acts, { ...opts, clusters: tagged }))).toHaveLength(0);
      acts.push({ at: at('2025-07-05', '19:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'on', clusterId: 'c1' } });
      const off = motzei(applyAwayMode(acts, { ...opts, clusters: tagged, awayMode: { ...base, quietFrom: '03:00', quietTo: '03:00' } }));
      expect(off).toHaveLength(1);
      expect(off[0].source.clusterId).toBe('c1');
    });
  });

  // Dates-only (the default): a covered cluster's Motzei turn-ON would relight
  // the empty house right after the closing all-off, with nothing to close it.
  it('drops a covered Shabbos\'s post-havdalah turn-ONs (dates only)', () => {
    const tagged = [{ ...clusters[0], id: 'c1' }];
    const acts = [
      { at: at('2025-07-05', '21:45'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'motzeiOn', clusterId: 'c1' } },
      { at: at('2025-07-05', '21:45'), zone: 9, level: 100, type: 'setLevel', source: { ruleId: 'urn', clusterId: 'c1' } },
    ];
    const out = byRule(applyAwayMode(acts, { ...opts, clusters: tagged }));
    expect(out.motzeiOn).toBeUndefined();
    expect(out.urn).toBeDefined(); // appliances are never touched
  });

  it('a period jittered past havdalah is dropped, never left lit after the all-off', () => {
    // ON 3 minutes before havdalah; over many seeds some jitter it past the end
    const acts = () => [{ at: clusters[0].endsAt.getTime() - 3 * 60_000, zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'late' } }];
    const end = clusters[0].endsAt.getTime();
    for (const seed of 'abcdefghijklmnop') {
      const out = applyAwayMode(acts(), { ...opts, awayMode: { ...base, seed, quietFrom: '03:00', quietTo: '03:00' } });
      const on = out.find((a) => a.source.ruleId === 'late');
      if (on) {
        expect(on.at).toBeLessThanOrEqual(end);
        expect(out.some((a) => a.source.ruleId === 'away-motzei-off' && a.at > on.at)).toBe(true);
      }
    }
  });

  // Opt-in explicit times: the window extends into the weekdays around Shabbos.
  describe('explicit times (opt-in weekday simulation)', () => {
    const zones3 = [{ id: 2 }, { id: 3 }, { id: 4 }, { id: 9, kind: 'fridge' }];
    // Thu 9:00 → Mon 22:00 around the Jul 4-5 Shabbos
    const win = { ...base, from: '2025-07-03', to: '2025-07-07', start: '2025-07-03T09:00', end: '2025-07-07T22:00' };
    const sunsetMs = (d) => at(d, '20:30');
    const wOpts = { awayMode: win, zones: zones3, tzid: TZ, clusters: [{ ...clusters[0], id: 'c1' }], sunsetMs };
    const lit = (out, zone, ms) => {
      let on = false;
      for (const a of out.filter((x) => x.zone === zone && x.type === 'setLevel' && x.at <= ms).sort((x, y) => x.at - y.at)) on = a.level > 0;
      return on;
    };

    it('parses the window in the house timezone and ignores one with no start', () => {
      expect(awayWindow(win, TZ)).toEqual({ start: at('2025-07-03', '09:00'), end: at('2025-07-07', '22:00') });
      expect(awayWindow({ ...win, start: null }, TZ)).toBeNull();
      expect(awayWindow({ ...win, end: '2025-07-03T08:00' }, TZ)).toBeNull(); // backwards
      expect(awayWindow(base, TZ)).toBeNull();
    });

    it('the default (dates only) never simulates a weekday', () => {
      const out = applyAwayMode([], { ...wOpts, awayMode: { ...win, start: null, end: null } });
      expect(out).toHaveLength(0);
    });

    it('lights a few rooms on each weekday evening, never appliances, never during Shabbos', () => {
      const out = applyAwayMode([], wOpts);
      const sim = out.filter((a) => a.source.ruleId === 'away-sim');
      expect(sim.length).toBeGreaterThan(0);
      expect(sim.every((a) => a.zone !== 9)).toBe(true);
      const [s, e] = [clusters[0].startsAt.getTime(), clusters[0].endsAt.getTime()];
      expect(sim.every((a) => a.at < s || a.at > e)).toBe(true);
      // Thursday and Sunday evenings both get something
      const days = new Set(sim.map((a) => a.source.date));
      expect(days.has('2025-07-03')).toBe(true);
      expect(days.has('2025-07-06')).toBe(true);
      // every simulated ON is paired with a later OFF for the same room
      for (const a of sim.filter((x) => x.level > 0)) {
        expect(sim.some((x) => x.zone === a.zone && x.level === 0 && x.at > a.at && x.source.date === a.source.date)).toBe(true);
      }
    });

    it('weekday evenings are somewhat dimmed, never brighter than the schedule', () => {
      const sim = applyAwayMode([], wOpts).filter((a) => a.source.ruleId === 'away-sim' && a.level > 0);
      expect(sim.every((a) => a.level >= 45 && a.level <= 80)).toBe(true);
      const capped = applyAwayMode([{ at: at('2025-07-04', '19:00'), zone: 2, level: 30, type: 'setLevel', source: { ruleId: 'dim' } }], wOpts)
        .filter((a) => a.source.ruleId === 'away-sim' && a.level > 0 && a.zone === 2);
      expect(capped.every((a) => a.level <= 30)).toBe(true);
    });

    it('is deterministic', () => {
      const k = (arr) => arr.map((a) => `${a.zone}:${a.at}:${a.level}`).sort();
      expect(k(applyAwayMode([], wOpts))).toEqual(k(applyAwayMode([], wOpts)));
    });

    it('simulated rooms are off before quiet hours and never turn on in them', () => {
      const out = applyAwayMode([], wOpts).filter((a) => a.source.ruleId === 'away-sim');
      for (const a of out) {
        const dt = DateTime.fromMillis(a.at, { zone: TZ });
        const m = dt.hour * 60 + dt.minute;
        expect(m >= 23 * 60 || m < 6 * 60).toBe(false);
      }
    });

    it('nothing is lit once the window closes, whatever the schedule left on', () => {
      const acts = [
        // erev prep left on, Motzei "lights on" rule, a Sunday light someone's rule never closes
        { at: at('2025-07-04', '14:00'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'erev', clusterId: 'c1' } },
        { at: at('2025-07-05', '21:40'), zone: 3, level: 100, type: 'setLevel', source: { ruleId: 'motzei', clusterId: 'c1' } },
        { at: at('2025-07-07', '21:00'), zone: 4, level: 100, type: 'setLevel', source: { ruleId: 'late' } },
      ];
      for (const seed of 'abcdefgh') {
        const out = applyAwayMode(acts.map((a) => ({ ...a })), { ...wOpts, awayMode: { ...win, seed } });
        const endMs = at('2025-07-07', '22:00');
        for (const z of [2, 3, 4]) expect(lit(out, z, endMs)).toBe(false);
        // and nothing turns on after it either
        expect(out.some((a) => a.at > endMs && a.level > 0 && a.zone !== 9)).toBe(false);
      }
    });

    it('a weekday light the schedule never closes goes off at bedtime, not days later', () => {
      const acts = [{ at: at('2025-07-05', '21:40'), zone: 3, level: 100, type: 'setLevel', source: { ruleId: 'motzei', clusterId: 'c1' } }];
      for (const seed of 'abcdefgh') {
        const out = applyAwayMode(acts.map((a) => ({ ...a })), { ...wOpts, awayMode: { ...win, seed, varyPct: 0 } });
        const on = out.find((a) => a.source.ruleId === 'motzei');
        if (!on) continue;
        const off = out.filter((a) => a.zone === 3 && a.level === 0 && a.at > on.at).sort((x, y) => x.at - y.at)[0];
        expect(off).toBeDefined();
        expect(off.at).toBeLessThanOrEqual(at('2025-07-05', '23:15'));
      }
    });

    it('away mode\'s bedtime OFF doesn\'t borrow its ON\'s zman label', () => {
      // the bedtime OFF copies its ON's source; "at havdalah" must not come along
      const trigger = { zman: 'havdalah', offsetMin: 10 };
      const acts = [{ at: at('2025-07-05', '21:40'), zone: 3, level: 100, type: 'setLevel', source: { ruleId: 'motzei', clusterId: 'c1', trigger } }];
      let checked = 0;
      for (const seed of 'abcdefgh') {
        const out = applyAwayMode(acts.map((a) => ({ ...a })), { ...wOpts, awayMode: { ...win, seed, varyPct: 0 } });
        const off = out.find((a) => a.source.ruleId === 'away-bedtime-off');
        if (!off) continue;
        expect(off.source.trigger).toBeUndefined();
        expect(off.source.awayMoved).toBe(true);
        checked++;
      }
      expect(checked).toBeGreaterThan(0);
      expect(acts[0].source.trigger).toEqual(trigger); // the input isn't mutated
    });

    it('a weekday rule is never jittered into Shabbos', () => {
      const endMs = clusters[0].endsAt.getTime();
      const acts = [{ at: endMs + 5 * 60_000, zone: 4, level: 100, type: 'setLevel', source: { ruleId: 'motzei', clusterId: 'c1' } }];
      for (const seed of 'abcdefghijklmnop') {
        const out = applyAwayMode(acts.map((a) => ({ ...a })), { ...wOpts, awayMode: { ...win, seed, varyPct: 0 } });
        const on = out.find((a) => a.source.ruleId === 'motzei');
        expect(on.at).toBeGreaterThan(endMs);
      }
    });

    it('nothing turns on before the household has left', () => {
      const acts = [
        { at: at('2025-07-03', '09:05'), zone: 2, level: 100, type: 'setLevel', source: { ruleId: 'early' } },
        { at: at('2025-07-03', '10:00'), zone: 2, level: 0, type: 'setLevel', source: { ruleId: 'earlyOff' } },
      ];
      for (const seed of 'abcdefgh') {
        const out = applyAwayMode(acts.map((a) => ({ ...a })), { ...wOpts, awayMode: { ...win, seed, varyPct: 0 } });
        const on = out.find((a) => a.source.ruleId === 'early');
        expect(on.at).toBeGreaterThanOrEqual(at('2025-07-03', '09:00'));
      }
    });

    it('generated actions carry a bounded expiresAt so they stop governing after', () => {
      const out = applyAwayMode([], wOpts).filter((a) => a.source.away);
      expect(out.length).toBeGreaterThan(0);
      for (const a of out) expect(a.expiresAt).toBeGreaterThanOrEqual(a.at);
    });

    it('respects the compiler range (no evenings outside it)', () => {
      const out = applyAwayMode([], { ...wOpts, rangeStartMs: at('2025-07-06', '00:00'), rangeEndMs: at('2025-07-08', '00:00') });
      expect(out.filter((a) => a.source.ruleId === 'away-sim').every((a) => a.at >= at('2025-07-06', '00:00'))).toBe(true);
    });

    describe('with no return time (until I turn it off)', () => {
      const open = { ...win, to: null, end: null };
      it('runs from the leave time with no end', () => {
        expect(awayWindow(open, TZ)).toEqual({ start: at('2025-07-03', '09:00'), end: Infinity });
        expect(awayLastActionAt(open, [{ ...clusters[0], id: 'c1' }], TZ)).toBeNull();
        expect(awayClusters(open, [{ ...clusters[0], id: 'c1' }], TZ)).toHaveLength(1);
      });
      it('simulates weekday evenings across the compile range, with no end-of-window all-off', () => {
        const rangeEndMs = at('2025-07-20', '00:00');
        const out = applyAwayMode([], { ...wOpts, awayMode: open, rangeEndMs });
        const sim = out.filter((a) => a.source.ruleId === 'away-sim');
        expect(sim.some((a) => a.at > at('2025-07-14', '00:00'))).toBe(true); // keeps going past a week
        expect(sim.every((a) => a.at >= at('2025-07-03', '09:00') && a.at <= rangeEndMs)).toBe(true);
        expect(out.some((a) => a.source.ruleId === 'away-end-off')).toBe(false);
        const [s, e] = [clusters[0].startsAt.getTime(), clusters[0].endsAt.getTime()];
        expect(sim.filter((a) => a.level > 0).every((a) => a.at < s || a.at > e)).toBe(true); // never during Shabbos
      });
      it('never lands on a Shabbos it was only told about through assurClusters', () => {
        const shabbos = { ...clusters[0], id: 'c1' };
        const sim = applyAwayMode([], { ...wOpts, awayMode: open, clusters: [], assurClusters: [shabbos], rangeEndMs: at('2025-07-10', '00:00') })
          .filter((a) => a.source.ruleId === 'away-sim' && a.level > 0);
        expect(sim.length).toBeGreaterThan(0);
        expect(sim.every((a) => a.at < shabbos.startsAt.getTime() || a.at > shabbos.endsAt.getTime())).toBe(true);
      });
      it('stays bounded even without a compile range', () => {
        const sim = applyAwayMode([], { ...wOpts, awayMode: open }).filter((a) => a.source.ruleId === 'away-sim');
        expect(sim.length).toBeGreaterThan(0);
        expect(sim.every((a) => a.at <= at('2025-07-03', '09:00') + 61 * 86400_000)).toBe(true);
      });
    });

    it('covers clusters by instant, and the last action is the window end', () => {
      const c = [{ ...clusters[0], id: 'c1' }];
      expect(awayClusters(win, c, TZ)).toHaveLength(1);
      expect(awayClusters({ ...win, start: '2025-07-06T09:00', end: '2025-07-07T09:00' }, c, TZ)).toHaveLength(0);
      expect(awayLastActionAt(win, c, TZ)).toBe(at('2025-07-07', '22:00'));
      expect(awayLastActionAt(base, c, TZ)).toBe(clusters[0].endsAt.getTime() + 60_000);
      expect(awayLastActionAt({ ...base, to: null }, [], TZ)).toBeNull();
    });
  });
});

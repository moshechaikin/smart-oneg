import { DateTime } from 'luxon';

/**
 * Deterministic [0,1) from string parts (FNV-1a + a final mix). Same inputs →
 * same output, so the primary and standby compute the identical "random"
 * away-mode timeline and the preview shows exactly what will happen.
 */
export function seededRand(...parts) {
  const str = parts.join('|');
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  h ^= h >>> 15; h = Math.imul(h, 2246822507); h ^= h >>> 13; h >>>= 0;
  return h / 4294967296;
}
const randRange = (lo, hi, ...parts) => lo + (hi - lo) * seededRand(...parts);
const toMinutes = (hhmm) => { const [h, m] = String(hhmm ?? '').split(':').map(Number); return (h || 0) * 60 + (m || 0); };

const DEFAULTS = { jitterMin: 15, shortenPct: 25, quietFrom: '23:00', quietTo: '06:00', varyPct: 18 };
const MIN_ON_MS = 5 * 60_000;       // never shorten a lit period below 5 minutes
const EVENING_LEAD_MS = 90 * 60_000; // "evening" begins 1.5h before sunset
const DAY_CAP_MIN = [45, 120];       // daytime lit periods capped to this many minutes
export const MOTZEI_OFF_DELAY_MS = 60_000; // the closing all-off fires this long after havdalah
export const AWAY_ACTION_GRACE_MS = 3600_000; // an away-generated action governs expected state this long
const SIM_MIN_MS = 20 * 60_000;      // a simulated evening shorter than this isn't worth showing

/**
 * A bounded away window with explicit times ("leaving Friday 9:00am, back
 * Sunday 10:00pm"): `start`/`end` are local wall-clock 'YYYY-MM-DDTHH:mm'
 * strings in the house's timezone. Returns real instants (end = Infinity
 * when there is no `end`), or null for a Shabbos/Yom Tov-only window.
 */
export function awayWindow(awayMode, tzid = 'UTC') {
  if (!awayMode?.start) return null;
  const s = DateTime.fromISO(awayMode.start, { zone: tzid });
  if (!s.isValid) return null;
  // no `end`: an open-ended window ("leaving Thursday, until I turn it off"),
  // weekday evenings included. It never ends on its own.
  if (!awayMode.end) return { start: s.toMillis(), end: Infinity };
  const e = DateTime.fromISO(awayMode.end, { zone: tzid });
  if (!e.isValid || e <= s) return null;
  return { start: s.toMillis(), end: e.toMillis() };
}

/**
 * The clusters (Shabbos / Yom Tov) an away window covers. With explicit times:
 * every cluster whose assur window overlaps them. Dates only: every cluster
 * overlapping [from, to] by local date. An open-ended window (`to: null`) has
 * no upper bound, every cluster from `from` onward counts.
 */
export function awayClusters(awayMode, clusters = [], tzid = 'UTC') {
  const win = awayWindow(awayMode, tzid);
  if (win) return clusters.filter((c) => c.endsAt.getTime() > win.start && c.startsAt.getTime() < win.end);
  if (!awayMode?.from) return [];
  const localDate = (ms) => DateTime.fromMillis(ms, { zone: tzid }).toFormat('yyyy-MM-dd');
  return clusters.filter((c) => localDate(c.endsAt.getTime()) >= awayMode.from
    && (!awayMode.to || localDate(c.startsAt.getTime()) <= awayMode.to));
}

/**
 * Real-time instant after which nothing away mode generates is still
 * pending, so the mode can switch itself off: the window's end (explicit
 * times), or the Motzei all-off of the last covered cluster (dates only).
 * Null when it never ends on its own (open-ended) or covers nothing.
 */
export function awayLastActionAt(awayMode, clusters = [], tzid = 'UTC') {
  const win = awayWindow(awayMode, tzid);
  if (win) return Number.isFinite(win.end) ? win.end : null;
  const last = awayClusters(awayMode, clusters, tzid).at(-1);
  return last ? last.endsAt.getTime() + MOTZEI_OFF_DELAY_MS : null;
}

/**
 * Pause ("do nothing while I'm away"): does this action belong to what the
 * pause covers? Everything a covered Shabbos / Yom Tov would do, its erev and
 * Motzei rules included (they carry its clusterId), plus, with explicit times,
 * anything inside the window.
 */
function pausedBy(a, covered, win) {
  if (win && a.at >= win.start && a.at <= win.end) return true;
  return covered.some((c) => (c.id != null && a.source?.clusterId != null
    ? a.source.clusterId === c.id
    : a.at >= c.startsAt.getTime() && a.at <= c.endsAt.getTime()));
}

/**
 * Is this Shabbos / Yom Tov paused by away mode? Then nothing runs on it,
 * Child Lock included: a light someone (or a Home Assistant automation)
 * changes is left as it is.
 */
export function isPausedCluster(awayMode, cluster, tzid = 'UTC') {
  if (!awayMode?.enabled || !awayMode.pause || !awayMode.from || !cluster) return false;
  return awayClusters(awayMode, [cluster], tzid).length > 0;
}

/**
 * "Away" presence-simulation transform over a compiled action list.
 *
 * Layers bounded, seeded randomness on the user's OWN schedule so the house
 * looks lived-in rather than robotic, and, crucially, keeps lights on for
 * LESS time than normal. Only touches presence-relevant light zones (plain
 * lights, i.e. no `kind`); every other action passes through untouched.
 *
 * Two kinds of window:
 *  - Dates only (a Shabbos / Yom Tov preset, or open-ended): only actions
 *    inside a covered cluster's assur window (candle lighting → havdalah) are
 *    transformed, like Child Lock's active period. Erev prep and Chol Hamoed
 *    pass through; a covered cluster's post-havdalah turn-ONs are dropped
 *    (nobody is home to see them, and nothing would turn them off again).
 *  - Explicit times (`start`/`end`, e.g. Friday 9:00am → Sunday 10:00pm):
 *    every light action inside the window is transformed, and on the weekday
 *    evenings inside it (no rules of their own) a seeded handful of rooms is
 *    lit around sunset and turned off before bedtime.
 *
 * Transforms, per zone per LIT PERIOD (an ON … closing OFF pair, paired even
 * across midnight, so a Friday-night ON and its Saturday-12:30am OFF always
 * move/drop together; all deterministic, seeded by the day the period starts):
 *  - vary: ~varyPct% of periods stay dark entirely (ON and OFF drop together);
 *  - jitter: shift the whole period by ±jitterMin (order within it preserved);
 *  - shorten: pull the closing OFF earlier, gently in the evening, hard (and
 *    capped to DAY_CAP_MIN) during the day;
 *  - quiet hours: a period whose ON lands late at night is suppressed whole;
 *  - bedtime: outside Shabbos/Yom Tov a period never runs past quietFrom.
 *
 * Nothing is ever left on:
 *  - Motzei all-off: at each covered cluster's end, every light still ON gets
 *    a closing OFF just after havdalah;
 *  - end-of-window all-off (explicit times): every light still ON at `end` is
 *    turned off then.
 *
 * @param {Array} actions
 * @param {{ awayMode: object, zones: Array, tzid: string, clusters: Array, assurClusters?: Array,
 *           sunsetMs: (dateISO: string) => number|null,
 *           rangeStartMs?: number, rangeEndMs?: number }} opts
 *   rangeStartMs/rangeEndMs bound the simulated weekday evenings (the
 *   compiler's window); without them the whole away window is filled.
 */
export function applyAwayMode(actions, {
  awayMode, zones = [], tzid = 'UTC', clusters = [], assurClusters = null, sunsetMs = null, rangeStartMs = null, rangeEndMs = null,
} = {}) {
  // `to: null` is an OPEN-ENDED window (a vacation home, "away until I turn
  // it off"). `from` is still required: it says when the simulation starts.
  if (!awayMode?.enabled || !awayMode.from) return actions;
  const cfg = { ...DEFAULTS, ...awayMode };
  const win = awayWindow(cfg, tzid);
  const seed = cfg.seed || 'away';
  const jitterMs = Math.max(0, cfg.jitterMin) * 60_000;
  const shorten = Math.min(0.6, Math.max(0, cfg.shortenPct / 100));
  const varyP = Math.min(0.6, Math.max(0, cfg.varyPct / 100));
  const presence = new Set(zones.filter((z) => !z.kind).map((z) => z.id)); // plain lights only
  const isLight = (a) => a.type === 'setLevel' && presence.has(a.zone);
  const localDate = (ms) => DateTime.fromMillis(ms, { zone: tzid }).toFormat('yyyy-MM-dd');
  const covered = awayClusters(cfg, clusters, tzid);
  const coveredById = new Map(covered.filter((c) => c.id != null).map((c) => [c.id, c]));
  if (cfg.pause) return actions.filter((a) => !pausedBy(a, covered, win));
  // every Shabbos / Yom Tov in view, covered or not (assurClusters, when
  // given, is the full list for the range; clusters may be a subset)
  const assur = [...clusters, ...(assurClusters ?? [])].map((c) => [c.startsAt.getTime(), c.endsAt.getTime()]);
  const inAnyAssur = (ms) => assur.some(([s, e]) => ms >= s && ms <= e);
  // the spans whose actions are transformed
  const spans = win ? [[win.start, win.end]] : covered.map((c) => [c.startsAt.getTime(), c.endsAt.getTime()]);
  const spanOf = (ms) => spans.find(([s, e]) => ms >= s && ms <= e) ?? null;
  const qFrom = toMinutes(cfg.quietFrom);
  const qTo = toMinutes(cfg.quietTo);
  const inQuiet = (ms) => {
    const dt = DateTime.fromMillis(ms, { zone: tzid });
    const m = dt.hour * 60 + dt.minute;
    return qFrom <= qTo ? (m >= qFrom && m < qTo) : (m >= qFrom || m < qTo);
  };
  // the first quiet-hours start strictly after ms: "bedtime" that night
  const bedtimeAfter = (ms) => {
    const dt = DateTime.fromMillis(ms, { zone: tzid });
    let b = dt.startOf('day').plus({ minutes: qFrom });
    if (b <= dt) b = b.plus({ days: 1 });
    return b.toMillis();
  };
  const generated = (at, zone, level, source, expiresAt) => ({
    at, zone, level, type: 'setLevel', fadeSec: 0, source: { ...source, away: true }, expiresAt,
  });

  const keep = [];
  const byZone = new Map();
  for (const a of actions) {
    // flashes (reminders) and non-light zones are never touched
    if (a.type === 'flash' || !presence.has(a.zone)) { keep.push(a); continue; }
    if (spanOf(a.at)) { (byZone.get(a.zone) ?? byZone.set(a.zone, []).get(a.zone)).push(a); continue; }
    // Dates only: a covered cluster's post-havdalah turn-ON (a Motzei rule)
    // would relight the empty house right after the closing all-off, with
    // nothing to turn it off again.
    if (!win && a.level > 0) {
      const c = coveredById.get(a.source?.clusterId);
      if (c && a.at > c.endsAt.getTime()) continue;
    }
    keep.push(a);
  }

  // Per zone: walk the sorted stream and pair every ON with its closing OFF
  // into one segment, EVEN ACROSS MIDNIGHT. (Grouping by calendar day, the old
  // approach, split a Friday-23:00 ON from its Saturday-00:30 OFF: `vary` could
  // drop the OFF alone, light stuck ON all night, and independent per-day
  // jitter could invert their order. Segments make every transform atomic.)
  const out = [...keep];
  for (const [zone, arr] of byZone) {
    arr.sort((x, y) => x.at - y.at);
    const zid = String(zone);
    let prevEnd = null; // end of the previously emitted action (overlap clamp)
    let i = 0;
    while (i < arr.length) {
      // a leading/orphan OFF (no preceding ON, e.g. closing an erev-lit light)
      // passes through untouched
      if (!(arr[i].level > 0)) { prevEnd = Math.max(prevEnd ?? 0, arr[i].at); out.push(arr[i]); i += 1; continue; }
      // lit period: the ON, any intermediate level changes, the closing OFF.
      // Outside Shabbos/Yom Tov the period ends at bedtime at the latest; what
      // comes after is its own period.
      const first = arr[i];
      const span = spanOf(first.at);
      const bedtime = inAnyAssur(first.at) ? Infinity : bedtimeAfter(first.at);
      const seg = [first]; i += 1;
      while (i < arr.length && arr[i].at <= bedtime) { const a = arr[i]; seg.push(a); i += 1; if (a.level === 0) break; }
      const d = localDate(first.at); // seeded by the day the period STARTS
      if (seededRand(seed, 'vary', zid, d) < varyP) continue; // dark: ON and OFF drop together
      let jit = Math.round(randRange(-1, 1, seed, 'jitter', zid, d) * jitterMs);
      // a weekday period (erev prep, a Motzei rule) is never jittered across
      // candle lighting / havdalah into Shabbos: it keeps its own time instead
      if (bedtime !== Infinity && inAnyAssur(first.at + jit)) jit = 0;
      const moved = seg.map((a) => ({ ...a, at: a.at + jit }));
      const shiftAll = (by) => { for (const a of moved) a.at += by; };
      // jitter must never overlap the previous period: shift forward if needed
      if (prevEnd != null && moved[0].at < prevEnd + 60_000) shiftAll(prevEnd + 60_000 - moved[0].at);
      // with explicit times nothing turns on before the household has left
      if (win && moved[0].at < span[0]) shiftAll(span[0] - moved[0].at);
      const on = moved[0];
      // jittered past havdalah / the window's end: the closing all-off has
      // already run by then, so a late ON would stay lit. Drop the period.
      if (on.at > span[1]) continue;
      if (inQuiet(on.at)) continue; // no late-night turn-ons: suppress the whole period
      let off = moved[moved.length - 1].level === 0 ? moved[moved.length - 1] : null;
      if (!off && bedtime !== Infinity) {
        // a weekday period the schedule never closes (a Motzei "lights on"):
        // nobody is home to turn it off, so away mode does, at bedtime
        off = generated(bedtime + jit, zone, 0, {
          ...on.source, ruleId: 'away-bedtime-off', label: 'Away mode: off for the night',
        }, bedtime + jit + AWAY_ACTION_GRACE_MS);
        moved.push(off);
      }
      if (off) {
        const gap = off.at - on.at;
        if (gap > MIN_ON_MS) {
          // TIME-OF-DAY aware shortening: evenings (from 1.5h before sunset on)
          // keep most of their duration, that's when presence reads; daytime
          // periods are trimmed hard and capped (lights barely show in daylight).
          const sunset = sunsetMs?.(localDate(on.at));
          const isEvening = !sunset || on.at >= sunset - EVENING_LEAD_MS;
          if (isEvening) {
            off.at -= Math.round((gap - MIN_ON_MS) * shorten * 0.35 * seededRand(seed, 'cutE', zid, d));
          } else {
            off.at -= Math.round((gap - MIN_ON_MS) * Math.min(0.85, shorten * 2) * seededRand(seed, 'cutD', zid, d));
            const cap = Math.round((DAY_CAP_MIN[0] + seededRand(seed, 'cap', zid, d) * (DAY_CAP_MIN[1] - DAY_CAP_MIN[0])) * 60_000);
            if (off.at - on.at > cap) off.at = on.at + cap;
          }
          // the OFF stays after the floor and any intermediate level change
          const lastMid = moved.length > 2 ? moved[moved.length - 2].at : on.at;
          off.at = Math.max(off.at, on.at + MIN_ON_MS, lastMid + 60_000);
          if (off.expiresAt !== undefined) off.expiresAt = off.at + AWAY_ACTION_GRACE_MS;
        }
      }
      // an action away mode moved (or added, like the bedtime OFF, which copies
      // its ON's source) no longer runs "at havdalah" or any zman its rule
      // named: drop that label so a preview can't pair a 10:09 AM time with
      // "at havdalah", and mark it as away mode's timing instead
      for (let k = 0; k < moved.length; k++) {
        if ((k >= seg.length || moved[k].at !== seg[k].at) && moved[k].source) {
          const { trigger, ...rest } = moved[k].source;
          moved[k].source = { ...rest, awayMoved: true };
        }
      }
      out.push(...moved);
      prevEnd = moved[moved.length - 1].at;
    }
  }

  // Motzei all-off: any presence light still ON at havdalah (left on by the
  // schedule, an erev rule, or a lit period whose OFF was never set) is turned
  // off right after. Only that cluster's own actions count (by clusterId when
  // the compiler tagged it), so a light left on after LAST week can't read as
  // lit now. Tagged with the cluster, so the compiler's post-havdalah grace
  // bounds it like any wind-down rule. With explicit times it only runs when
  // the window is still open then; otherwise the end-of-window all-off closes.
  for (const c of covered) {
    const start = c.startsAt.getTime();
    const end = c.endsAt.getTime();
    const offAt = end + MOTZEI_OFF_DELAY_MS;
    if (win && offAt > win.end) continue;
    const ours = (a) => a.at <= end && (c.id != null ? a.source?.clusterId === c.id : a.at >= start - 86400_000);
    const lit = new Map();
    for (const a of out.filter((x) => isLight(x) && ours(x)).sort((x, y) => x.at - y.at)) {
      lit.set(a.zone, a.level > 0);
    }
    for (const [zone, on] of lit) {
      if (!on) continue;
      out.push(generated(offAt, zone, 0, {
        clusterId: c.id, dayType: c.days?.at(-1)?.dayType, ruleId: 'away-motzei-off',
        label: 'Away mode: all off after havdalah',
      }, offAt + AWAY_ACTION_GRACE_MS));
    }
  }

  if (win) out.push(...simulatedEvenings());
  if (win && Number.isFinite(win.end)) {
    // End-of-window all-off: every light still on when the window closes.
    const lookback = win.start - 36 * 3600_000;
    const lit = new Map();
    for (const a of out.filter((x) => isLight(x) && x.at >= lookback && x.at <= win.end).sort((x, y) => x.at - y.at)) {
      lit.set(a.zone, a.level > 0);
    }
    for (const [zone, on] of lit) {
      if (!on) continue;
      out.push(generated(win.end, zone, 0, {
        ruleId: 'away-end-off', label: 'Away mode: all off as the window ends',
      }, win.end + AWAY_ACTION_GRACE_MS));
    }
  }
  return out;

  // Weekday evenings inside an explicit-times window have no rules of their
  // own, so a seeded handful of rooms is lit around sunset and turned off
  // before bedtime, different rooms and times each night. Shabbos / Yom Tov
  // evenings are left to the user's own (transformed) schedule; a Motzei
  // evening starts after havdalah instead.
  function simulatedEvenings() {
    const sim = [];
    const from = Math.max(win.start, rangeStartMs ?? -Infinity);
    // an open-ended window is bounded by the compile range; without one, cap
    // it so a missing range can never loop forever
    const to = Math.min(win.end, rangeEndMs ?? from + 60 * 86400_000);
    if (!(to > from)) return sim;
    const lights = [...presence].sort((a, b) => a - b);
    if (!lights.length) return sim;
    // the brightest level the user's own schedule uses for a room (a cap)
    const levelOf = new Map();
    for (const a of actions) if (isLight(a) && a.level > 0) levelOf.set(a.zone, Math.max(levelOf.get(a.zone) ?? 0, a.level));
    const busy = out.filter((a) => isLight(a) && a.source?.ruleId !== 'away-motzei-off');
    const lastDay = DateTime.fromMillis(to, { zone: tzid }).startOf('day');
    for (let day = DateTime.fromMillis(from, { zone: tzid }).startOf('day').minus({ days: 1 }); day <= lastDay; day = day.plus({ days: 1 })) {
      const d = day.toISODate();
      const sunset = sunsetMs?.(d) ?? day.set({ hour: 19, minute: 30 }).toMillis();
      // which rooms are "in use" tonight: about half of them, never none
      let picks = lights.filter((z) => seededRand(seed, 'simPick', z, d) < 0.55);
      if (!picks.length) picks = [lights.reduce((m, z) => (seededRand(seed, 'simPick', z, d) < seededRand(seed, 'simPick', m, d) ? z : m))];
      for (const z of picks) {
        let on = sunset + Math.round(randRange(-30, 45, seed, 'simOn', z, d) * 60_000);
        let off = bedtimeAfter(sunset) - Math.round(randRange(0, 120, seed, 'simOff', z, d) * 60_000);
        const hit = assur.find(([s, e]) => s < off && e > on);
        if (hit) {
          // Motzei: the house comes back to life a little after havdalah.
          // An erev / Yom Tov evening belongs to the user's own schedule.
          if (hit[0] <= on && hit[1] + 30 * 60_000 < off) on = hit[1] + Math.round(randRange(5, 25, seed, 'simMotzei', z, d) * 60_000);
          else continue;
          if (assur.some(([s, e]) => s < off && e > on)) continue;
        }
        on = Math.max(on, from);
        off = Math.min(off, to);
        if (off - on < SIM_MIN_MS || inQuiet(on)) continue;
        // a room the schedule already drives around then keeps that instead
        if (busy.some((a) => a.zone === z && a.at >= on - 30 * 60_000 && a.at <= off + 30 * 60_000)) continue;
        const src = { ruleId: 'away-sim', label: 'Away mode: simulated evening', date: d };
        // somewhat dimmed, like someone relaxing at home: 45-80%, different
        // each night, never brighter than the user's own schedule lights it
        const dim = Math.round(randRange(45, 80, seed, 'simLvl', z, d));
        sim.push(generated(on, z, Math.min(dim, levelOf.get(z) ?? 100), src, off));
        sim.push(generated(off, z, 0, src, off + AWAY_ACTION_GRACE_MS));
      }
    }
    return sim;
  }
}

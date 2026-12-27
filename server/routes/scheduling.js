import { Router } from 'express';
import { DateTime } from 'luxon';
import { nanoid } from 'nanoid';
import { CalendarService } from '../calendar/CalendarService.js';
import { DAY_TYPES, VARIANTS_BY_DAY_TYPE, CHUL_ONLY_DAY_TYPES } from '../calendar/dayTypes.js';
import { SceneRepository } from '../engine/SceneRepository.js';
import { TimelineCompiler } from '../engine/TimelineCompiler.js';
import { ConflictDetector } from '../engine/ConflictDetector.js';
import { awayClusters } from '../engine/awayMode.js';
import { findSceneReferences, sceneDescendants } from '../engine/references.js';
import { yomTovSheet, shabbosYearSheet, FESTIVALS } from '../pdf/zmanimSheet.js';
import { omerSheet } from '../pdf/omerSheet.js';

// away mode's weekday-only actions, kept out of Shabbos / Yom Tov previews
const AWAY_WEEKDAY_RULES = new Set(['away-sim', 'away-end-off']);

export function schedulingRouter({ configStore, scheduler, notifier = null }) {
  const router = Router();

  const calendarFor = (cfg) => new CalendarService({
    location: cfg.location, times: cfg.times, locale: cfg.display?.locale,
  });
  // PDFs never use nikud: the with-nikud display locale maps to nikud-free
  const pdfCalendarFor = (cfg) => new CalendarService({
    location: cfg.location, times: cfg.times,
    locale: cfg.display?.locale === 'he' ? 'he-x-NoNikud' : cfg.display?.locale,
  });

  // ── scenes ──────────────────────────────────────────────────────────────
  router.get('/scenes', (_req, res) => res.json(configStore.get().scenes));

  router.post('/scenes', (req, res) => {
    const scene = { id: req.body.id ?? nanoid(8), ...req.body };
    const scenes = [...configStore.get().scenes, scene];
    const errors = new SceneRepository(scenes).validateAll();
    if (errors.length) return res.status(400).json({ error: errors.join('; ') });
    configStore.update({ scenes });
    res.status(201).json(scene);
  });

  router.put('/scenes/:id', (req, res) => {
    const scenes = configStore.get().scenes.map((s) => (s.id === req.params.id ? { ...req.body, id: s.id } : s));
    if (!scenes.some((s) => s.id === req.params.id)) return res.status(404).json({ error: 'scene not found' });
    const errors = new SceneRepository(scenes).validateAll();
    if (errors.length) return res.status(400).json({ error: errors.join('; ') });
    configStore.update({ scenes });
    res.json(scenes.find((s) => s.id === req.params.id));
  });

  /**
   * Delete a scene. Deleting a parent cascades to every extension (they
   * cannot resolve without it). 409 first unless force=true, listing the
   * scenes that will go and the rules that reference any of them.
   */
  router.delete('/scenes/:id', (req, res) => {
    const cfg = configStore.get();
    if (!cfg.scenes.some((s) => s.id === req.params.id)) return res.status(404).json({ error: 'scene not found' });
    const toDelete = sceneDescendants(cfg.scenes, req.params.id);
    const references = findSceneReferences(cfg, toDelete);
    const extensions = toDelete.filter((id) => id !== req.params.id)
      .map((id) => cfg.scenes.find((s) => s.id === id)?.name ?? id);
    if ((extensions.length || references.length) && req.query.force !== 'true') {
      return res.status(409).json({
        error: 'Deleting this scene also removes its extensions, and rules reference it.',
        extensions, references,
      });
    }
    configStore.update({ scenes: cfg.scenes.filter((s) => !toDelete.includes(s.id)) });
    res.json({ ok: true, deleted: toDelete, references });
  });

  /** Reorder the scene cards on the Scenes page. Body: { ids: [sceneId, ...] }.
   *  Rebuilds `scenes` in the given order; any scene omitted from `ids` is kept
   *  and appended (defensive, so nothing is ever dropped). */
  router.post('/scenes/reorder', (req, res) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
      return res.status(400).json({ error: 'ids must be an array of scene ids' });
    }
    const scenes = configStore.get().scenes;
    const byId = new Map(scenes.map((s) => [s.id, s]));
    const seen = new Set();
    const reordered = ids.map((id) => byId.get(id)).filter((s) => s && !seen.has(s.id) && seen.add(s.id));
    for (const s of scenes) if (!seen.has(s.id)) reordered.push(s);
    configStore.update({ scenes: reordered });
    res.json({ ok: true });
  });

  // scene preview: apply live with a one-time snapshot; exit restores it
  router.post('/scenes/:id/preview', async (req, res) => {
    try {
      res.json(await scheduler.startScenePreview(req.params.id));
    } catch (err) { res.status(409).json({ error: err.message }); }
  });
  router.delete('/scene-preview', async (_req, res) => {
    await scheduler.exitScenePreview({ restore: true });
    res.json({ ok: true });
  });

  router.get('/scenes/:id/resolved', (req, res) => {
    try {
      res.json(new SceneRepository(configStore.get().scenes).resolve(req.params.id));
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  // ── schedules ───────────────────────────────────────────────────────────
  router.get('/schedules/meta', (_req, res) => {
    const il = configStore.get().location.il;
    const dayTypes = DAY_TYPES.filter((dt) => !il || !CHUL_ONLY_DAY_TYPES.has(dt));
    res.json({ dayTypes, variants: VARIANTS_BY_DAY_TYPE });
  });

  /**
   * Long-horizon "when does each situation next occur". Rare variants (a
   * Shabbos that is Erev Pesach won't recur until 2045) looked broken when
   * the 16-month preview just said "no upcoming occurrence" — this lets the
   * UI say when it actually happens. Scans year-by-year, up to 30 years,
   * stopping early once every (dayType, variant) pair has a date. Cached:
   * the answer only depends on the Hebrew calendar and the IL flag.
   */
  let nextOccCache = null;
  router.get('/schedules/next-occurrences', (_req, res) => {
    const cfg = configStore.get();
    const il = Boolean(cfg.location.il);
    if (nextOccCache?.il === il && Date.now() - nextOccCache.computedAt < 24 * 3600 * 1000) {
      return res.json(nextOccCache.data);
    }
    const cal = calendarFor(cfg);
    const iso = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: cfg.location.tzid });
    const want = new Set();
    for (const [dt, variants] of Object.entries(VARIANTS_BY_DAY_TYPE)) {
      for (const v of variants) if (v !== 'guest') want.add(`${dt}|${v}`);
    }
    const data = {};
    const start = Date.now();
    outer:
    for (let year = 0; year < 30; year++) {
      const from = start + year * 365.25 * 86400000;
      for (const c of cal.clusters(iso(from), iso(from + 366 * 86400000))) {
        for (const d of c.days) {
          const k = `${d.dayType}|${d.variant}`;
          if (want.has(k)) { want.delete(k); data[k] = d.date; }
        }
        if (want.size === 0) break outer;
      }
    }
    nextOccCache = { il, computedAt: Date.now(), data };
    res.json(data);
  });

  router.get('/schedules', (_req, res) => res.json(configStore.get().schedules));

  router.get('/schedules/:dayType/:variant', (req, res) => {
    const { dayType, variant } = req.params;
    res.json(configStore.get().schedules[dayType]?.[variant] ?? { rules: [] });
  });

  router.put('/schedules/:dayType/:variant', (req, res) => {
    const { dayType, variant } = req.params;
    if (!DAY_TYPES.includes(dayType)) return res.status(400).json({ error: `unknown dayType ${dayType}` });
    if (!(VARIANTS_BY_DAY_TYPE[dayType] ?? []).includes(variant)) {
      return res.status(400).json({ error: `variant ${variant} not applicable to ${dayType}` });
    }
    const rules = (req.body?.rules ?? []).map((r) => ({ ...r, id: r.id ?? nanoid(8) }));
    for (const r of rules) {
      if (!r.action?.type) return res.status(400).json({ error: `rule ${r.id} missing action.type` });
      if (!r.trigger?.kind) return res.status(400).json({ error: `rule ${r.id} missing trigger.kind` });
    }
    const schedules = structuredClone(configStore.get().schedules);
    const entry = { rules };
    if (variant !== 'default' && variant !== 'guest') {
      // Always write both flags explicitly. configStore.update() deep-merges, so
      // an OMITTED key keeps its old value — meaning a variant could never be
      // un-inherited or have its removedIds cleared. Writing false/[] forces the
      // merge to overwrite, so "Start empty" (inheritsRegular:false, no removedIds)
      // actually detaches instead of silently reviving the old setup.
      entry.inheritsRegular = Boolean(req.body?.inheritsRegular);
      entry.removedIds = Array.isArray(req.body?.removedIds) ? req.body.removedIds : [];
    }
    schedules[dayType] = { ...(schedules[dayType] ?? {}), [variant]: entry };
    configStore.update({ schedules });
    res.json(schedules[dayType][variant]);
  });

  // ── calendar / timeline previews ────────────────────────────────────────

  // Both previews are PURE functions of (configVersion, query params) — the
  // calendar and compiler are deterministic, and everything they read (rules,
  // guest/away state, location, the away seed) lives in config. Memoize them
  // so the dashboard's 5-second poll doesn't recompute 45 days of Hebcal
  // clusters plus a full timeline compile on every tick — real CPU on a Pi.
  // Small LRU; any config change bumps configVersion and misses the cache.
  const previewMemo = new Map();
  const memoized = (key, compute) => {
    if (previewMemo.has(key)) {
      const v = previewMemo.get(key);
      previewMemo.delete(key); previewMemo.set(key, v); // LRU bump
      return v;
    }
    const value = compute();
    previewMemo.set(key, value);
    if (previewMemo.size > 40) previewMemo.delete(previewMemo.keys().next().value);
    return value;
  };

  router.get('/calendar', (req, res) => {
    const cfg = configStore.get();
    if (!cfg.location.lat) return res.status(400).json({ error: 'location not configured' });
    const from = req.query.from ?? new Date().toISOString().slice(0, 10);
    const to = req.query.to ?? new Date(Date.now() + 400 * 86400_000).toISOString().slice(0, 10);
    res.json(memoized(`cal|${cfg.configVersion}|${from}|${to}`, () => {
      const calendar = calendarFor(cfg);
      return calendar.clusters(from, to);
    }));
  });

  /** Dry-run compile for any date — the safe answer to "test as if it were Pesach 2025". */
  // Shared compile used by both the (memoized, saved-config) GET and the
  // (draft, un-memoized) POST preview. `schedules` lets the POST overlay the
  // editor's UNSAVED working rules so the timeline reflects them before Save.
  const buildTimeline = (cfg, { date, forceGuest, forceGuestOff, forceAway, forceAwayOff, schedules }) => {
    const calendar = calendarFor(cfg);
    const clusters = calendar.clusters(date, date);
    const awayMode = forceAway
      ? { ...cfg.awayMode, enabled: true, from: date, to: date, start: null, end: null }
      : (cfg.awayMode?.enabled && !forceAwayOff ? cfg.awayMode : null);
    const compiler = new TimelineCompiler({
      calendar, sceneRepo: new SceneRepository(cfg.scenes), schedules,
      guestMode: forceGuest || (!forceGuestOff && (cfg.guestMode?.enabled ?? false)),
      guestUntil: forceGuest ? null : (cfg.guestMode?.until ? new Date(cfg.guestMode.until).getTime() : null),
      awayMode,
      zones: cfg.zones,
    });
    // Two days before the date to five after, from the house's LOCAL midnight
    // (UTC midnight is the evening before in the Americas).
    const day0 = DateTime.fromISO(date, { zone: cfg.location.tzid }).startOf('day');
    const compiled = compiler.compile(clusters, day0.minus({ days: 2 }).toMillis(), day0.plus({ days: 5 }).toMillis());
    const { report } = compiled;
    // A Shabbos / Yom Tov preview shows that Shabbos / Yom Tov. Away mode's
    // simulated WEEKDAY evenings (and its end-of-window all-off) belong to no
    // cluster: the week around the date would otherwise drag in evenings of
    // the trip before or after it. They still run; the away note says so.
    const allActions = compiled.allActions.filter((a) => !AWAY_WEEKDAY_RULES.has(a.source?.ruleId));
    const conflicts = new ConflictDetector({ tzid: cfg.location.tzid, zones: cfg.zones }).detect(allActions, clusters);
    // Whether a guest overlay is even possible here: does any day-type in the
    // clusters have guest rules? Drives the "show guest overlay" toggle so it
    // only appears when applicable.
    const guestAvailable = clusters.some((c) => c.days.some((d) => schedules?.[d.dayType]?.guest?.rules?.length > 0));
    // Whether away mode shaped this preview, so any page showing it can say so
    // (the calendar modal opens any Shabbos, not just the dashboard's next one)
    const away = awayMode && awayClusters(awayMode, clusters, cfg.location.tzid).length
      ? { pause: Boolean(awayMode.pause), weekdays: Boolean(awayMode.start) }
      : null;
    return { date, clusters, actions: allActions, report, conflicts, guestAvailable, away };
  };

  // date + guest/away flags shared by the timeline GET and POST.
  const timelineParams = (src) => ({
    date: src.date ?? new Date().toISOString().slice(0, 10),
    // guest=1 forces a guest-on compile for the schedule editor's preview, so
    // the user sees the effect of guest rules even while guest mode is off in
    // the app (guestUntil=null → guest rules apply to the previewed date).
    forceGuest: src.guest === '1' || src.guest === 'true' || src.guest === true,
    // guest=0 forces guest OFF, so a preview can HIDE the overlay even while
    // guest mode is globally on (the "show/hide guest overlay" toggle).
    forceGuestOff: src.guest === '0' || src.guest === 'false' || src.guest === false,
    forceAway: src.away === '1' || src.away === 'true' || src.away === true,
    // away=0 leaves away mode out even while it's on: the schedule editor shows
    // the rules as written, not the trip's randomized version of them.
    forceAwayOff: src.away === '0' || src.away === 'false' || src.away === false,
  });

  router.get('/timeline', (req, res) => {
    const cfg = configStore.get();
    if (!cfg.location.lat) return res.status(400).json({ error: 'location not configured' });
    const p = timelineParams(req.query);
    res.json(memoized(`tl|${cfg.configVersion}|${p.date}|${p.forceGuest}|${p.forceGuestOff}|${p.forceAway}|${p.forceAwayOff}`,
      () => buildTimeline(cfg, { ...p, schedules: cfg.schedules })));
  });

  // Draft preview: overlay the editor's UNSAVED working rules for one
  // day-type/variant onto saved config and compile, WITHOUT persisting. Lets the
  // schedule editor's timeline update live as rules are added/edited/copied,
  // before the user presses Save. Not memoized (drafts change constantly).
  router.post('/timeline/preview', (req, res) => {
    const cfg = configStore.get();
    if (!cfg.location.lat) return res.status(400).json({ error: 'location not configured' });
    const { dayType, variant, rules, inheritsRegular, removedIds } = req.body?.draft ?? {};
    if (!DAY_TYPES.includes(dayType)) return res.status(400).json({ error: `unknown dayType ${dayType}` });
    if (!(VARIANTS_BY_DAY_TYPE[dayType] ?? []).includes(variant)) {
      return res.status(400).json({ error: `variant ${variant} not applicable to ${dayType}` });
    }
    const entry = { rules: Array.isArray(rules) ? rules : [] };
    if (variant !== 'default' && variant !== 'guest') {
      entry.inheritsRegular = Boolean(inheritsRegular);
      entry.removedIds = Array.isArray(removedIds) ? removedIds : [];
    }
    const schedules = { ...cfg.schedules, [dayType]: { ...(cfg.schedules[dayType] ?? {}), [variant]: entry } };
    res.json(buildTimeline(cfg, { ...timelineParams(req.body ?? {}), schedules }));
  });

  // Guest and away mode run side by side. They only clash on a Shabbos/Yom
  // Tov that BOTH cover (guests are home, yet the house should look empty).
  // The one cluster guest mode covers: the active-or-next one when turning it
  // on, or the one ending at its stored `until`.
  const guestCluster = (cfg, until = cfg.guestMode?.until) => {
    if (!cfg.location.lat) return null;
    const now = Date.now();
    const from = new Date(now - 2 * 86400_000).toISOString().slice(0, 10);
    const to = new Date(now + 400 * 86400_000).toISOString().slice(0, 10);
    const all = calendarFor(cfg).clusters(from, to);
    if (until == null) return all.find((c) => c.endsAt.getTime() > now) ?? null;
    const u = new Date(until).getTime();
    return all.find((c) => Math.abs(c.endsAt.getTime() - u) < 60_000) ?? null;
  };
  const awayCovers = (awayMode, cluster, tzid) => Boolean(
    awayMode?.enabled && cluster && awayClusters(awayMode, [cluster], tzid).length);

  /**
   * Toggle guest mode. Enabling computes an expiry ("until") = havdalah of the
   * active-or-next cluster, so guest mode auto-turns-off after that one
   * Shabbos/Yom Tov. Disabling clears it.
   */
  router.post('/guest-mode', (req, res) => {
    const cfg = configStore.get();
    const enabled = Boolean(req.body?.enabled);
    const cluster = enabled ? guestCluster(cfg, null) : null;
    const until = cluster ? cluster.endsAt.toISOString() : null;
    // Away mode covering this same Shabbos/Yom Tov is the one real clash: say
    // so (409) unless the caller confirmed replacing it. Any other away window
    // (next week, a later Yom Tov) stays on untouched.
    const clash = enabled && awayCovers(cfg.awayMode, cluster, cfg.location.tzid);
    if (clash && !req.body?.replace) {
      return res.status(409).json({
        error: `Away mode also covers ${cluster.label}`, conflict: 'away', label: cluster.label,
      });
    }
    const wasEnabled = cfg.guestMode?.enabled;
    configStore.update({ guestMode: { enabled, until }, ...(clash ? { awayMode: { enabled: false, from: null, to: null, start: null, end: null, label: null } } : {}) });
    scheduler.recompile();
    // notify only on the ON transition (the auto-OFF is notified from the scheduler)
    if (enabled && !wasEnabled) {
      const endsHuman = until
        ? new Date(until).toLocaleString('en-US', { timeZone: cfg.location.tzid, weekday: 'short', hour: 'numeric', minute: '2-digit' })
        : null;
      notifier?.send('guest-mode-on', { label: cluster?.label, endsHuman, awayOff: Boolean(clash) });
    }
    res.json({ enabled, until, cluster: cluster ? { label: cluster.label, endsAt: cluster.endsAt } : null, awayOff: clash });
  });

  // ── away mode (presence simulation) ──────────────────────────────────────
  const FEST = {
    'pesach-1': 'Pesach', 'pesach-2': 'Pesach', 'pesach-7': 'Pesach', 'pesach-8': 'Pesach',
    'sukkos-1': 'Sukkos', 'sukkos-2': 'Sukkos', 'shmini-atzeres': 'Sukkos', 'simchas-torah': 'Sukkos',
    'shavuos-1': 'Shavuos', 'shavuos-2': 'Shavuos',
    'rosh-hashanah-1': 'Rosh Hashanah', 'rosh-hashanah-2': 'Rosh Hashanah',
    'yom-kippur': 'Yom Kippur',
  };
  const festOf = (c) => { for (const d of c.days) if (FEST[d.dayType]) return FEST[d.dayType]; return null; };
  const shortDate = (iso) => new Date(`${iso}T12:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  // 'YYYY-MM-DDTHH:mm' (house-local wall time) → "Fri Aug 8, 9:00 AM"
  const humanLocal = (local) => DateTime.fromISO(local).toFormat('ccc LLL d, h:mm a');

  // Suggested away windows: the next several Shabbosos (rolling — always
  // upcoming), and every whole festival in the coming year (Chol Hamoed is
  // skipped automatically by the transform). Returns { shabbosos, festivals }.
  router.get('/away-presets', (_req, res) => {
    const cfg = configStore.get();
    if (!cfg.location.lat) return res.json({ shabbosos: [], festivals: [] });
    const now = Date.now();
    const today = new Date().toISOString().slice(0, 10);
    const horizon = new Date(now + 380 * 86400_000).toISOString().slice(0, 10);
    const clusters = calendarFor(cfg).clusters(today, horizon).filter((c) => c.endsAt.getTime() > now);

    const shabbosos = clusters
      .filter((c) => c.days.every((d) => d.dayType === 'shabbos'))
      .slice(0, 8)
      .map((c) => ({ label: `Shabbos · ${shortDate(c.days[0].date)}`, from: c.days[0].date, to: c.days.at(-1).date }));

    const festivals = [];
    const grouped = new Set();
    for (let i = 0; i < clusters.length; i++) {
      const fest = festOf(clusters[i]);
      if (!fest || grouped.has(clusters[i])) continue;
      const group = [clusters[i]];
      for (let j = i + 1; j < clusters.length; j++) {
        const gap = (clusters[j].startsAt.getTime() - group[group.length - 1].endsAt.getTime()) / 86400_000;
        if (gap >= 0 && gap < 20 && festOf(clusters[j]) === fest) group.push(clusters[j]);
      }
      group.forEach((g) => grouped.add(g));
      const from = group[0].days[0].date; const to = group[group.length - 1].days.at(-1).date;
      const range = (f, t) => `${shortDate(f)}${t !== f ? `–${shortDate(t)}` : ''}`;
      // Two-part festivals (Pesach I-II … VII-VIII; Sukkos … Shmini/Simchas
      // Torah): offer the whole thing OR just its first/last days.
      if (group.length > 1) {
        const first = group[0]; const last = group[group.length - 1];
        festivals.push({ label: `${fest}: entire · ${range(from, to)}`, from, to });
        festivals.push({ label: `${fest}: first days · ${range(first.days[0].date, first.days.at(-1).date)}`,
          from: first.days[0].date, to: first.days.at(-1).date });
        festivals.push({ label: `${fest}: last days · ${range(last.days[0].date, last.days.at(-1).date)}`,
          from: last.days[0].date, to: last.days.at(-1).date });
      } else {
        festivals.push({ label: `${fest} · ${range(from, to)}`, from, to });
      }
    }
    res.json({ shabbosos, festivals });
  });

  router.post('/away-mode', (req, res) => {
    const cfg = configStore.get();
    const enabled = Boolean(req.body?.enabled);
    if (!enabled) {
      configStore.update({ awayMode: { enabled: false, from: null, to: null, start: null, end: null, label: null } });
      scheduler.recompile();
      return res.json({ enabled: false });
    }
    const { label } = req.body ?? {};
    let { from } = req.body ?? {};
    // `to: null` = open-ended ("away until I turn it off", a vacation home).
    // Nothing auto-expires it; only the user turning away mode off ends it.
    let to = req.body?.to ?? null;
    // Opt-in: explicit local start/end times extend the window past Shabbos /
    // Yom Tov into the days around it (simulated weekday evenings). Both or
    // neither; they define the window, so from/to become their dates.
    const start = req.body?.start ?? null;
    const end = req.body?.end ?? null;
    const LOCAL_DT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
    // No `end` with a `start`: open-ended ("leaving Thursday, until I turn it
    // off"), weekday evenings included, never ending on its own.
    if (start != null || end != null) {
      if (!LOCAL_DT.test(start ?? '') || (end != null && (!LOCAL_DT.test(end) || start >= end))) {
        return res.status(400).json({ error: 'Pick a start and an end time, with the end after the start' });
      }
      const tz = cfg.location.tzid;
      if (end != null && DateTime.fromISO(end, { zone: tz }).toMillis() <= Date.now()) {
        return res.status(400).json({ error: 'That window has already ended' });
      }
      from = start.slice(0, 10);
      to = end != null ? end.slice(0, 10) : null;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from ?? '')) {
      return res.status(400).json({ error: 'A valid start date is required' });
    }
    if (to !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to)) {
      return res.status(400).json({ error: 'A valid from/to date range is required' });
    }
    // Guest mode stays on unless this window covers ITS Shabbos/Yom Tov (the
    // one real clash): then say so (409) unless the caller confirmed.
    // pause = "do nothing while I'm away" instead of simulating presence
    const pause = Boolean(req.body?.pause);
    const awayMode = { ...cfg.awayMode, enabled: true, pause, from, to, start, end, label: label ?? null };
    const gc = cfg.guestMode?.enabled ? guestCluster(cfg) : null;
    const clash = awayCovers(awayMode, gc, cfg.location.tzid);
    if (clash && !req.body?.replace) {
      return res.status(409).json({
        error: `Guest mode is on for ${gc.label}`, conflict: 'guest', label: gc.label,
      });
    }
    configStore.update({ awayMode, ...(clash ? { guestMode: { enabled: false, until: null } } : {}) });
    scheduler.recompile();
    notifier?.send('away-mode-on', {
      pause, label: label ?? null, from: shortDate(from), to: to ? shortDate(to) : null,
      ...(start ? { startHuman: humanLocal(start), endHuman: end ? humanLocal(end) : null } : {}),
      guestOff: Boolean(clash),
    });
    res.json({ enabled: true, pause, from, to, start, end, label: label ?? null, guestOff: clash });
  });

  router.post('/compile', (_req, res) => {
    scheduler.recompile();
    res.json({ report: scheduler.compiled.report, conflicts: scheduler.compiled.conflicts });
  });

  /** Hebrew date for each civil date in a range (calendar display). */
  router.get('/hebrew-dates', (req, res) => {
    const cfg = configStore.get();
    if (!cfg.location.lat) return res.status(400).json({ error: 'location not configured' });
    const from = req.query.from ?? new Date().toISOString().slice(0, 10);
    const to = req.query.to ?? new Date(Date.now() + 40 * 86400_000).toISOString().slice(0, 10);
    res.json(calendarFor(cfg).hebrewDates(from, to));
  });

  router.get('/zmanim', (req, res) => {
    const cfg = configStore.get();
    if (!cfg.location.lat) return res.status(400).json({ error: 'location not configured' });
    const date = req.query.date ?? new Date().toISOString().slice(0, 10);
    res.json(calendarFor(cfg).zmanim(date));
  });

  // ── printable zmanim PDFs (hebcal-computed) ───────────────────────────────
  const streamPdf = (res, doc, filename, download) => {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${filename}"`);
    doc.pipe(res);
  };
  router.get('/pdf/yomtov/:festival', (req, res) => {
    const cfg = configStore.get();
    if (!cfg.location.lat) return res.status(400).json({ error: 'location not configured' });
    const festival = req.params.festival;
    if (!FESTIVALS.includes(festival)) return res.status(404).json({ error: 'unknown festival' });
    const doc = yomTovSheet(pdfCalendarFor(cfg), festival, req.query.from);
    if (!doc) return res.status(404).json({ error: 'no upcoming occurrence found' });
    streamPdf(res, doc, `${festival}-zmanim.pdf`, req.query.download === '1');
  });
  router.get('/pdf/shabbos-year', (req, res) => {
    const cfg = configStore.get();
    if (!cfg.location.lat) return res.status(400).json({ error: 'location not configured' });
    const from = req.query.from || new Date().toISOString().slice(0, 10);
    streamPdf(res, shabbosYearSheet(pdfCalendarFor(cfg), from), `shabbos-times-${from}.pdf`, req.query.download === '1');
  });
  router.get('/pdf/omer', (req, res) => {
    const cfg = configStore.get();
    if (!cfg.location.lat) return res.status(400).json({ error: 'location not configured' });
    const from = req.query.from || new Date().toISOString().slice(0, 10);
    streamPdf(res, omerSheet(pdfCalendarFor(cfg), from), 'sefiras-haomer.pdf', req.query.download === '1');
  });

  return router;
}

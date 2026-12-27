import { api } from '../api.js';
import { el, clear, mount, modal, levelBadge, fmtDateTime, awayTag, pollWhileMounted, pageHeader, toast, fmtState, todayISO, localISO, variantLabel, select, groupedSelect, checkRow, fmtLocalDT } from '../ui.js';
import { icon } from '../icons.js';
import { timelineView, clusterDayLabels, guestPreviewNote, awayPreviewNote } from '../components/timeline.js';
import { groupKeyForDayType, dayTypeLabel } from './schedules.js';

function countdown(target) {
  const ms = new Date(target) - Date.now();
  if (ms <= 0) return 'now';
  const d = Math.floor(ms / 86400000);
  const h = Math.floor((ms % 86400000) / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return d > 0 ? `in ${d}d ${h}h` : `in ${h}h ${m}m`;
}

export async function dashboardPage() {
  const container = el('div', { class: 'space-y-5' });
  draw.saving = false;
  await draw(container, true);
  pollWhileMounted(container, () => draw(container, false), 5000);

  // away mode changed elsewhere (the banner's Turn off): show it at once
  const onAwayChange = (e) => {
    const { awayMode, away, done } = e.detail;
    draw.saving = true;
    draw(container, false, { settings: { awayMode: { ...draw.last?.settings?.awayMode, ...awayMode } }, health: { away } });
    done.finally(() => { draw.saving = false; });
  };
  window.addEventListener('smartoneg:away-change', onAwayChange);

  // live device tiles via SSE
  const es = new EventSource('/api/devices/stream');
  es.onmessage = (ev) => {
    const { id, level } = JSON.parse(ev.data);
    const badge = container.querySelector(`[data-tile="${id}"]`);
    if (badge) badge.replaceWith(levelBadgeFor(id, level, draw.zonesCache ?? []));
  };
  new MutationObserver((_, obs) => {
    if (!document.body.contains(container)) { es.close(); obs.disconnect(); window.removeEventListener('smartoneg:away-change', onAwayChange); }
  }).observe(document.getElementById('app'), { childList: true, subtree: true });

  return container;
}

function levelBadgeFor(id, level, zones) {
  const z = zones.find((zz) => zz.id === id);
  const node = levelBadge(level, z?.dimmable ?? true);
  node.setAttribute('data-tile', id);
  return node;
}

/**
 * Render the dashboard. `optimistic` ({ settings, health } patches) re-renders
 * at once from the last fetched data with a mode change applied, so a guest /
 * away toggle shows on the click rather than a few round trips later; the
 * real refresh follows when the server confirms.
 */
async function draw(container, firstLoad, optimistic = null) {
  // The 5s background poll must not reshuffle the dashboard under an open
  // dialog, or while a mode change is being saved (it would briefly show the
  // old state). But the FIRST render is the page's initial paint and must
  // always run — even if a modal is still closing (e.g. the schedules "discard
  // changes" confirm on the way here), or the page stays blank until the next
  // poll fires ~5s later.
  if (!firstLoad && !optimistic && (draw.saving || document.querySelector('#modal-root > *'))) return;
  // a newer draw supersedes this one: a slow poll landing after an
  // optimistic render must not paint the old state back
  const gen = (draw.gen = (draw.gen ?? 0) + 1);
  let health, clusters, zones, settings, compileRes, scenes, upcomingTimeline;
  if (optimistic && draw.last) {
    ({ health, clusters, zones, settings, compileRes, scenes, upcomingTimeline } = draw.last);
    settings = { ...settings, ...optimistic.settings };
    health = { ...health, ...optimistic.health };
  } else {
    [health, clusters, zones, settings, compileRes, scenes] = await Promise.all([
      api.get('/api/health'),
      api.get(`/api/calendar?from=${todayISO()}&to=${localISO(new Date(Date.now() + 45 * 86400000))}`).catch(() => []),
      api.get('/api/zones'),
      api.get('/api/settings'),
      firstLoad || !draw.lastCompile ? api.post('/api/compile').catch(() => null) : Promise.resolve(draw.lastCompile),
      api.get('/api/scenes').catch(() => []),
    ]);
    if (gen !== draw.gen) return;
  }
  draw.lastCompile = compileRes;
  draw.zonesCache = zones;
  const now = Date.now();
  const active = clusters.find((c) => new Date(c.startsAt) <= now && now <= new Date(c.endsAt));
  const next = clusters.find((c) => new Date(c.startsAt) > now);
  const featured = active ?? next;
  const conflicts = compileRes?.conflicts ?? [];
  const report = compileRes?.report;
  const locale = settings.display?.locale ?? 'ashkenazi';
  const dayName = (dt) => dayTypeLabel(dt, locale);
  // "Fri, Oct 2" — a bare 2026-10-02 in prose reads like a log line
  const friendlyDate = (iso) => new Date(`${iso}T12:00`)
    .toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

  // Warnings are for things that are actually WRONG: rules that fight each
  // other, and days the schedule doesn't cover at all.
  const warnings = [
    ...conflicts.map((w) => ({ text: w.message, extra: w.suggestion })),
    ...(report?.unscheduledDays ?? []).map((v) => ({
      text: `${friendlyDate(v.date)}: ${dayName(v.dayType)} has no schedule at all.`, link: '#/schedules',
    })),
  ];
  // An unconfigured variant is NOT a problem — the day is covered, it just
  // falls back to the regular rules, which is usually what you want. It lives
  // in its own neutral card (and is flagged again in the rule editor/timeline,
  // where you'd actually act on it).
  // Parenthetical, not a sentence: variantLabel yields both predicates
  // ("falls on Shabbos") and proper names ("Shabbos Chanukah"), so
  // "<day> <variant> this year" would read "Shabbos Shabbos Chanukah".
  const notices = (report?.unconfiguredVariants ?? []).map((v) => ({
    text: `${friendlyDate(v.date)}: ${dayName(v.dayType)} (${variantLabel(v.variant)}).`,
    extra: `No schedule of its own, so your regular ${dayName(v.dayType)} rules will be used.`,
    link: '#/schedules',
  }));

  // Bridge status chip: prefer the server's per-bridge breakdown
  // (health.bridges); fall back to a zone/settings-derived list at the
  // aggregate state for older servers. 'virtual' (manual devices) isn't a
  // bridge. Stable order, Lutron first.
  const BRIDGE_LABEL = { lutron: 'Lutron', hubitat: 'Hubitat', ecobee: 'Ecobee', homeassistant: 'Home Assistant', homebridge: 'Homebridge', matter: 'Matter', envisalink: 'EnvisaLink' };
  const bridgeOrder = Object.keys(BRIDGE_LABEL);
  let bridgeList;
  if (Array.isArray(health.bridges) && health.bridges.length) {
    bridgeList = health.bridges.map((b) => ({ label: BRIDGE_LABEL[b.source] ?? b.source, connected: Boolean(b.connected) }));
  } else {
    const usedSources = new Set(zones.map((z) => z.source ?? 'lutron'));
    bridgeList = bridgeOrder
      .filter((s) => usedSources.has(s) || (s === 'lutron' ? settings.lutron?.enabled !== false : settings[s]?.enabled))
      .map((s) => ({ label: BRIDGE_LABEL[s], connected: Boolean(health.devicesConnected ?? health.lutronConnected) }));
  }
  bridgeList.sort((a, b) => bridgeOrder.findIndex((s) => BRIDGE_LABEL[s] === a.label) - bridgeOrder.findIndex((s) => BRIDGE_LABEL[s] === b.label));
  const bridgesUp = bridgeList.filter((b) => b.connected).length;
  const bridgesDown = bridgeList.length - bridgesUp;
  const bridgeLabel = bridgeList.length === 1 ? `${bridgeList[0].label} bridge` : (bridgeList.length ? 'Bridges' : 'Bridge');
  // an inactive standby keeps its bridges intentionally disconnected until it
  // takes over, that's "on hold", not a fault
  const standbyIdle = health.failover?.role === 'standby' && !health.failoverActive;
  let bridgeValue; let bridgeTone;
  if (standbyIdle) { bridgeValue = 'Disconnected · On hold'; bridgeTone = 'warn'; }
  else if (bridgeList.length <= 1) { bridgeValue = bridgesUp ? 'Connected' : 'Disconnected'; bridgeTone = bridgesUp ? 'ok' : 'bad'; }
  else if (bridgesDown === 0) { bridgeValue = 'All connected'; bridgeTone = 'ok'; }
  else { bridgeValue = `${bridgesUp} connected · ${bridgesDown} offline`; bridgeTone = 'bad'; }
  const bridgeTip = bridgeList.length ? 'Click for details' : undefined;
  // The Bridges modal is LIVE: it re-polls health while open, so a bridge
  // reconnecting (e.g. right after a takeover) updates the rows in place —
  // the modal must never disagree with the dashboard card behind it.
  const openBridges = bridgeList.length ? () => {
    const body = el('div', {});
    const renderRows = (list, idle) => mount(clear(body),
      el('div', { class: 'space-y-2' },
        ...list.map((b) => el('div', { class: 'flex items-center justify-between gap-4 rounded-xl border border-stone-200 dark:border-stone-700 p-3' },
          el('div', { class: 'flex items-center gap-2.5 min-w-0' },
            el('span', { class: `w-2.5 h-2.5 rounded-full shrink-0 ${b.connected ? 'bg-emerald-500' : idle ? 'bg-amber-500' : 'bg-rose-500'}` }),
            el('span', { class: 'font-medium truncate' }, b.label)),
          el('span', { class: `text-sm font-semibold shrink-0 ${b.connected ? 'text-emerald-600 dark:text-emerald-400' : idle ? 'text-amber-600 dark:text-amber-400' : 'text-rose-600 dark:text-rose-400'}` }, b.connected ? 'Connected' : idle ? 'On hold' : 'Offline'))),
        el('p', { class: 'hint mt-3' }, idle
          ? 'This is the backup instance and it is standing by, so it deliberately keeps its bridges disconnected. The moment the primary goes down, it connects to them and takes over control. Nothing is wrong.'
          : 'An offline bridge is one SmartOneg can’t reach right now, so it can’t control or monitor those devices, scheduled changes and Child Lock for them pause until it’s back. The devices keep working on their own; SmartOneg reconnects automatically and re-applies the correct scheduled state when it does.')));
    renderRows(bridgeList, standbyIdle);
    modal({ title: 'Bridges', body });
    pollWhileMounted(body, async () => {
      const h = await api.get('/api/health').catch(() => null);
      if (!h || !Array.isArray(h.bridges)) return;
      const list = h.bridges.map((b) => ({ label: BRIDGE_LABEL[b.source] ?? b.source, connected: Boolean(b.connected) }));
      list.sort((a, b) => bridgeOrder.findIndex((s) => BRIDGE_LABEL[s] === a.label) - bridgeOrder.findIndex((s) => BRIDGE_LABEL[s] === b.label));
      renderRows(list, (h.failover?.role ?? h.role) === 'standby' && !h.failoverActive);
    }, 4000);
  } : undefined;
  const parsha = featured?.days.find((d) => d.parsha)?.parsha;
  const guestOn = Boolean(settings.guestMode?.enabled);
  // "active" = within a week of the window (or ongoing); further out is only
  // "scheduled" (a banner, not an ON card).
  const awayEnabled = Boolean(settings.awayMode?.enabled);
  const awayActive = Boolean(health.away?.active);
  const awayPaused = Boolean(settings.awayMode?.enabled && settings.awayMode?.pause); // "do nothing" away
  const awayScheduled = Boolean(health.away?.scheduled);
  const redrawModes = () => { draw.lastCompile = null; draw(container, true); };
  // Show an away change on the click: the dashboard and banner flip now and
  // the save runs behind. `save` resolves truthy when it took; on a failure
  // or a declined guest-mode question, the banner goes back as it was. Either
  // way a real refresh follows.
  const awayNow = (awayMode, away, save) => {
    const before = health.away ?? { active: false };
    window.dispatchEvent(new CustomEvent('smartoneg:optimistic-banner', { detail: { away } }));
    draw.saving = true;
    draw(container, false, { settings: { awayMode: { ...settings.awayMode, ...awayMode } }, health: { away } });
    (async () => {
      let ok = false;
      try { ok = Boolean(await save()); } catch (err) { toast(err.message, 'error'); }
      if (!ok) window.dispatchEvent(new CustomEvent('smartoneg:optimistic-banner', { detail: { away: before } }));
      draw.saving = false;
      redrawModes();
    })();
  };
  // Guest and away mode run side by side. Only when both cover the SAME
  // Shabbos/Yom Tov does the server refuse (409) and say which: ask, then
  // retry with `replace` so the other mode is switched off.
  const postMode = async (url, body, ask) => {
    try {
      return await api.post(url, body);
    } catch (err) {
      if (err.status !== 409 || !err.data?.conflict) throw err;
      const ok = await new Promise((resolve) => {
        let answered = false;
        modal({
          ...ask(err.data.label),
          onConfirm: () => { answered = true; resolve(true); },
          onClose: () => { if (!answered) resolve(false); },
        });
      });
      return ok ? api.post(url, { ...body, replace: true }) : null;
    }
  };

  // Away mode setup:
  //   0. What SmartOneg does: make the house look lived-in, or do nothing at
  //      all (a secure building, or Home Assistant handles leaving). Starts on
  //      whichever was chosen last time.
  //   1. How long: one Shabbos/Yom Tov, a date range, or until I turn it off.
  //   2. Also light up the house on weeknights? (opt-in, lived-in only; most people run weekdays
  //      in Home Assistant / HomeKit). On, it asks when you leave and get back.
  // A live summary says exactly what will happen; one button turns it on.
  const openAwayModal = async () => {
    const { shabbosos = [], festivals = [] } = await (draw.presets?.list ?? api.get('/api/away-presets').catch(() => ({})));
    const presets = [...shabbosos, ...festivals];
    const dayShift = (iso, n) => { const d = new Date(`${iso}T12:00:00`); d.setDate(d.getDate() + n); return localISO(d); };
    const nowHM = () => new Date().toTimeString().slice(0, 5);
    const short = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

    let pause = Boolean(settings.awayMode?.pause); // "do nothing" instead of lived-in
    let mode = presets.length ? 'one' : 'dates'; // 'one' | 'dates' | 'open'
    let presetIdx = 0;
    const preset = () => presets[presetIdx];

    // ── 1. how long ──
    const presetSel = groupedSelect([
      shabbosos.length && { label: 'Shabbos', options: shabbosos.map((p, i) => [String(i), p.label]) },
      festivals.length && { label: 'Yom Tov', options: festivals.map((f, i) => [String(shabbosos.length + i), f.label]) },
    ].filter(Boolean), '0', (v) => { presetIdx = Number(v); prefillTimes(); sync(); }, 'select w-full');
    const cFrom = el('input', { class: 'input', type: 'date', value: todayISO(), oninput: () => { prefillTimes(); sync(); } });
    const cTo = el('input', { class: 'input', type: 'date', value: dayShift(todayISO(), 7), oninput: () => { prefillTimes(); sync(); } });
    const oFrom = el('input', { class: 'input !w-auto', type: 'date', value: todayISO(), oninput: () => { prefillTimes(); sync(); } });
    const panels = {
      one: el('div', {}, presetSel),
      dates: el('div', { class: 'flex items-center gap-2 flex-wrap' }, cFrom, el('span', { class: 'text-stone-400' }, 'to'), cTo),
      open: el('div', { class: 'flex items-center gap-2 flex-wrap' }, el('span', { class: 'text-stone-500 dark:text-stone-400' }, 'Starting'), oFrom),
    };
    const MODES = [
      ...(presets.length ? [['one', 'Shabbos / Yom Tov']] : []),
      ['dates', 'Dates'],
      ['open', 'Until I turn it off'],
    ];
    const segBtns = MODES.map(([m, label]) => el('button', {
      type: 'button', 'aria-pressed': 'false',
      class: 'rounded-full px-2 py-1.5 text-[13.5px] font-medium leading-tight transition-colors text-stone-600 dark:text-stone-300 aria-pressed:bg-white aria-pressed:text-stone-900 aria-pressed:shadow-sm dark:aria-pressed:bg-stone-700 dark:aria-pressed:text-white',
      onclick: () => { mode = m; prefillTimes(); sync(); },
    }, label));
    const seg = el('div', { class: `grid ${MODES.length === 3 ? "grid-cols-3" : "grid-cols-2"} gap-1 rounded-full bg-stone-100 dark:bg-white/[0.06] p-1`, role: 'group', 'aria-label': 'How long' }, segBtns);

    // ── 0. what SmartOneg does while you're away ──
    const KINDS = [[false, 'Make it look lived-in'], [true, 'Do nothing']];
    const kindBtns = KINDS.map(([p, label]) => el('button', {
      type: 'button', 'aria-pressed': 'false', class: segBtns[0].className,
      onclick: () => { pause = p; sync(); },
    }, label));
    const kindSeg = el('div', { class: 'grid grid-cols-2 gap-1 rounded-full bg-stone-100 dark:bg-white/[0.06] p-1', role: 'group', 'aria-label': 'While you\'re away' }, kindBtns);
    const kindHint = el('p', { class: 'hint' });

    // ── 2. weekday evenings (opt-in) ──
    const xStart = el('input', { class: 'input !w-auto', type: 'datetime-local', 'aria-label': 'Leaving', oninput: () => sync() });
    const xEnd = el('input', { class: 'input !w-auto', type: 'datetime-local', 'aria-label': 'Back', oninput: () => sync() });
    const backLabel = el('span', { class: 'label !mb-0' }, 'Back');
    const timesRow = el('div', { class: 'grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 ml-8' },
      el('span', { class: 'label !mb-0' }, 'Leaving'), xStart, backLabel, xEnd);
    const weekdaysBox = el('div', {});
    const weekdays = checkRow('Also light up the house on weeknights', {
      hint: 'While you\'re away, a few lights turn on, dimmed, around sunset each weeknight, a different mix of rooms every night, and go off by bedtime, so the house looks lived-in all week. Lights that are already on, like ones another automation runs, are never touched. Leave this off to only run your lights on Shabbos and Yom Tov.',
      onchange: () => { prefillTimes(); sync(); },
    });
    weekdaysBox.append(weekdays.node, timesRow);
    // leave/back follow whatever "how long" says; the user can adjust them after
    const prefillTimes = () => {
      if (mode === 'one' && preset()) {
        xStart.value = `${dayShift(preset().from, -1)}T09:00`;
        xEnd.value = `${dayShift(preset().to ?? preset().from, 1)}T22:00`;
      } else if (mode === 'dates') {
        xStart.value = `${cFrom.value}T${cFrom.value === todayISO() ? nowHM() : '09:00'}`;
        xEnd.value = `${cTo.value}T22:00`;
      } else {
        xStart.value = `${oFrom.value}T${oFrom.value === todayISO() ? nowHM() : '09:00'}`;
      }
    };

    // ── summary: what will actually happen ──
    const summary = el('div', { class: 'rounded-xl border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50 dark:bg-indigo-950/30 px-3.5 py-3 text-[14px] text-indigo-950 dark:text-indigo-100' });
    // returns the request, or an error string when the form isn't valid yet
    const plan = () => {
      if (weekdays.input.checked && !pause) {
        if (!xStart.value) return 'Pick when you leave.';
        if (mode !== 'open' && (!xEnd.value || xEnd.value <= xStart.value)) return 'Pick when you get back, after you leave.';
        return { start: xStart.value, end: mode === 'open' ? null : xEnd.value, label: mode === 'one' ? preset()?.label ?? null : null };
      }
      if (mode === 'one') return preset() ? { from: preset().from, to: preset().to, label: preset().label } : 'Pick a Shabbos or Yom Tov.';
      if (mode === 'dates') return cFrom.value && cTo.value && cFrom.value <= cTo.value ? { from: cFrom.value, to: cTo.value, label: null } : 'Pick a start date and an end date, in that order.';
      return oFrom.value ? { from: oFrom.value, to: null, label: null } : 'Pick a start date.';
    };
    const sync = () => {
      const wk = weekdays.input.checked && !pause; // weeknights are a lived-in extra
      kindBtns.forEach((b, k) => b.setAttribute('aria-pressed', String(KINDS[k][0] === pause)));
      kindHint.textContent = pause
        ? 'SmartOneg does nothing on those days: no schedules, reminders or Child Lock, and it won\'t trigger or turn off Home Assistant automations. Anything Home Assistant runs on its own still works.'
        : 'Your lights run a randomized version of your own schedule: times shifted a little, evenings kept lit, days only briefly, so the house looks lived-in. Lights go off after havdalah.';
      weekdaysBox.classList.toggle('hidden', pause);
      segBtns.forEach((b, k) => b.setAttribute('aria-pressed', String(MODES[k][0] === mode)));
      for (const [m, node] of Object.entries(panels)) {
        // with weekday evenings on, the leave/back times replace plain dates
        node.classList.toggle('hidden', m !== mode || (wk && m !== 'one'));
      }
      timesRow.classList.toggle('hidden', !wk);
      backLabel.classList.toggle('hidden', mode === 'open');
      xEnd.classList.toggle('hidden', mode === 'open');
      const p = plan();
      if (typeof p === 'string') { summary.textContent = p; return; }
      if (pause) {
        summary.textContent = mode === 'one'
          ? `${p.label}: SmartOneg does nothing, erev and Motzei included. Away mode turns itself off after havdalah.`
          : p.to
            ? `Every Shabbos and Yom Tov from ${short(p.from)} to ${short(p.to)}: SmartOneg does nothing, erev and Motzei included. Away mode turns itself off after the last one.`
            : `Every Shabbos and Yom Tov from ${short(p.from)} on: SmartOneg does nothing, erev and Motzei included, until you turn it off.`;
        return;
      }
      summary.textContent = p.start
        ? `From ${fmtLocalDT(p.start)}${p.end ? ` to ${fmtLocalDT(p.end)}` : ' on, until you turn it off'}. Shabbos and Yom Tov run your schedule, randomized. On the evenings in between, rooms around the house turn on, dimmed, as it gets dark, and go off by bedtime.${p.end ? ' When you get back, the lights away mode turned on go off and it turns itself off. Anything you switch on or change yourself is left alone.' : ' Turning it off turns off the lights it turned on, except ones you changed yourself.'}`
        : mode === 'one'
          ? `${p.label}, from candle lighting to havdalah. Lights go off after havdalah, and away mode turns itself off.`
          : p.to
            ? `Every Shabbos and Yom Tov from ${short(p.from)} to ${short(p.to)}. Weekdays are left alone. Away mode turns itself off after the last one.`
            : `Every Shabbos and Yom Tov from ${short(p.from)} on. Weekdays are left alone. It keeps running until you turn it off.`;
    };

    const enable = () => {
      const p = plan();
      if (typeof p === 'string') { toast(p, 'warn'); return false; }
      const { from, to, label, start, end } = p;
      const f = start ? start.slice(0, 10) : from;
      const t = start ? (end ? end.slice(0, 10) : null) : to;
      const in7 = localISO(new Date(Date.now() + 7 * 86400_000));
      const away = { active: f <= in7, scheduled: f > in7, pause, label: label ?? null, from: f, to: t, start: start ?? null, end: end ?? null };
      // the popup closes and the dashboard flips on the click; saving runs behind
      awayNow({ enabled: true, pause, from: f, to: t, start: start ?? null, end: end ?? null, label: label ?? null }, away, async () => {
        const res = await postMode('/api/away-mode', start ? { enabled: true, pause, start, end, label } : { enabled: true, pause, from, to, label }, (l) => ({
          title: 'Turn off guest mode?',
          body: el('p', { class: 'text-[15px]' }, pause
            ? `Guest mode is on for ${l}, and you're asking SmartOneg to do nothing then, so turning away mode on turns guest mode off.`
            : `Guest mode is on for ${l}, and this away window covers it too. Away mode makes the house look lived-in while it's empty, so turning it on turns guest mode off.`),
          confirmText: 'Turn on away mode',
        }));
        if (!res) return false; // kept guest mode
        // short and to the point: the summary already said what will happen
        const when = awayTag({ label: label ?? null, from: f, to: t, start: start ?? null, end: end ?? null });
        toast(`Away mode is set${when ? `: ${when}` : ''}.${res.guestOff ? ' Guest mode is now off.' : ''}`, 'success', { ms: 5000 });
        return true;
      });
      return true;
    };

    prefillTimes();
    sync();
    modal({
      title: 'Away for Shabbos / Yom Tov?',
      body: el('div', { class: 'space-y-4 text-[15px] -mt-2' },
        el('div', { class: 'space-y-2.5' }, el('div', { class: 'label' }, 'While you\'re away'), kindSeg, kindHint),
        el('div', { class: 'space-y-2.5' }, el('div', { class: 'label' }, 'How long are you away?'), seg, ...Object.values(panels)),
        weekdaysBox,
        summary),
      confirmText: 'Turn on away mode',
      onConfirm: enable,
      stickyFooter: true,
      dismissable: true,
    });
  };
  const toggleAway = async () => {
    if (awayEnabled) {
      awayNow({ enabled: false }, { active: false, scheduled: false }, async () => {
        await api.post('/api/away-mode', { enabled: false });
        toast('Away mode off, back to your regular schedule.', 'info');
        return true;
      });
    } else { openAwayModal(); }
  };

  // upcoming planned actions for the featured cluster
  if (!optimistic) {
    upcomingTimeline = featured
      ? await api.get(`/api/timeline?date=${featured.days[0].date}`).catch(() => null) : null;
    if (gen !== draw.gen) return;
    draw.last = { health, clusters, zones, settings, compileRes, scenes, upcomingTimeline };
    // the away popup's Shabbos list, fetched ahead so "Set up" opens at once
    if (!draw.presets || Date.now() - draw.presets.at > 10 * 60_000) {
      draw.presets = { at: Date.now(), list: api.get('/api/away-presets').catch(() => ({})) };
    }
  }

  mount(clear(container),
    pageHeader('Dashboard'),

    // surface schedule warnings up top with a jump link (they live further down)
    warnings.length > 0 && el('button', {
      class: 'w-full sm:w-auto flex items-center gap-2 rounded-xl px-4 py-2.5 text-[14px] font-medium transition-colors '
        + 'bg-accent-50 dark:bg-accent-500/10 text-accent-800 dark:text-accent-200 ring-1 ring-accent-200 dark:ring-accent-500/30 '
        + 'hover:bg-accent-100 dark:hover:bg-accent-500/15',
      onclick: () => document.getElementById('schedule-warnings')?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
    }, icon('alert', 'w-4 h-4 shrink-0'),
      el('span', {}, `${warnings.length} schedule warning${warnings.length === 1 ? '' : 's'}, click to review`),
      icon('chevronDown', 'w-4 h-4 ml-auto sm:ml-1 shrink-0')),

    // status chips
    // stagger only on the first render, the 5s poll re-renders and would
    // otherwise replay the animation every time
    el('div', { class: `${firstLoad ? 'stagger ' : ''}grid grid-cols-1 min-[400px]:grid-cols-2 lg:grid-cols-4 gap-3` },
      statusCard('bulb', bridgeLabel, bridgeValue, bridgeTone, bridgeTip, openBridges),
      statusCard('server', 'Instance', health.role === 'primary' ? 'Primary' : (health.failoverActive ? 'Standby · ACTIVE' : 'Standby · Inactive'),
        health.role === 'primary' || !health.failoverActive ? 'ok' : 'warn'),
      statusCard('kiddush', 'Shabbos / Yom Tov', active ? 'In progress' : 'Not active', active ? 'warn' : 'ok'),
      statusCard('lock', 'Child Lock', !(settings.enforcement.enabled && zones.some((z) => z.enforce)) ? 'Off'
        : awayActive && awayPaused ? 'Off while away' : 'Watching switches', 'ok', 'Reverses manual switch presses during Shabbos/Yom Tov so children can\u2019t change the lights')),

    // guest + away modes, side by side (2-col desktop, stacked on mobile)
    el('div', { class: 'grid sm:grid-cols-2 gap-3' },
      // ── guest mode ──
      el('div', { class: `card !py-4 flex flex-col gap-2 ${guestOn ? 'ring-2 ring-sky-400' : ''}` },
        el('div', { class: 'flex items-center gap-2.5' },
          el('span', { class: guestOn ? 'text-sky-600' : 'text-stone-400' }, icon('users', 'w-6 h-6')),
          el('div', { class: 'font-semibold text-[16px]' }, `Guest mode ${guestOn ? 'is ON' : 'is off'}`)),
        el('div', { class: 'hint flex-1' }, guestOn
          ? 'Guest rules run this Shabbos/Yom Tov. Turns off after havdalah.'
          : 'Override the schedule for some devices, just for the next Shabbos/Yom Tov.'),
        el('button', {
          class: `${guestOn ? 'btn' : 'btn-secondary'} btn-sm w-full sm:w-auto sm:self-start`,
          onclick: async () => {
            try {
              const res = await postMode('/api/guest-mode', { enabled: !guestOn }, (l) => ({
                title: 'Turn off away mode?',
                body: el('p', { class: 'text-[15px]' }, `Away mode covers ${l}, the Shabbos/Yom Tov guest mode is for. Guest mode means people are home, so turning it on turns away mode off.`),
                confirmText: 'Turn on guest mode',
              }));
              if (!res) return; // kept away mode
              toast(!guestOn
                ? (res.cluster
                  ? `Guest mode ON for ${res.cluster.label}, turns off automatically after havdalah (${fmtDateTime(res.cluster.endsAt)}).`
                  : 'Guest mode ON, guest rules override the regular schedule for the devices they name.')
                  + (res.awayOff ? ' Away mode is now off.' : '')
                : 'Guest mode off, back to the regular schedules for everything.',
              !guestOn ? 'warn' : 'info', { ms: 9000 });
              // the server turned away off too: drop its banner right away
              if (res.awayOff) window.dispatchEvent(new CustomEvent('smartoneg:optimistic-banner', { detail: { away: { active: false, scheduled: false } } }));
              redrawModes();
            } catch (err) { toast(err.message, 'error'); }
          },
        }, guestOn ? 'Turn off' : 'Turn on')),
      // ── away mode (ON when active/ongoing; only "scheduled" when >7 days out) ──
      el('div', { class: `card !py-4 flex flex-col gap-2 ${awayActive ? 'ring-2 ring-indigo-400' : ''}` },
        el('div', { class: 'flex items-center gap-2.5' },
          el('span', { class: awayActive || awayScheduled ? 'text-indigo-500' : 'text-stone-400' }, icon('plane', 'w-6 h-6')),
          el('div', { class: 'font-semibold text-[16px]' }, `Away mode ${awayActive ? 'is ON' : awayScheduled ? 'is scheduled' : 'is off'}`)),
        // when on/scheduled, spell out the exact window so it's never a mystery
        (awayActive || awayScheduled) && settings.awayMode?.from && el('div', {
          class: 'flex items-center gap-1.5 text-[13px] font-semibold text-indigo-600 dark:text-indigo-300',
        }, icon('calendar', 'w-4 h-4 shrink-0'),
          // preset labels already embed the date (e.g. "Shabbos · Oct 10"); only
          // fall back to the raw range for a custom window, so it never doubles up
          awayTag(settings.awayMode)),
        el('div', { class: 'hint flex-1' }, awayActive && settings.awayMode?.pause
          ? 'Paused: SmartOneg does nothing on Shabbos/Yom Tov.'
          : awayActive
          ? `Lights simulate presence on Shabbos/Yom Tov${settings.awayMode?.start ? ' and weekday evenings' : ''}.`
          : awayScheduled
            ? 'Starts on its own. Everything runs as usual until then.'
            : 'Away for Shabbos/Yom Tov? Make the house look lived-in, or pause SmartOneg.'),
        el('button', {
          class: `${awayEnabled ? 'btn' : 'btn-secondary'} btn-sm w-full sm:w-auto sm:self-start`,
          onclick: toggleAway,
        }, awayEnabled ? 'Turn off' : 'Set up')),
    ),

    // featured cluster — its title + a View button open this holiday's schedule
    // overview (the page with its mini calendar)
    featured && (() => {
      const groupKey = featured.days.map((d) => groupKeyForDayType(d.dayType)).find(Boolean);
      const openSchedule = groupKey ? () => { sessionStorage.setItem('schedules-open-group', groupKey); location.hash = '#/schedules'; } : null;
      return el('div', { class: `card ${active ? 'ring-2 ring-accent-400 dark:ring-accent-500' : ''}` },
        el('div', { class: 'flex items-start justify-between gap-3 flex-wrap' },
          el('div', {},
            el('div', { class: 'flex items-center gap-2 text-sm font-medium text-accent-700 dark:text-accent-400 mb-1' },
              icon(active ? 'kiddush' : 'candle', 'w-4 h-4'),
              active ? 'Now observing' : `Next up ${countdown(featured.startsAt)} · ${featured.erevLabel ?? ''}`),
            el('h2', {
              class: `text-xl sm:text-2xl font-semibold tracking-tight ${openSchedule ? 'cursor-pointer hover:text-accent-700 dark:hover:text-accent-400 transition-colors' : ''}`,
              ...(openSchedule ? { onclick: openSchedule, title: `View the ${featured.label} schedule` } : {}),
            }, featured.label, parsha ? el('span', { class: 'font-normal text-stone-500 dark:text-stone-400' }, `, ${parsha}`) : '')),
          openSchedule
            ? el('button', { class: 'btn-secondary btn-sm shrink-0', onclick: openSchedule, title: `View the ${featured.label} schedule` }, icon('eye', 'w-4 h-4'), 'View')
            : el('a', { href: '#/calendar', class: 'btn-secondary btn-sm' }, 'Calendar')),
      el('div', { class: 'mt-4 grid sm:grid-cols-2 xl:grid-cols-3 gap-x-6 gap-y-1.5 text-[15px]' },
        el('div', { class: 'flex items-center gap-2' }, icon('candle', 'w-4 h-4 text-accent-500'),
          el('span', { class: 'text-stone-500 dark:text-stone-400' }, 'Candle Lighting'), el('b', {}, fmtDateTime(featured.startsAt))),
        featured.erevSunset && el('div', { class: 'flex items-center gap-2' }, icon('sunset', 'w-4 h-4 text-accent-500'),
          el('span', { class: 'text-stone-500 dark:text-stone-400' }, 'Shkia (sunset)'), el('b', {}, fmtDateTime(featured.erevSunset))),
        el('div', { class: 'flex items-center gap-2' }, icon('kiddush', 'w-4 h-4 text-accent-500'),
          el('span', { class: 'text-stone-500 dark:text-stone-400' }, 'Havdalah'), el('b', {}, fmtDateTime(featured.endsAt)))),
      el('div', { class: 'mt-3 flex flex-wrap gap-2' },
        featured.days.map((d) => el('span', { class: 'badge-info' },
          `${new Date(`${d.date}T12:00`).toLocaleDateString(undefined, { weekday: 'short' })} · ${d.holidayLabel}${d.variant !== 'default' ? ` (${variantLabel(d.variant)})` : ''}`))));
    })(),

    // planned schedule for the featured cluster
    featured && upcomingTimeline && el('div', { class: 'card' },
      el('div', { class: 'section-title !mb-4' }, icon('clock'), `Planned for ${featured.label}`),
      // (a pause note only when this Shabbos is actually paused, i.e. compiles to nothing)
      awayActive && (!awayPaused || upcomingTimeline.actions.length === 0)
        && awayPreviewNote({ weekdays: Boolean(settings.awayMode?.start), pause: awayPaused }),
      guestOn && upcomingTimeline.actions.some((a) => a.source?.guest) && guestPreviewNote(),
      // a paused Shabbos is empty on purpose: no "build rules" nudge under the note
      !(awayActive && awayPaused && upcomingTimeline.actions.length === 0)
        && timelineView(upcomingTimeline.actions, { zones, scenes, dayLabels: clusterDayLabels(featured), stickyHeaders: 'sticky-below-header z-10' })),

    // warnings — things that are actually wrong and want fixing
    warnings.length > 0 && el('div', { id: 'schedule-warnings', class: 'card border-accent-300 dark:border-accent-600/50 scroll-mt-24' },
      el('div', { class: 'section-title text-accent-700 dark:text-accent-400 !mb-3' }, icon('alert'), 'Schedule warnings'),
      el('ul', { class: 'space-y-2 text-[15px]' },
        warnings.map((w) => el('li', { class: 'flex gap-2' },
          el('span', { class: 'text-accent-500 mt-0.5' }, '•'),
          el('span', {}, w.text, ' ',
            w.extra && el('span', { class: 'text-stone-500' }, w.extra),
            w.link && el('a', { href: w.link, class: 'text-accent-600 dark:text-accent-400 underline ml-1' }, 'Fix')))))),

    // notices — nothing is wrong, the day just falls back to the regular
    // rules. Neutral styling (no alert icon, no accent border) so it reads as
    // information, not a problem to chase.
    notices.length > 0 && el('div', { id: 'schedule-notices', class: 'card scroll-mt-24' },
      el('div', { class: 'section-title text-stone-500 dark:text-stone-400 !mb-3' }, icon('info'), 'Good to know'),
      el('ul', { class: 'space-y-2 text-[15px]' },
        notices.map((n) => el('li', { class: 'flex gap-2' },
          el('span', { class: 'text-stone-400 mt-0.5' }, '•'),
          el('span', {}, n.text, ' ',
            n.extra && el('span', { class: 'text-stone-500 dark:text-stone-400' }, n.extra),
            n.link && el('a', { href: n.link, class: 'text-accent-600 dark:text-accent-400 underline ml-1' }, 'Customize')))))),
  );
}

function statusCard(ic, label, value, tone, title, onClick) {
  const tones = {
    ok: 'text-emerald-600 dark:text-emerald-400',
    warn: 'text-accent-600 dark:text-accent-400',
    bad: 'text-rose-600 dark:text-rose-400',
  };
  // h-full + wrapping value: long values ("Watching switches") wrap instead of
  // truncating on phones, and every card in the row stretches to equal height
  return el('div', {
    class: `card !p-4 h-full flex items-center gap-3${onClick ? ' cursor-pointer transition hover:-translate-y-0.5 hover:shadow-md hover:border-accent-300 dark:hover:border-accent-600/60' : ''}`,
    ...(title ? { title } : {}),
    ...(onClick ? { onclick: onClick, role: 'button', tabindex: '0',
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(); } } } : {}),
  },
    el('span', { class: 'text-stone-400 dark:text-stone-500 shrink-0' }, icon(ic, 'w-6 h-6')),
    el('div', { class: 'min-w-0' },
      el('div', { class: 'text-[13px] text-stone-500 dark:text-stone-400' }, label),
      el('div', { class: `font-semibold text-[15px] break-words ${tones[tone]}` }, value)));
}

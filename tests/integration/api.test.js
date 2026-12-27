import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { DateTime } from 'luxon';
import { MockBridge } from '../../server/lutron/MockBridge.js';
import { LutronClient } from '../../server/lutron/LutronClient.js';
import { ZoneStateTracker } from '../../server/safety/ZoneStateTracker.js';
import { EnforcementEngine } from '../../server/safety/EnforcementEngine.js';
import { Scheduler } from '../../server/engine/Scheduler.js';
import { ConfigStore } from '../../server/config/ConfigStore.js';
import { StateStore } from '../../server/config/StateStore.js';
import { createApp } from '../../server/app.js';
import { LogRing } from '../../server/logging/logger.js';

let dir; let bridge; let client; let scheduler; let app; let configStore; let stateStore;

async function boot() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-'));
  bridge = new MockBridge();
  await bridge.listen();
  configStore = new ConfigStore({ dataDir: dir });
  configStore.load();
  stateStore = new StateStore({ dataDir: dir, debounceMs: 10 });
  stateStore.load();
  client = new LutronClient({ host: '127.0.0.1', port: bridge.port, zoneIds: [3, 9], commandTimeoutMs: 500 });
  const tracker = new ZoneStateTracker({ stateStore });
  client.on('zoneLevel', (e) => tracker.onZoneLevel(e));
  const enforcement = new EnforcementEngine({ configStore, stateStore, tracker, devices: client });
  scheduler = new Scheduler({ configStore, stateStore, tracker, enforcement, devices: client });
  app = createApp({
    configStore, stateStore, scheduler, tracker, enforcement,
    devices: client, failover: null, notifier: { send: async () => ({}) },
    ring: new LogRing(), logDir: null, logger: null,
  });
  await client.connect();
}

afterEach(async () => {
  scheduler?.stop();
  client?.close();
  await bridge?.close();
  fs.rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe('API', () => {
  beforeEach(boot);

  it('health is public but redacted for anonymous callers; full when authed', async () => {
    // anonymous: alive/role/shabbos only — no away dates, name, version,
    // bridges, or internal URLs (with a tunnel this can be internet-facing)
    configStore.update({ awayMode: { enabled: true, from: '2030-01-01', to: '2030-01-05', label: 'Trip' } });
    const anon = await request(app).get('/api/health').expect(200);
    expect(anon.body).toMatchObject({ status: 'ok', role: 'primary' });
    expect(anon.body.away).toBeUndefined();
    expect(anon.body.version).toBeUndefined();
    expect(anon.body.bridges).toBeUndefined();
    expect(anon.body.instanceId).toBeUndefined();
    expect(JSON.stringify(anon.body)).not.toMatch(/token|password|secret|2030-01/i);

    // authed (session): the full payload
    configStore.update({
      auth: { email: 'h@example.com', passwordHash: (await import('../../server/routes/auth.js')).hashPassword('shabbos-lights!') },
      setupComplete: true,
    });
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email: 'h@example.com', password: 'shabbos-lights!' }).expect(200);
    const full = await agent.get('/api/health').expect(200);
    expect(full.body).toMatchObject({ status: 'ok', role: 'primary', devicesConnected: true, lutronConnected: true });
    expect(full.body.away).toMatchObject({ from: '2030-01-01', to: '2030-01-05' });
    expect(JSON.stringify(full.body)).not.toMatch(/password|secret/i);

    // sync token also unlocks the full payload (the standby's poll)
    const tok = configStore.get().failover.syncToken;
    const viaToken = await request(app).get('/api/health').set('Authorization', `Bearer ${tok}`).expect(200);
    expect(viaToken.body.away).toMatchObject({ from: '2030-01-01' });
  });

  it('oneg status endpoint: unauthenticated boolean for guarding automations', async () => {
    // no active cluster right now -> active:false, plenty of nulls, live clock
    const off = await request(app).get('/api/oneg').expect(200);
    expect(off.body.active).toBe(false);
    expect(off.body).toMatchObject({ label: null, startsAt: null, endsAt: null });
    expect(off.body.now).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(off.headers['cache-control']).toBe('no-store');

    // stub an active cluster (as the scheduler would report mid-Shabbos)
    const cluster = { id: 'cluster-x', label: 'Shabbos', startsAt: new Date('2030-01-04T22:00:00Z'), endsAt: new Date('2030-01-05T23:00:00Z') };
    const orig = scheduler.activeCluster;
    scheduler.activeCluster = () => cluster;
    try {
      const on = await request(app).get('/api/oneg').expect(200);
      expect(on.body).toMatchObject({ active: true, label: 'Shabbos' });
      expect(on.body.startsAt).toBe(cluster.startsAt.toISOString());
    } finally {
      scheduler.activeCluster = orig;
    }
  });

  it('wizard flow: open during setup, locked down after password is set', async () => {
    // during setup: settings accessible without auth
    await request(app).get('/api/settings').expect(200);

    await request(app).put('/api/settings').send({
      location: { zip: '10952', lat: 41.1126, lng: -74.0176, city: 'Monsey', state: 'NY', tzid: 'America/New_York' },
      auth: { email: 'me@example.com', password: 'shabbos-lights!' },
      setupComplete: true,
    }).expect(200);

    // gate is now closed
    await request(app).get('/api/settings').expect(401);

    // login works and grants a session
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email: 'wrong@x.com', password: 'nope' }).expect(401);
    await agent.post('/api/auth/login').send({ email: 'me@example.com', password: 'shabbos-lights!' }).expect(200);
    const settings = await agent.get('/api/settings').expect(200);
    // secrets are masked, never round-tripped
    expect(settings.body.auth.passwordHash).toBe('__SET__');
    expect(settings.body.failover.syncToken).toBe('__SET__');

    // PUTting the sanitized object back must not clobber secrets
    await agent.put('/api/settings').send(settings.body).expect(200);
    const auth2 = configStore.get().auth;
    expect(auth2.passwordHash).not.toBe('__SET__');
    await agent.post('/api/auth/logout').expect(200);
    await agent.get('/api/settings').expect(401);
  });

  it('login rate limit holds even when X-Forwarded-For is spoofed per request', async () => {
    await request(app).put('/api/settings').send({
      location: { zip: '10952', lat: 41.1126, lng: -74.0176, city: 'Monsey', state: 'NY', tzid: 'America/New_York' },
      auth: { email: 'me@example.com', password: 'shabbos-lights!' },
      setupComplete: true,
    }).expect(200);

    // 5 failures, each pretending to be a different client via XFF — the
    // limiter must key on the real TCP peer, not the spoofable header
    for (let i = 0; i < 5; i++) {
      await request(app).post('/api/auth/login')
        .set('X-Forwarded-For', `10.0.0.${i + 1}`)
        .send({ email: 'me@example.com', password: 'wrong' }).expect(401);
    }
    await request(app).post('/api/auth/login')
      .set('X-Forwarded-For', '10.0.0.99')
      .send({ email: 'me@example.com', password: 'wrong' }).expect(429);

    // even the RIGHT password is throttled while the window is hot...
    await request(app).post('/api/auth/login')
      .send({ email: 'me@example.com', password: 'shabbos-lights!' }).expect(429);
  });

  it('sync token grants API access for the standby instance', async () => {
    configStore.update({ auth: { passwordHash: 'x' }, setupComplete: true });
    const token = configStore.get().failover.syncToken;
    await request(app).get('/api/sync/export').expect(401);
    const res = await request(app).get('/api/sync/export')
      .set('Authorization', `Bearer ${token}`).expect(200);
    expect(res.body.failover.syncToken).toBe(token); // full config, this IS the mirror
  });

  it('imports the real Lutron integration report and merges user fields', async () => {
    const report = JSON.parse(fs.readFileSync(new URL('../../resources/lutron-integration-report.json', import.meta.url), 'utf8'));
    const res = await request(app).post('/api/zones/import').send(report).expect(200);
    expect(res.body).toHaveLength(9);

    await request(app).patch('/api/zones/3').send({ friendlyName: 'Dining Main', enforce: true, dimmable: false }).expect(200);
    // a non-Lutron device must survive a re-import (it's never in the report)
    await request(app).post('/api/zones/manual')
      .send({ name: 'House alarm', source: 'envisalink', externalId: 'partition:1', kind: 'alarm' }).expect(201);
    // re-import: user fields preserved (dimmable + Child Lock were once clobbered)
    const res2 = await request(app).post('/api/zones/import').send(report).expect(200);
    expect(res2.body.find((z) => z.id === 3)).toMatchObject({ friendlyName: 'Dining Main', enforce: true, dimmable: false });
    expect(res2.body.some((z) => z.source === 'envisalink')).toBe(true);
  });

  it('re-import remaps a renumbered zone and rewrites the rules/scenes that used it', async () => {
    const report = JSON.parse(fs.readFileSync(new URL('../../resources/lutron-integration-report.json', import.meta.url), 'utf8'));
    await request(app).post('/api/zones/import').send(report).expect(200);
    await request(app).patch('/api/zones/3').send({ friendlyName: 'Dining Main', enforce: true, dimmable: false }).expect(200);
    await request(app).post('/api/scenes').send({ id: 'meal', name: 'Meal', actions: [{ zone: 3, level: 100 }] }).expect(201);
    await request(app).put('/api/schedules/shabbos/default').send({
      rules: [{ label: 'on', action: { type: 'setLevel', zone: 3, level: 100 }, trigger: { kind: 'fixed', time: '12:00' } }],
    }).expect(200);

    // the bridge renumbered zone 3 -> 33 (same name + area)
    const renumbered = structuredClone(report);
    renumbered.LIPIdList.Zones.find((z) => z.ID === 3).ID = 33;
    const res = await request(app).post('/api/zones/import').send(renumbered).expect(200);

    expect(res.body.find((z) => z.id === 33)).toMatchObject({ friendlyName: 'Dining Main', enforce: true, dimmable: false });
    expect(res.body.some((z) => z.id === 3)).toBe(false);
    const cfg = configStore.get();
    expect(cfg.schedules.shabbos.default.rules[0].action.zone).toBe(33);
    expect(cfg.scenes.find((s) => s.id === 'meal').actions[0].zone).toBe(33);
  });

  it('validates scenes (rejects broken extends) and schedules (rejects impossible variants)', async () => {
    await request(app).post('/api/scenes').send({ id: 'meal', name: 'Meal', actions: [{ zone: 3, level: 100 }] }).expect(201);
    await request(app).post('/api/scenes').send({ id: 'bad', extends: 'nope', actions: [] }).expect(400);

    await request(app).put('/api/schedules/shabbos/default').send({
      rules: [{ label: 'on', action: { type: 'setLevel', zone: 3, level: 100 }, trigger: { kind: 'fixed', time: '12:00' } }],
    }).expect(200);
    await request(app).put('/api/schedules/yom-kippur/erev-is-shabbos').send({ rules: [] }).expect(400); // impossible per calendar
    await request(app).put('/api/schedules/nonsense/default').send({ rules: [] }).expect(400);

    const meta = await request(app).get('/api/schedules/meta').expect(200);
    expect(meta.body.variants['pesach-1']).toContain('erev-is-shabbos');
  });

  it('timeline dry-run answers "what would happen on Pesach 2025"', async () => {
    await request(app).put('/api/settings').send({
      location: { zip: '10952', lat: 41.1126, lng: -74.0176, city: 'Monsey', state: 'NY', tzid: 'America/New_York' },
    }).expect(200);
    await request(app).put('/api/schedules/shabbos/erev-pesach').send({
      rules: [{ label: 'dining on', action: { type: 'setLevel', zone: 3, level: 100 }, trigger: { kind: 'fixed', time: '12:00' } }],
    }).expect(200);

    const res = await request(app).get('/api/timeline?date=2025-04-12').expect(200);
    expect(res.body.clusters[0].days.map((d) => d.variant)).toEqual(['erev-pesach', 'erev-is-shabbos', 'default']);
    expect(res.body.actions.some((a) => a.zone === 3 && a.level === 100)).toBe(true);
    const cal = await request(app).get('/api/calendar?from=2025-04-01&to=2025-04-30').expect(200);
    expect(cal.body.length).toBeGreaterThanOrEqual(4); // shabbosim + 2 YT clusters
  });

  it('a Shabbos preview leaves out away mode\'s weekday evenings; away=0 leaves away mode out entirely', async () => {
    // Away from Tuesday 3pm to the Monday after Shabbos. The preview compiles a
    // week around the date, which dragged the trip's simulated weekday evenings
    // into Shabbos previews (this week's Shabbos showed next Tue/Wed).
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-26T17:00:00Z'));
    configStore.update({
      location: { zip: '10952', lat: 41.1126, lng: -74.0176, city: 'Monsey', state: 'NY', tzid: 'America/New_York' },
      zones: [3, 4, 5, 6].map((id) => ({ id, name: `L${id}`, area: 'Room', friendlyName: `Light ${id}`, dimmable: true, enforce: false })),
    });
    // lights on Shabbos afternoon and never turned off: away mode closes them after havdalah
    await request(app).put('/api/schedules/shabbos/default').send({
      rules: [3, 4, 5, 6].map((zone) => ({ label: `on ${zone}`, action: { type: 'setLevel', zone, level: 100 }, trigger: { kind: 'fixed', time: '12:00' } })),
    }).expect(200);
    configStore.update({ awayMode: { enabled: true, from: '2026-12-29', to: '2027-01-04', start: '2026-12-29T15:00', end: '2027-01-04T17:00' } });

    const ruleIds = (body) => new Set(body.actions.map((a) => a.source?.ruleId));
    for (const date of ['2026-12-26', '2027-01-02']) {
      const ids = ruleIds((await request(app).get(`/api/timeline?date=${date}`).expect(200)).body);
      expect(ids.has('away-sim')).toBe(false);
      expect(ids.has('away-end-off')).toBe(false);
    }
    // the covered Shabbos itself is still shown as away mode runs it
    const covered = (await request(app).get('/api/timeline?date=2027-01-02').expect(200)).body;
    expect(ruleIds(covered).has('away-motzei-off')).toBe(true);
    // ...and says so, for the calendar modal's away note; this Shabbos is before the trip
    expect(covered.away).toEqual({ pause: false, weekdays: true });
    expect((await request(app).get('/api/timeline?date=2026-12-26').expect(200)).body.away).toBeNull();
    // the schedule editor's view: the rules as written, no away mode at all
    const plain = (await request(app).get('/api/timeline?date=2027-01-02&away=0').expect(200)).body;
    expect([...ruleIds(plain)].some((id) => String(id).startsWith('away-'))).toBe(false);
    expect(plain.actions.filter((a) => a.level === 100)).toHaveLength(4);
    expect(plain.away).toBeNull();
  });

  it('manual command during an active cluster demands explicit confirmation', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2025-04-12T18:00:00Z')); // mid-Shabbos-Erev-Pesach
    configStore.update({
      location: { zip: '10952', lat: 41.1126, lng: -74.0176, city: 'Monsey', state: 'NY', tzid: 'America/New_York' },
      zones: [{ id: 3, name: 'Main', area: 'Dining Room', friendlyName: 'Dining', dimmable: true, enforce: false }],
      schedules: { shabbos: { 'erev-pesach': { rules: [
        { id: 'r1', action: { type: 'setLevel', zone: 3, level: 100 }, trigger: { kind: 'fixed', time: '12:00' } },
      ] } } },
    });
    scheduler.recompile();

    const denied = await request(app).post('/api/zones/3/command').send({ level: 0 }).expect(409);
    expect(denied.body.activeCluster.id).toBe('cluster-2025-04-12');
    await request(app).post('/api/zones/3/command').send({ level: 0, confirm: true }).expect(200);
    expect(bridge.levels.get(3)).toBe(0);
  });

  it('serves logs search endpoint', async () => {
    await request(app).get('/api/logs?q=nothing').expect(200);
  });

  it('detaching a variant from Regular clears inheritsRegular and removedIds (deep-merge regression)', async () => {
    // set up a special variant that starts from Regular and disables one rule
    await request(app).put('/api/schedules/shabbos/chol-hamoed-pesach').send({
      rules: [{ id: 'own1', action: { type: 'setLevel', zone: 3, level: 50 }, trigger: { kind: 'fixed', time: '19:00' } }],
      inheritsRegular: true,
      removedIds: ['reg-a', 'reg-b'],
    }).expect(200);
    let cfg = configStore.get();
    expect(cfg.schedules.shabbos['chol-hamoed-pesach']).toMatchObject({ inheritsRegular: true, removedIds: ['reg-a', 'reg-b'] });

    // "Start empty": no rules, not inheriting, no removedIds. Before the fix the
    // deep-merge kept the old inheritsRegular:true + removedIds, reviving the setup.
    const res = await request(app).put('/api/schedules/shabbos/chol-hamoed-pesach').send({
      rules: [], inheritsRegular: false, removedIds: [],
    }).expect(200);
    expect(res.body).toMatchObject({ rules: [], inheritsRegular: false, removedIds: [] });
    cfg = configStore.get();
    expect(cfg.schedules.shabbos['chol-hamoed-pesach'].inheritsRegular).toBe(false);
    expect(cfg.schedules.shabbos['chol-hamoed-pesach'].removedIds).toEqual([]);
    expect(cfg.schedules.shabbos['chol-hamoed-pesach'].rules).toEqual([]);
  });

  it('draft timeline preview compiles unsaved rules without persisting', async () => {
    await request(app).put('/api/settings').send({
      location: { zip: '10952', lat: 41.1126, lng: -74.0176, city: 'Monsey', state: 'NY', tzid: 'America/New_York' },
      zones: [{ id: 7, name: 'Main', area: 'Dining', friendlyName: 'Dining', dimmable: true, enforce: false }],
    }).expect(200);

    // a draft rule that isn't saved anywhere should still appear in the preview
    const preview = await request(app).post('/api/timeline/preview').send({
      date: '2025-04-12', // Erev Pesach Shabbos cluster
      draft: {
        dayType: 'shabbos', variant: 'erev-pesach',
        rules: [{ id: 'draft1', action: { type: 'setLevel', zone: 7, level: 100 }, trigger: { kind: 'fixed', time: '12:00' } }],
        inheritsRegular: false, removedIds: [],
      },
    }).expect(200);
    expect(preview.body.actions.some((a) => a.zone === 7 && a.level === 100)).toBe(true);

    // the draft was NOT written to config, and the saved-config GET doesn't see it
    expect(configStore.get().schedules.shabbos?.['erev-pesach']?.rules ?? []).toEqual([]);
    const saved = await request(app).get('/api/timeline?date=2025-04-12').expect(200);
    expect(saved.body.actions.some((a) => a.zone === 7 && a.level === 100)).toBe(false);

    // an EMPTY, non-inheriting special variant cascades to Regular: the report
    // flags it (drives the editor's "runs the Regular schedule" note) and the
    // Regular rules show in the compiled actions.
    await request(app).put('/api/schedules/shabbos/default').send({
      rules: [{ id: 'reg1', action: { type: 'setLevel', zone: 7, level: 42 }, trigger: { kind: 'fixed', time: '12:00' } }],
    }).expect(200);
    const cascade = await request(app).post('/api/timeline/preview').send({
      date: '2025-04-12',
      draft: { dayType: 'shabbos', variant: 'erev-pesach', rules: [], inheritsRegular: false, removedIds: [] },
    }).expect(200);
    expect(cascade.body.report.unconfiguredVariants.some((u) => u.dayType === 'shabbos' && u.variant === 'erev-pesach')).toBe(true);
    expect(cascade.body.actions.some((a) => a.zone === 7 && a.level === 42)).toBe(true);
  });

  // Open-ended away mode: a vacation home with no known return date. The
  // route must accept a null `to`, health must report it live, and nothing
  // may auto-expire it.
  describe('away mode with no end date', () => {
    // Bearer sync token instead of a session: requireAuth accepts it, and it
    // sidesteps the login rate limiter's module-level state, which several
    // logins in one file will otherwise trip.
    const login = async () => {
      configStore.update({
        location: { zip: '10952', lat: 41.1126, lng: -74.0736, city: 'Monsey', state: 'NY', tzid: 'America/New_York', il: false, elevation: 0 },
        setupComplete: true,
      });
      const tok = configStore.get().failover.syncToken;
      return {
        post: (url) => request(app).post(url).set('Authorization', `Bearer ${tok}`),
        get: (url) => request(app).get(url).set('Authorization', `Bearer ${tok}`),
      };
    };
    const today = () => new Date().toISOString().slice(0, 10);

    it('accepts a null `to` and stores it open-ended', async () => {
      const agent = await login();
      const res = await agent.post('/api/away-mode').send({ enabled: true, from: today(), to: null }).expect(200);
      expect(res.body).toMatchObject({ enabled: true, from: today(), to: null });
      expect(configStore.get().awayMode).toMatchObject({ enabled: true, from: today(), to: null });
    });

    it('pause ("do nothing while I\'m away"): stored, reported by health, and its Shabbos previews empty', async () => {
      const agent = await login();
      configStore.update({
        zones: [{ id: 3, name: 'Main', area: 'Dining', friendlyName: 'Dining', dimmable: true, enforce: false }],
        schedules: { shabbos: { default: { rules: [{ id: 'on', label: 'on', enabled: true, action: { type: 'setLevel', zone: 3, level: 100 }, trigger: { kind: 'fixed', time: '12:00' } }] } } },
      });
      const shabbos = (await agent.get('/api/away-presets').expect(200)).body.shabbosos[0];
      expect((await agent.get(`/api/timeline?date=${shabbos.from}`).expect(200)).body.actions.length).toBeGreaterThan(0);

      const res = await agent.post('/api/away-mode').send({ enabled: true, pause: true, from: shabbos.from, to: shabbos.to, label: shabbos.label }).expect(200);
      expect(res.body).toMatchObject({ enabled: true, pause: true });
      expect(configStore.get().awayMode).toMatchObject({ enabled: true, pause: true, from: shabbos.from });
      expect((await agent.get('/api/health').expect(200)).body.away).toMatchObject({ active: true, pause: true });
      expect((await agent.get(`/api/timeline?date=${shabbos.from}`).expect(200)).body.actions).toEqual([]);

      // the regular, lived-in away mode is the default
      await agent.post('/api/away-mode').send({ enabled: true, from: shabbos.from, to: shabbos.to }).expect(200);
      expect(configStore.get().awayMode.pause).toBe(false);
    });

    it('treats an omitted `to` the same as null', async () => {
      const agent = await login();
      await agent.post('/api/away-mode').send({ enabled: true, from: today() }).expect(200);
      expect(configStore.get().awayMode.to).toBeNull();
    });

    it('health reports it active, with a null `to`', async () => {
      const agent = await login();
      await agent.post('/api/away-mode').send({ enabled: true, from: today(), to: null }).expect(200);
      const h = await agent.get('/api/health').expect(200);
      expect(h.body.away).toMatchObject({ active: true, scheduled: false, from: today(), to: null });
    });

    it('a recompile never auto-expires it', async () => {
      const agent = await login();
      // a start date far in the PAST — a bounded window like this would be
      // expired on sight; an open-ended one must survive
      await agent.post('/api/away-mode').send({ enabled: true, from: '2020-01-01', to: null }).expect(200);
      scheduler.recompile();
      expect(configStore.get().awayMode.enabled).toBe(true);
      // ...whereas the same window WITH an end date does get turned off
      await agent.post('/api/away-mode').send({ enabled: true, from: '2020-01-01', to: '2020-01-05' }).expect(200);
      scheduler.recompile();
      expect(configStore.get().awayMode.enabled).toBe(false);
    });

    it('still rejects a missing or malformed start date', async () => {
      const agent = await login();
      await agent.post('/api/away-mode').send({ enabled: true, to: null }).expect(400);
      await agent.post('/api/away-mode').send({ enabled: true, from: 'soon', to: null }).expect(400);
    });

    it('still rejects a backwards bounded range', async () => {
      const agent = await login();
      await agent.post('/api/away-mode').send({ enabled: true, from: '2030-01-10', to: '2030-01-01' }).expect(400);
    });

    it('turning it off clears the open-ended window', async () => {
      const agent = await login();
      await agent.post('/api/away-mode').send({ enabled: true, from: today(), to: null }).expect(200);
      await agent.post('/api/away-mode').send({ enabled: false }).expect(200);
      expect(configStore.get().awayMode).toMatchObject({ enabled: false, from: null, to: null });
      const h = await agent.get('/api/health').expect(200);
      expect(h.body.away).toMatchObject({ active: false, scheduled: false });
    });
  });

  // Opt-in explicit times: away mode extended into the days around Shabbos.
  describe('away mode with explicit start/end times', () => {
    const TZ = 'America/New_York';
    const setup = () => {
      configStore.update({
        location: { zip: '10952', lat: 41.1126, lng: -74.0736, city: 'Monsey', state: 'NY', tzid: TZ, il: false, elevation: 0 },
        setupComplete: true,
      });
      const tok = configStore.get().failover.syncToken;
      return {
        post: (url) => request(app).post(url).set('Authorization', `Bearer ${tok}`),
        get: (url) => request(app).get(url).set('Authorization', `Bearer ${tok}`),
      };
    };
    const local = (dt) => dt.setZone(TZ).toFormat("yyyy-MM-dd'T'HH:mm");
    const now = () => DateTime.now().setZone(TZ);

    it('stores the window and derives from/to from it', async () => {
      const agent = setup();
      const start = local(now().plus({ days: 1 })); const end = local(now().plus({ days: 4 }));
      const res = await agent.post('/api/away-mode').send({ enabled: true, start, end, label: 'Trip' }).expect(200);
      expect(res.body).toMatchObject({ enabled: true, start, end, from: start.slice(0, 10), to: end.slice(0, 10) });
      expect(configStore.get().awayMode).toMatchObject({ enabled: true, start, end });
      const h = await agent.get('/api/health').expect(200);
      expect(h.body.away).toMatchObject({ active: true, start, end });
    });

    it('rejects a partial, backwards, malformed or already-ended window', async () => {
      const agent = setup();
      const t = local(now().plus({ days: 1 }));
      await agent.post('/api/away-mode').send({ enabled: true, end: t }).expect(400); // a return time with no leave time
      await agent.post('/api/away-mode').send({ enabled: true, start: t, end: local(now()) }).expect(400);
      await agent.post('/api/away-mode').send({ enabled: true, start: 'friday', end: t }).expect(400);
      await agent.post('/api/away-mode').send({ enabled: true, start: local(now().minus({ days: 3 })), end: local(now().minus({ days: 1 })) }).expect(400);
      expect(configStore.get().awayMode.enabled).toBe(false);
    });

    it('a Shabbos-only window stays the default (no start/end stored)', async () => {
      const agent = setup();
      const d = now().plus({ days: 2 }).toISODate();
      await agent.post('/api/away-mode').send({ enabled: true, from: d, to: d }).expect(200);
      expect(configStore.get().awayMode).toMatchObject({ start: null, end: null });
    });

    it('expires after its end, not before (grace for the closing all-off)', () => {
      setup();
      const set = (endDt) => configStore.update({ awayMode: {
        enabled: true, from: endDt.minus({ days: 2 }).toISODate(), to: endDt.toISODate(),
        start: local(endDt.minus({ days: 2 })), end: local(endDt), label: null,
      } });
      set(now().minus({ minutes: 10 }));
      scheduler.recompile();
      expect(configStore.get().awayMode.enabled).toBe(true); // still inside the grace
      set(now().minus({ minutes: 45 }));
      scheduler.recompile();
      expect(configStore.get().awayMode).toMatchObject({ enabled: false, start: null, end: null });
    });

    it('switches itself off on time, without anyone opening the app', async () => {
      setup();
      const sent = [];
      scheduler.notifier = { send: (k) => { sent.push(k); } };
      const end = now().plus({ minutes: 2 });
      configStore.update({ awayMode: {
        enabled: true, from: end.minus({ days: 1 }).toISODate(), to: end.toISODate(),
        start: local(end.minus({ days: 1 })), end: local(end), label: null,
      } });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      scheduler.recompile(); // arms the expiry timer
      expect(configStore.get().awayMode.enabled).toBe(true);
      await vi.advanceTimersByTimeAsync(40 * 60_000); // no request, no cron: only the timer
      expect(configStore.get().awayMode.enabled).toBe(false);
      expect(sent).toContain('away-mode-off');
    });

    it('guest mode also switches itself off at havdalah, without anyone opening the app', async () => {
      setup();
      const sent = [];
      scheduler.notifier = { send: (k) => { sent.push(k); } };
      configStore.update({ guestMode: { enabled: true, until: now().plus({ minutes: 2 }).toUTC().toISO() } });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      scheduler.recompile(); // arms the expiry timer
      expect(configStore.get().guestMode.enabled).toBe(true);
      await vi.advanceTimersByTimeAsync(5 * 60_000); // no request, no cron: only the timer
      expect(configStore.get().guestMode).toMatchObject({ enabled: false, until: null });
      expect(sent).toContain('guest-mode-off');
    });
  });
  describe('away mode with a leave time and no return', () => {
    it('stores an open-ended window that never expires on its own', async () => {
      configStore.update({
        location: { zip: '10952', lat: 41.1126, lng: -74.0736, city: 'Monsey', state: 'NY', tzid: 'America/New_York', il: false, elevation: 0 },
        setupComplete: true,
      });
      const tok = configStore.get().failover.syncToken;
      const post = (url) => request(app).post(url).set('Authorization', `Bearer ${tok}`);
      await post('/api/guest-mode').send({ enabled: false }).expect(200);
      const start = DateTime.now().setZone('America/New_York').plus({ days: 1 }).toFormat("yyyy-MM-dd'T'HH:mm");
      const res = await post('/api/away-mode').send({ enabled: true, start, end: null }).expect(200);
      expect(res.body).toMatchObject({ enabled: true, start, end: null, to: null, from: start.slice(0, 10) });
      expect(configStore.get().awayMode).toMatchObject({ enabled: true, start, end: null, to: null });
      const h = await request(app).get('/api/health').set('Authorization', `Bearer ${tok}`).expect(200);
      expect(h.body.away).toMatchObject({ active: true, start, end: null, to: null });
      await post('/api/away-mode').send({ enabled: true, start: 'soon', end: null }).expect(400);
      await post('/api/away-mode').send({ enabled: false }).expect(200);
    });
  });

  describe('guest and away mode side by side', () => {
    const setup = async () => {
      configStore.update({
        location: { zip: '10952', lat: 41.1126, lng: -74.0736, city: 'Monsey', state: 'NY', tzid: 'America/New_York', il: false, elevation: 0 },
        setupComplete: true,
      });
      const tok = configStore.get().failover.syncToken;
      const agent = {
        post: (url) => request(app).post(url).set('Authorization', `Bearer ${tok}`),
      };
      await agent.post('/api/guest-mode').send({ enabled: false }).expect(200);
      await agent.post('/api/away-mode').send({ enabled: false }).expect(200);
      return agent;
    };
    const inDays = (n) => DateTime.now().setZone('America/New_York').plus({ days: n }).toISODate();

    it('keeps guest mode on when away mode is for a later week', async () => {
      const agent = await setup();
      await agent.post('/api/guest-mode').send({ enabled: true }).expect(200);
      const res = await agent.post('/api/away-mode').send({ enabled: true, from: inDays(30), to: inDays(33) }).expect(200);
      expect(res.body.guestOff).toBe(false);
      expect(configStore.get().guestMode.enabled).toBe(true);
      expect(configStore.get().awayMode.enabled).toBe(true);
    });

    it('keeps a later away window on when guest mode is turned on', async () => {
      const agent = await setup();
      await agent.post('/api/away-mode').send({ enabled: true, from: inDays(30), to: inDays(33) }).expect(200);
      const res = await agent.post('/api/guest-mode').send({ enabled: true }).expect(200);
      expect(res.body.awayOff).toBe(false);
      expect(configStore.get().awayMode).toMatchObject({ enabled: true, from: inDays(30) });
    });

    it('asks (409) before away mode replaces guest mode on the same Shabbos', async () => {
      const agent = await setup();
      const g = await agent.post('/api/guest-mode').send({ enabled: true }).expect(200);
      const clash = await agent.post('/api/away-mode').send({ enabled: true, from: inDays(0), to: null }).expect(409);
      expect(clash.body).toMatchObject({ conflict: 'guest', label: g.body.cluster.label });
      expect(configStore.get().guestMode.enabled).toBe(true);
      expect(configStore.get().awayMode.enabled).toBe(false);
      const res = await agent.post('/api/away-mode').send({ enabled: true, from: inDays(0), to: null, replace: true }).expect(200);
      expect(res.body.guestOff).toBe(true);
      expect(configStore.get().guestMode.enabled).toBe(false);
      expect(configStore.get().awayMode.enabled).toBe(true);
    });

    it('asks (409) before guest mode replaces away mode on the same Shabbos', async () => {
      const agent = await setup();
      await agent.post('/api/away-mode').send({ enabled: true, from: inDays(0), to: null }).expect(200);
      const clash = await agent.post('/api/guest-mode').send({ enabled: true }).expect(409);
      expect(clash.body.conflict).toBe('away');
      expect(configStore.get().awayMode.enabled).toBe(true);
      expect(configStore.get().guestMode.enabled).toBe(false);
      const res = await agent.post('/api/guest-mode').send({ enabled: true, replace: true }).expect(200);
      expect(res.body.awayOff).toBe(true);
      expect(configStore.get().awayMode.enabled).toBe(false);
      expect(configStore.get().guestMode.enabled).toBe(true);
    });
  });
});

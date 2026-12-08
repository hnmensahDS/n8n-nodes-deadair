// Runs the node through a fake n8n execution context that implements the helpers the node uses.
// The Deadair side is a small in-memory stand-in (test/fake-deadair.mjs). Set DEADAIR_TEST_SERVER
// to a module exporting createTestHandler({ apiKey }) to run against another implementation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { Deadair, RETRY_DELAYS_MS } from '../nodes/Deadair/Deadair.node.ts';
import { DeadairApi } from '../credentials/DeadairApi.credentials.ts';
import { normalizePingUrl, pingUrlFor } from '../nodes/Deadair/heartbeat.ts';
import { createFakeDeadair } from './fake-deadair.mjs';

const API_KEY = 'test-api-key-0123456789';
let server, base;
const requests = [];

async function deadairHandler() {
  const custom = process.env.DEADAIR_TEST_SERVER;
  if (!custom) return createFakeDeadair({ apiKey: API_KEY });
  console.log(`# Deadair side: ${custom}`);
  const { createTestHandler } = await import(pathToFileURL(custom).href);
  return createTestHandler({ apiKey: API_KEY });
}

before(async () => {
  const handler = await deadairHandler();
  server = createServer((req, res) => { requests.push(`${req.method} ${req.url}`); handler(req, res); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  RETRY_DELAYS_MS.fill(0);
});
after(() => server.close());

/** A fake IExecuteFunctions: parameters per item, n8n-like httpRequest helpers, credentials. */
function context({ params, items = [{ json: {} }], continueOnFail = false, httpRequest, typeVersion = 1.1 } = {}) {
  const credentials = { apiKey: API_KEY, baseUrl: `${base}/` };
  const doRequest = async (opts) => {
    const res = await fetch(opts.url, {
      method: opts.method,
      headers: { ...(opts.headers || {}), ...(opts.body ? { 'content-type': 'application/json' } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeout || 10000),
    });
    const text = await res.text();
    // n8n's options: ignoreHttpStatusErrors hands back any status, returnFullResponse wraps the body.
    if (!res.ok && !opts.ignoreHttpStatusErrors) { const e = new Error(`HTTP ${res.status}: ${text}`); e.httpCode = String(res.status); throw e; }
    let body = text;
    if (opts.json) { try { body = JSON.parse(text); } catch { body = text; } }
    return opts.returnFullResponse ? { body, statusCode: res.status, headers: Object.fromEntries(res.headers) } : body;
  };
  return {
    getInputData: () => items,
    getNodeParameter: (name, i, fallback) => {
      const p = typeof params === 'function' ? params(i) : params;
      return name in p ? p[name] : fallback;
    },
    getNode: () => ({ name: 'Deadair', type: 'deadair', typeVersion }),
    getCredentials: async (name) => { assert.equal(name, 'deadairApi'); return credentials; },
    continueOnFail: () => continueOnFail,
    helpers: {
      httpRequest: httpRequest || doRequest,
      async httpRequestWithAuthentication(name, opts) {
        assert.equal(name, 'deadairApi');
        // Apply the credential's own authenticate definition, as n8n does.
        const template = new DeadairApi().authenticate.properties.headers.Authorization;
        const header = template.replace(/^=/, '').replace(/\{\{\s*\$credentials\.(\w+)\s*\}\}/g, (_, k) => credentials[k]);
        return doRequest({ ...opts, headers: { ...(opts.headers || {}), Authorization: header } });
      },
    },
  };
}

const run = (ctx) => new Deadair().execute.call(ctx);

test('ping URL parsing accepts dashboard URLs and rejects others', () => {
  assert.equal(normalizePingUrl('https://x.example/ping/abcdefghij12'), 'https://x.example/ping/abcdefghij12');
  assert.equal(normalizePingUrl(' https://x.example/ping/abcdefghij12/start/ '), 'https://x.example/ping/abcdefghij12');
  assert.equal(normalizePingUrl('https://x.example/ping/abcdefghij12/fail?items=3'), 'https://x.example/ping/abcdefghij12');
  assert.equal(normalizePingUrl('https://x.example/ping/short'), null);
  assert.equal(normalizePingUrl('https://x.example/other/abcdefghij12'), null);
  assert.equal(normalizePingUrl('ftp://x.example/ping/abcdefghij12'), null);
  assert.equal(normalizePingUrl('not a url'), null);
  assert.equal(pingUrlFor('https://x/ping/k', 'success', 4), 'https://x/ping/k?items=4');
  assert.equal(pingUrlFor('https://x/ping/k', 'start', 4), 'https://x/ping/k/start');
  assert.equal(pingUrlFor('https://x/ping/k', 'fail'), 'https://x/ping/k/fail');
});

test('description is well formed: unique values, credential only for monitors, usable as a tool', () => {
  const d = new Deadair().description;
  assert.equal(d.name, 'deadair');
  assert.equal(d.usableAsTool, true);
  assert.deepEqual(d.inputs, ['main']);
  assert.deepEqual(d.credentials, [{ name: 'deadairApi', required: true, displayOptions: { show: { resource: ['monitor'] } } }]);
  assert.equal(new DeadairApi().name, 'deadairApi');
  const names = d.properties.map((p) => `${p.name}|${JSON.stringify(p.displayOptions || {})}`);
  assert.equal(new Set(names).size, names.length);
  for (const p of d.properties.filter((p) => p.type === 'options')) {
    const values = p.options.map((o) => o.value);
    assert.equal(new Set(values).size, values.length, p.name);
    assert.ok(values.includes(p.default), `${p.name} default is an option`);
  }
});

test('monitor create, get many and delete work against Deadair, and heartbeats update the monitor', async () => {
  const created = await run(context({ params: { resource: 'monitor', operation: 'create', name: 'Nightly sync', period: '1d', additionalFields: { grace: '30m', maxDuration: '1h', minItems: 2 } } }));
  const check = created[0][0].json;
  assert.equal(check.name, 'Nightly sync');
  assert.equal(check.period_s, 86400);
  assert.equal(check.grace_s, 1800);
  assert.equal(check.max_duration_s, 3600);
  assert.equal(check.min_items, 2);
  assert.deepEqual(created[0][0].pairedItem, { item: 0 });

  // The API returns ping URLs built from the server's configured base URL; point at the test server.
  const pingUrl = check.ping_url.replace('http://placeholder', base);

  // Start, then success with 3 input items: one request each, items pass through unchanged.
  const input = [{ json: { a: 1 } }, { json: { a: 2 } }, { json: { a: 3 } }];
  requests.length = 0;
  await run(context({ params: { resource: 'heartbeat', signal: 'start', pingUrl }, items: input }));
  const out = await run(context({ params: { resource: 'heartbeat', signal: 'success', pingUrl }, items: input }));
  const pings = requests.filter((r) => r.includes('/ping/'));
  assert.equal(pings.length, 2, 'one ping per run, not per item');
  assert.match(pings[0], /\/start$/);
  assert.match(pings[1], /\?items=3$/);
  assert.deepEqual(out[0].map((x) => x.json), input.map((x) => x.json));
  assert.deepEqual(out[0].map((x) => x.pairedItem), [{ item: 0 }, { item: 1 }, { item: 2 }]);

  const list = await run(context({ params: { resource: 'monitor', operation: 'getAll', returnAll: true } }));
  const listed = list[0].find((x) => x.json.id === check.id).json;
  assert.equal(listed.status, 'up');

  // Fewer items than the minimum takes the monitor down.
  await run(context({ params: { resource: 'heartbeat', signal: 'success', pingUrl }, items: [{ json: {} }] }));
  const after = (await run(context({ params: { resource: 'monitor', operation: 'getAll', returnAll: true } })))[0].find((x) => x.json.id === check.id).json;
  assert.equal(after.status, 'down');
  assert.equal(after.reason, 'low_items');

  const limited = await run(context({ params: { resource: 'monitor', operation: 'getAll', returnAll: false, limit: 1 } }));
  assert.equal(limited[0].length, 1);

  const del = await run(context({ params: { resource: 'monitor', operation: 'delete', monitorId: check.id } }));
  assert.deepEqual(del[0][0].json, { id: check.id, deleted: true });
});

test('version 1.1 keeps Grace Time and Report Item Count in collections, not at the top of the form', () => {
  const d = new Deadair().description;
  assert.deepEqual(d.version, [1, 1.1]);
  assert.equal(d.defaultVersion, 1.1);
  const shownIn = (name, version) =>
    d.properties.filter((p) => p.name === name && JSON.stringify(p.displayOptions?.show?.['@version']) === JSON.stringify(version));
  const v1 = [1];
  const latest = [{ _cnd: { gte: 1.1 } }];
  // Top-level fields exist only for version 1.
  for (const name of ['grace', 'reportItems']) {
    assert.equal(d.properties.filter((p) => p.name === name).length, 1, name);
    assert.equal(shownIn(name, v1).length, 1, name);
  }
  const optionNames = (name, version) => shownIn(name, version)[0].options.map((o) => o.name);
  assert.ok(optionNames('additionalFields', latest).includes('grace'));
  assert.ok(!optionNames('additionalFields', v1).includes('grace'));
  assert.deepEqual(optionNames('heartbeatOptions', latest), ['failOnError', 'reportItems']);
  assert.deepEqual(optionNames('heartbeatOptions', v1), ['failOnError']);
  const report = shownIn('heartbeatOptions', latest)[0].options.find((o) => o.name === 'reportItems');
  assert.deepEqual(report.displayOptions, { show: { '/signal': ['success'] } });
});

test('Grace Time and Report Item Count work in both versions', async () => {
  const pingKey = (c) => c.ping_url.replace('http://placeholder', base);
  // Version 1 workflows: settings at the top level, as saved by 0.2.0 and earlier.
  const old = (await run(context({ typeVersion: 1, params: { resource: 'monitor', operation: 'create', name: 'Old', period: '1h', grace: '20m' } })))[0][0].json;
  assert.equal(old.grace_s, 1200);
  // Version 1.1 without Grace Time added: Deadair's default.
  const fresh = (await run(context({ params: { resource: 'monitor', operation: 'create', name: 'New', period: '1h' } })))[0][0].json;
  assert.equal(fresh.grace_s, 300);

  const pingsFor = async (typeVersion, params) => {
    requests.length = 0;
    await run(context({ typeVersion, params: { resource: 'heartbeat', signal: 'success', pingUrl: pingKey(fresh), ...params }, items: [{ json: {} }, { json: {} }] }));
    return requests.filter((r) => r.includes('/ping/'));
  };
  assert.match((await pingsFor(1, {}))[0], /\?items=2$/);
  assert.doesNotMatch((await pingsFor(1, { reportItems: false }))[0], /items=/);
  assert.match((await pingsFor(1.1, {}))[0], /\?items=2$/);
  assert.doesNotMatch((await pingsFor(1.1, { heartbeatOptions: { reportItems: false } }))[0], /items=/);
  // A leftover top-level value is ignored in 1.1; only the option counts.
  assert.match((await pingsFor(1.1, { reportItems: false }))[0], /\?items=2$/);

  for (const c of [old, fresh]) await run(context({ params: { resource: 'monitor', operation: 'delete', monitorId: c.id } }));
});

test('report failure marks the monitor down', async () => {
  const check = (await run(context({ params: { resource: 'monitor', operation: 'create', name: 'Fails', period: '1h' } })))[0][0].json;
  await run(context({ params: { resource: 'heartbeat', signal: 'fail', pingUrl: check.ping_url.replace('http://placeholder', base) } }));
  const now = (await run(context({ params: { resource: 'monitor', operation: 'getAll', returnAll: true } })))[0].find((x) => x.json.id === check.id).json;
  assert.equal(now.status, 'down');
  assert.equal(now.reason, 'failed');
});

test('an unreachable Deadair never breaks the workflow unless asked to', async () => {
  let calls = 0;
  const failing = async () => { calls++; throw new Error('ECONNREFUSED'); };
  const items = [{ json: { keep: true } }];
  const out = await run(context({ params: { resource: 'heartbeat', signal: 'success', pingUrl: 'https://x.example/ping/abcdefghij12' }, items, httpRequest: failing }));
  assert.equal(calls, 1 + RETRY_DELAYS_MS.length, 'retried');
  assert.deepEqual(out[0][0].json, { keep: true });
  await assert.rejects(
    run(context({ params: { resource: 'heartbeat', signal: 'success', pingUrl: 'https://x.example/ping/abcdefghij12', heartbeatOptions: { failOnError: true } }, httpRequest: failing })),
    /Could not reach Deadair/,
  );
});

test('a ping that gets a 404 is not retried, a 503 is', async () => {
  for (const [code, expected] of [['404', 1], ['503', 1 + RETRY_DELAYS_MS.length]]) {
    let calls = 0;
    const failing = async () => { calls++; const e = new Error(`HTTP ${code}`); e.httpCode = code; throw e; };
    await run(context({ params: { resource: 'heartbeat', signal: 'success', pingUrl: 'https://x.example/ping/abcdefghij12' }, httpRequest: failing }));
    assert.equal(calls, expected, `HTTP ${code}`);
  }
  let calls = 0;
  const axiosShape = async () => { calls++; const e = new Error('Request failed'); e.response = { status: 410 }; throw e; };
  await run(context({ params: { resource: 'heartbeat', signal: 'success', pingUrl: 'https://x.example/ping/abcdefghij12' }, httpRequest: axiosShape }));
  assert.equal(calls, 1, 'axios-style 410 is final too');
});

test('a bad ping URL is a clear error', async () => {
  await assert.rejects(run(context({ params: { resource: 'heartbeat', signal: 'success', pingUrl: 'https://example.com/hello' } })), /doesn't look like a Deadair ping URL/);
});

test('API errors respect Continue On Fail and keep item pairing', async () => {
  const params = (i) => ({ resource: 'monitor', operation: 'create', name: i === 0 ? '' : 'Ok', period: '1h' });
  const items = [{ json: {} }, { json: {} }];
  const out = await run(context({ params, items, continueOnFail: true }));
  // Deadair's own words reach the user, not a bare status code.
  assert.match(out[0][0].json.error, /name/i);
  assert.doesNotMatch(out[0][0].json.error, /HTTP 400/);
  assert.deepEqual(out[0][0].pairedItem, { item: 0 });
  assert.equal(out[0][1].json.name, 'Ok');
  await assert.rejects(run(context({ params, items })), (e) => /name/i.test(e.message) && e.options?.itemIndex === 0);
  await assert.rejects(run(context({ params: { resource: 'monitor', operation: 'delete', monitorId: 'nope' } })), /doesn't look like a Deadair monitor ID/);
  await assert.rejects(
    run(context({ params: { resource: 'monitor', operation: 'get', monitorId: { __rl: true, mode: 'id', value: '00000000-0000-4000-8000-000000000000' } } })),
    (e) => /wasn't found/.test(e.message) && /deleted/.test(e.options?.description),
  );
});

test('a wrong API key is rejected', async () => {
  const ctx = context({ params: { resource: 'monitor', operation: 'getAll', returnAll: true } });
  ctx.helpers.httpRequestWithAuthentication = async (name, opts) => ctx.helpers.httpRequest({ ...opts, headers: { Authorization: 'Bearer wrong' } });
  await assert.rejects(run(ctx), (e) => /didn't accept the API key/.test(e.message) && /'Deadair API' credential/.test(e.options?.description));
});

test('monitor get, update, pause, resume and tag filter; Simplify keeps at most 10 fields', async () => {
  const created = (await run(context({ params: { resource: 'monitor', operation: 'create', name: 'Client A sync', period: '1h', additionalFields: { tags: 'client-a, nightly', minItems: 5, maxDuration: '20m' } } })))[0][0].json;
  assert.deepEqual(created.tags, ['client-a', 'nightly']);
  // The resource locator value, a plain ID from 0.1.x workflows, and a pasted monitor page URL all work.
  const rl = { __rl: true, mode: 'list', value: created.id };
  for (const monitorId of [rl, created.id, `https://deadair.dev/checks/${created.id}`]) {
    const got = (await run(context({ params: { resource: 'monitor', operation: 'get', monitorId, simplify: false } })))[0][0].json;
    assert.equal(got.id, created.id);
    assert.equal(got.min_items, 5);
  }
  const simple = (await run(context({ params: { resource: 'monitor', operation: 'get', monitorId: rl } })))[0][0].json;
  assert.ok(Object.keys(simple).length <= 10);
  assert.deepEqual(Object.keys(simple), ['id', 'name', 'status', 'reason', 'period_s', 'schedule', 'tags', 'last_ping_at', 'ping_url']);

  // Update sends only the fields that were added; 0 and an empty string remove a minimum and a max run time.
  requests.length = 0;
  const updated = (await run(context({ params: { resource: 'monitor', operation: 'update', monitorId: rl, updateFields: { name: 'Client A nightly', minItems: 0, maxDuration: '' } } })))[0][0].json;
  assert.equal(updated.name, 'Client A nightly');
  assert.equal(updated.min_items, null);
  assert.equal(updated.max_duration_s, null);
  assert.equal(updated.period_s, 3600, 'untouched fields keep their values');
  assert.deepEqual(updated.tags, ['client-a', 'nightly']);
  assert.ok(requests.some((r) => r.startsWith(`PATCH /api/v1/checks/${created.id}`)));
  await assert.rejects(run(context({ params: { resource: 'monitor', operation: 'update', monitorId: rl, updateFields: {} } })), /Nothing to update/);
  const cron = (await run(context({ params: { resource: 'monitor', operation: 'update', monitorId: rl, updateFields: { period: '0 2 * * *', tz: 'Europe/London' } } })))[0][0].json;
  assert.equal(cron.schedule, '0 2 * * *');
  assert.equal(cron.tz, 'Europe/London');

  const paused = (await run(context({ params: { resource: 'monitor', operation: 'pause', monitorId: rl } })))[0][0].json;
  assert.equal(paused.status, 'paused');
  const resumed = (await run(context({ params: { resource: 'monitor', operation: 'resume', monitorId: rl } })))[0][0].json;
  assert.notEqual(resumed.status, 'paused');

  await run(context({ params: { resource: 'monitor', operation: 'create', name: 'Other client', period: '1h', additionalFields: { tags: 'client-b' } } }));
  const tagged = (await run(context({ params: { resource: 'monitor', operation: 'getAll', returnAll: true, filters: { tag: 'client-a' } } })))[0];
  assert.deepEqual(tagged.map((x) => x.json.id), [created.id]);
});

test('the monitor list searches by name and links each monitor page; time zones load', async () => {
  const node = new Deadair();
  await run(context({ params: { resource: 'monitor', operation: 'create', name: 'Zebra backup', period: '1d' } }));
  const lctx = context({ params: {} });
  const all = await node.methods.listSearch.searchMonitors.call(lctx);
  assert.ok(all.results.length >= 1);
  const names = all.results.map((r) => r.name);
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
  const found = await node.methods.listSearch.searchMonitors.call(lctx, 'zebra');
  assert.equal(found.results.length, 1);
  assert.match(found.results[0].value, /^[0-9a-f-]{36}$/);
  assert.equal(found.results[0].url, `${base}/checks/${found.results[0].value}`);
  const zones = await node.methods.loadOptions.getTimeZones.call(lctx);
  assert.equal(zones[0].value, 'UTC');
  assert.ok(zones.some((z) => z.value === 'America/New_York'));
});

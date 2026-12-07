// A small in-memory stand-in for the Deadair API, used by the tests. It mirrors only the requests
// this node makes: the checks API (Bearer auth) and the ping endpoints.
import { randomUUID, randomBytes } from 'node:crypto';

const UNITS = { s: 1, m: 60, h: 3600, d: 86400 };

function seconds(value) {
	const m = /^(\d+)\s*([smhd])$/.exec(String(value ?? '').trim().toLowerCase());
	return m ? Number(m[1]) * UNITS[m[2]] : NaN;
}

export function createFakeDeadair({ apiKey, baseUrl = 'http://placeholder' }) {
	const checks = new Map();

	const view = (c) => ({
		id: c.id, name: c.name, status: c.status, reason: c.reason, period_s: c.period_s, grace_s: c.grace_s,
		max_duration_s: c.max_duration_s, min_items: c.min_items, schedule: c.schedule, tz: c.schedule ? c.tz : null, tags: c.tags,
		last_ping_at: c.last_ping_at ? new Date(c.last_ping_at).toISOString() : null,
		ping_url: `${baseUrl}/ping/${c.key}`,
	});

	const send = (res, code, body) => {
		res.writeHead(code, { 'content-type': 'application/json' });
		res.end(JSON.stringify(body));
	};

	const readBody = (req) => new Promise((resolve, reject) => {
		let data = '';
		req.on('data', (chunk) => { data += chunk; });
		req.on('end', () => resolve(data));
		req.on('error', reject);
	});

	// Validates create input, or a partial update merged over an existing monitor. Cron schedules are taken as
	// given (five fields); the real server parses them.
	function settings(input, base = {}) {
		const has = (k) => Object.hasOwn(input, k);
		const name = String(has('name') ? input.name ?? '' : base.name ?? '').trim();
		if (!name) return { error: 'Give the monitor a name.' };
		const rawPeriod = String(has('period') ? input.period ?? '' : base.schedule ?? `${base.period_s}s`).trim();
		const schedule = rawPeriod.split(/\s+/).length === 5 ? rawPeriod : null;
		const period = schedule ? 86400 : seconds(rawPeriod);
		const grace = has('grace') ? seconds(input.grace ?? '') : base.grace_s ?? seconds('5m');
		if (!(period >= 60)) return { error: 'Period must be at least 1 minute.' };
		if (!(grace >= 60)) return { error: 'Grace time must be at least 1 minute.' };
		const maxRaw = has('max_duration') ? input.max_duration : undefined;
		const tags = has('tags') ? (Array.isArray(input.tags) ? input.tags : String(input.tags ?? '').split(',')).map((t) => String(t).trim().toLowerCase()).filter(Boolean) : base.tags ?? [];
		if (tags.length > 10) return { error: 'Use up to 10 tags per monitor.' };
		return {
			name, period_s: period, grace_s: grace, schedule, tz: has('tz') ? input.tz : base.tz ?? 'UTC', tags,
			max_duration_s: maxRaw === undefined ? base.max_duration_s ?? null : maxRaw ? seconds(maxRaw) : null,
			min_items: has('min_items') ? input.min_items ?? null : base.min_items ?? null,
		};
	}

	function create(input) {
		const v = settings(input);
		if (v.error) return v;
		const check = { id: randomUUID(), key: randomBytes(16).toString('base64url'), status: 'new', reason: null, last_ping_at: null, ...v };
		checks.set(check.id, check);
		return { check };
	}

	function ping(check, kind, items) {
		const now = Date.now();
		if (kind === 'start') return;
		check.last_ping_at = now;
		if (kind === 'fail') {
			check.status = 'down';
			check.reason = 'failed';
		} else if (check.min_items != null && items != null && items < check.min_items) {
			check.status = 'down';
			check.reason = 'low_items';
		} else {
			check.status = 'up';
			check.reason = null;
		}
	}

	return async function handler(req, res) {
		const url = new URL(req.url, 'http://localhost');
		const path = url.pathname;

		const p = /^\/ping\/([A-Za-z0-9_-]+)(?:\/(start|fail))?\/?$/.exec(path);
		if (p) {
			const check = [...checks.values()].find((c) => c.key === p[1]);
			if (!check) return send(res, 404, { error: 'not found' });
			const items = url.searchParams.has('items') ? Number(url.searchParams.get('items')) : null;
			ping(check, p[2] || 'success', items);
			res.writeHead(200, { 'content-type': 'text/plain' });
			return res.end('OK');
		}

		if (!path.startsWith('/api/v1/')) return send(res, 404, { error: 'not found' });
		if (req.headers.authorization !== `Bearer ${apiKey}`) return send(res, 401, { error: 'invalid API key' });

		if (path === '/api/v1/checks' && req.method === 'GET') {
			const tag = (url.searchParams.get('tag') || '').trim().toLowerCase();
			return send(res, 200, { checks: [...checks.values()].filter((c) => !tag || c.tags.includes(tag)).map(view) });
		}
		if (path === '/api/v1/checks' && req.method === 'POST') {
			let input;
			try { input = JSON.parse((await readBody(req)) || '{}'); } catch { return send(res, 400, { error: 'invalid JSON' }); }
			const r = create(input);
			return r.error ? send(res, 400, { error: r.error }) : send(res, 201, { check: view(r.check) });
		}
		const d = /^\/api\/v1\/checks\/([0-9a-f-]{36})$/.exec(path);
		const found = d && checks.get(d[1]);
		if (d && req.method === 'GET') return found ? send(res, 200, { check: view(found) }) : send(res, 404, { error: 'not found' });
		if (d && req.method === 'PATCH') {
			if (!found) return send(res, 404, { error: 'not found' });
			let input;
			try { input = JSON.parse((await readBody(req)) || '{}'); } catch { return send(res, 400, { error: 'invalid JSON' }); }
			const v = settings(input, found);
			if (v.error) return send(res, 400, { error: v.error });
			Object.assign(found, v);
			return send(res, 200, { check: view(found) });
		}
		const pr = /^\/api\/v1\/checks\/([0-9a-f-]{36})\/(pause|resume)$/.exec(path);
		if (pr && req.method === 'POST') {
			const c = checks.get(pr[1]);
			if (!c) return send(res, 404, { error: 'not found' });
			c.status = pr[2] === 'pause' ? 'paused' : 'new';
			return send(res, 200, { check: view(c) });
		}
		if (d && req.method === 'DELETE') {
			return checks.delete(d[1]) ? send(res, 200, { deleted: true }) : send(res, 404, { error: 'not found' });
		}
		return send(res, 404, { error: 'not found' });
	};
}

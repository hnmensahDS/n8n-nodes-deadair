// Pure helpers, kept free of n8n imports so they are easy to test.

export type Signal = 'success' | 'start' | 'fail';

const PING_PATH = /^(.*\/ping\/[A-Za-z0-9_-]{10,64})(?:\/(?:start|fail))?\/?$/;

/**
 * Accepts a ping URL as copied from the Deadair dashboard (with or without /start, /fail,
 * a trailing slash or a query string) and returns the base ping URL, or null if it isn't one.
 */
export function normalizePingUrl(input: string): string | null {
	let url: URL;
	try {
		url = new URL(String(input).trim());
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
	const match = (url.origin + url.pathname).match(PING_PATH);
	return match ? match[1] : null;
}

/** The URL to call for a signal. Item counts are only meaningful for success pings. */
export function pingUrlFor(base: string, signal: Signal, items?: number): string {
	const url = signal === 'success' ? base : `${base}/${signal}`;
	if (signal === 'success' && items !== undefined && Number.isInteger(items) && items >= 0) {
		return `${url}?items=${items}`;
	}
	return url;
}

/** Strip trailing slashes so paths can be appended safely. */
export function trimBaseUrl(baseUrl: string): string {
	return String(baseUrl || '').trim().replace(/\/+$/, '');
}

const MONITOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The monitor ID from the 'Monitor' parameter: a resource locator value ({ mode, value }) or, in workflows saved
 * with 0.1.x, a plain string. A pasted monitor page URL (/checks/<id>) works too. Empty if it isn't an ID.
 */
export function monitorIdFrom(raw: unknown): string {
	const value = raw !== null && typeof raw === 'object' && 'value' in raw ? (raw as { value: unknown }).value : raw;
	const text = String(value ?? '').trim().toLowerCase();
	const fromUrl = text.match(/\/checks\/([0-9a-f-]{36})(?:[/?#]|$)/);
	const id = fromUrl ? fromUrl[1] : text;
	return MONITOR_ID.test(id) ? id : '';
}

/** Comma-separated tags as a list, blanks dropped. Deadair lowercases and checks them. */
export function tagList(raw: string): string[] {
	return String(raw ?? '')
		.split(',')
		.map((t) => t.trim())
		.filter(Boolean);
}

/** The fields most workflows use, at most 10, for the Simplify option. */
export function simplifyMonitor(monitor: Record<string, unknown>): Record<string, unknown> {
	const keep = ['id', 'name', 'status', 'reason', 'period_s', 'schedule', 'tags', 'last_ping_at', 'ping_url'];
	return Object.fromEntries(keep.filter((k) => k in monitor).map((k) => [k, monitor[k]]));
}

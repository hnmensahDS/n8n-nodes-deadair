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

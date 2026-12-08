import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	IN8nHttpFullResponse,
	INodeExecutionData,
	INodeListSearchResult,
	INodeProperties,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';

import { monitorIdFrom, normalizePingUrl, pingUrlFor, simplifyMonitor, tagList, trimBaseUrl, type Signal } from './heartbeat';

/** Waits between ping attempts. Exported so tests can shorten them. */
// About 51 seconds in all: long enough to ride out a Deadair restart, short enough not to hold up a workflow.
export const RETRY_DELAYS_MS = [1000, 5000, 15000, 30000];

/** HTTP status of a failed request, from either error shape n8n produces; 0 when there was no response. */
export function statusOf(error: unknown): number {
	const e = error as { httpCode?: unknown; statusCode?: unknown; response?: { status?: unknown }; cause?: { response?: { status?: unknown } } };
	const s = Number(e?.httpCode ?? e?.response?.status ?? e?.cause?.response?.status ?? e?.statusCode ?? 0);
	return Number.isFinite(s) ? s : 0;
}

/** Network errors, timeouts, 429 and 5xx can pass; any other 4xx (for example a deleted monitor) will not. */
const worthRetrying = (error: unknown) => {
	const s = statusOf(error);
	return s === 0 || s === 429 || s >= 500;
};

const ID_OPERATIONS = ['delete', 'get', 'pause', 'resume', 'update'];
const UUID = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

// Version 1.1 moved Grace Time into Additional Fields and Report Item Count into Options.
// Workflows saved with version 1 keep their settings where they were.
const V1 = { '@version': [1] };
const V1_1_UP = { '@version': [{ _cnd: { gte: 1.1 } }] };

const GRACE: INodeProperties = {
	displayName: 'Grace Time',
	name: 'grace',
	type: 'string',
	default: '5m',
	description: 'How late a ping can be before you are alerted, e.g. 5m, 30m',
};

const FAIL_ON_ERROR: INodeProperties = {
	displayName: 'Fail Workflow If Deadair Is Unreachable',
	name: 'failOnError',
	type: 'boolean',
	default: false,
	description: 'Whether to stop the workflow when the ping can\'t be delivered after retries. Off by default, so monitoring never breaks your workflow.',
};

const REPORT_ITEMS: INodeProperties = {
	displayName: 'Report Item Count',
	name: 'reportItems',
	type: 'boolean',
	default: true,
	description: 'Whether to send the number of input items, so Deadair can alert when a run processes fewer items than the monitor\'s minimum',
};

/** Settings shared by Create (as Additional Fields) and Update (as Update Fields). */
const monitorSettings = (forUpdate: boolean, withGrace = forUpdate): INodeProperties[] => [
	...(withGrace ? [GRACE] : []),
	{
		displayName: 'Max Run Time',
		name: 'maxDuration',
		type: 'string',
		default: '',
		placeholder: 'e.g. 30m',
		description: forUpdate
			? 'Alert if a run reports a start but doesn\'t finish within this time. Leave empty to remove the limit.'
			: 'Alert if a run reports a start but doesn\'t finish within this time',
	},
	{
		displayName: 'Minimum Items',
		name: 'minItems',
		type: 'number',
		typeOptions: { minValue: forUpdate ? 0 : 1 },
		default: 1,
		description: forUpdate
			? 'Alert if a successful run reports fewer items than this. Set to 0 to remove the minimum.'
			: 'Alert if a successful run reports fewer items than this',
	},
	...(forUpdate
		? [
				{ displayName: 'Name', name: 'name', type: 'string', default: '', placeholder: 'e.g. Nightly CRM sync' } as INodeProperties,
				{
					displayName: 'Runs Every',
					name: 'period',
					type: 'string',
					default: '1h',
					description: 'How often the job runs: an interval like 15m, 1h or 1d, or a cron schedule like 0 9 * * 1-5',
				} as INodeProperties,
			]
		: []),
	{
		displayName: 'Tags',
		name: 'tags',
		type: 'string',
		default: '',
		placeholder: 'e.g. n8n, client-a',
		description: forUpdate
			? 'Comma-separated, up to 10. Replaces the monitor\'s tags; leave empty to remove them all.'
			: 'Comma-separated, up to 10. Give each client its own tag to send its alerts to its own channel.',
	},
	{
		displayName: 'Time Zone Name or ID',
		name: 'tz',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getTimeZones' },
		default: 'UTC',
		description:
			'The time zone a cron schedule runs in. Not used for an interval. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
	},
];

export class Deadair implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Deadair',
		name: 'deadair',
		icon: { light: 'file:deadair.svg', dark: 'file:deadair.dark.svg' },
		group: ['output'],
		version: [1, 1.1],
		defaultVersion: 1.1,
		subtitle: '={{$parameter["resource"] === "heartbeat" ? "Report " + $parameter["signal"] : $parameter["operation"] + " monitor"}}',
		description: 'Report workflow runs to Deadair and get alerted when a run is late, hangs, fails or processes nothing',
		defaults: { name: 'Deadair' },
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'deadairApi',
				required: true,
				displayOptions: { show: { resource: ['monitor'] } },
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Heartbeat', value: 'heartbeat', description: 'Tell Deadair a run started, finished or failed' },
					{ name: 'Monitor', value: 'monitor', description: 'Create, change, pause or delete monitors' },
				],
				default: 'heartbeat',
			},

			// ----- Heartbeat -----
			{
				displayName: 'Signal',
				name: 'signal',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['heartbeat'] } },
				options: [
					{ name: 'Report Success', value: 'success', action: 'Report successful run', description: 'Put this at the end of your workflow' },
					{ name: 'Report Start', value: 'start', action: 'Report run start', description: 'Put this right after the trigger to catch runs that hang' },
					{ name: 'Report Failure', value: 'fail', action: 'Report failed run', description: 'Use in an error workflow for an immediate alert' },
				],
				default: 'success',
			},
			{
				displayName: 'Ping URL',
				name: 'pingUrl',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'e.g. https://deadair.dev/ping/abc123',
				description: 'Copy it from the monitor on your Deadair dashboard. A URL ending in /start or /fail works too.',
				displayOptions: { show: { resource: ['heartbeat'] } },
			},
			{
				...REPORT_ITEMS,
				displayOptions: { show: { resource: ['heartbeat'], signal: ['success'], ...V1 } },
			},
			{
				displayName: 'Options',
				name: 'heartbeatOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['heartbeat'], ...V1 } },
				options: [FAIL_ON_ERROR],
			},
			{
				displayName: 'Options',
				name: 'heartbeatOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['heartbeat'], ...V1_1_UP } },
				options: [FAIL_ON_ERROR, { ...REPORT_ITEMS, displayOptions: { show: { '/signal': ['success'] } } }],
			},

			// ----- Monitor -----
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['monitor'] } },
				options: [
					{ name: 'Create', value: 'create', action: 'Create monitor', description: 'Create a new monitor' },
					{ name: 'Delete', value: 'delete', action: 'Delete monitor', description: 'Delete a monitor permanently' },
					{ name: 'Get', value: 'get', action: 'Get monitor', description: 'Retrieve a monitor and its status' },
					{ name: 'Get Many', value: 'getAll', action: 'Get many monitors', description: 'Retrieve a list of monitors' },
					{ name: 'Pause', value: 'pause', action: 'Pause monitor', description: 'Stop a monitor from expecting pings or sending alerts' },
					{ name: 'Resume', value: 'resume', action: 'Resume monitor', description: 'Start a paused monitor again' },
					{ name: 'Update', value: 'update', action: 'Update monitor', description: 'Change a monitor\'s name, schedule or rules' },
				],
				default: 'getAll',
			},
			{
				displayName: 'Monitor',
				name: 'monitorId',
				type: 'resourceLocator',
				default: { mode: 'list', value: '' },
				required: true,
				description: 'The monitor to act on',
				displayOptions: { show: { resource: ['monitor'], operation: ID_OPERATIONS } },
				modes: [
					{
						displayName: 'From List',
						name: 'list',
						type: 'list',
						typeOptions: { searchListMethod: 'searchMonitors', searchable: true },
					},
					{
						displayName: 'ID',
						name: 'id',
						type: 'string',
						placeholder: 'e.g. 3f2b8c1e-5d4a-4b6c-9e7f-1a2b3c4d5e6f',
						validation: [{ type: 'regex', properties: { regex: UUID, errorMessage: 'A monitor ID has 36 characters, like 3f2b8c1e-5d4a-4b6c-9e7f-1a2b3c4d5e6f' } }],
					},
				],
			},
			{
				displayName: 'Name',
				name: 'name',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'e.g. Nightly CRM sync',
				displayOptions: { show: { resource: ['monitor'], operation: ['create'] } },
			},
			{
				displayName: 'Runs Every',
				name: 'period',
				type: 'string',
				required: true,
				default: '1h',
				description: 'How often the job runs: an interval like 15m, 1h or 1d, or a cron schedule like 0 9 * * 1-5',
				displayOptions: { show: { resource: ['monitor'], operation: ['create'] } },
			},
			{
				...GRACE,
				displayOptions: { show: { resource: ['monitor'], operation: ['create'], ...V1 } },
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: { show: { resource: ['monitor'], operation: ['create'], ...V1 } },
				options: monitorSettings(false),
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: { show: { resource: ['monitor'], operation: ['create'], ...V1_1_UP } },
				options: monitorSettings(false, true),
			},
			{
				displayName: 'Update Fields',
				name: 'updateFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				description: 'Only the fields you add are changed',
				displayOptions: { show: { resource: ['monitor'], operation: ['update'] } },
				options: monitorSettings(true),
			},
			{
				displayName: 'Return All',
				name: 'returnAll',
				type: 'boolean',
				default: false,
				description: 'Whether to return all results or only up to a given limit',
				displayOptions: { show: { resource: ['monitor'], operation: ['getAll'] } },
			},
			{
				displayName: 'Limit',
				name: 'limit',
				type: 'number',
				typeOptions: { minValue: 1 },
				default: 50,
				description: 'Max number of results to return',
				displayOptions: { show: { resource: ['monitor'], operation: ['getAll'], returnAll: [false] } },
			},
			{
				displayName: 'Filters',
				name: 'filters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { resource: ['monitor'], operation: ['getAll'] } },
				options: [
					{
						displayName: 'Tag',
						name: 'tag',
						type: 'string',
						default: '',
						placeholder: 'e.g. client-a',
						description: 'Only monitors with this tag',
					},
				],
			},
			{
				displayName: 'Simplify',
				name: 'simplify',
				type: 'boolean',
				default: true,
				description: 'Whether to return a simplified version of the response instead of the raw data',
				displayOptions: { show: { resource: ['monitor'], operation: ['get', 'getAll'] } },
			},
		],
	};

	methods = {
		loadOptions: {
			async getTimeZones(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				// Every zone the runtime knows (Node 18+); Deadair accepts the same IANA names.
				const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
				const zones = typeof intl.supportedValuesOf === 'function' ? intl.supportedValuesOf('timeZone') : [];
				return ['UTC', ...zones.filter((z) => z !== 'UTC')].map((z) => ({ name: z, value: z }));
			},
		},
		listSearch: {
			async searchMonitors(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
				const credentials = await this.getCredentials('deadairApi');
				const baseUrl = trimBaseUrl(credentials.baseUrl as string);
				const response = (await this.helpers.httpRequestWithAuthentication.call(this, 'deadairApi', {
					method: 'GET',
					url: `${baseUrl}/api/v1/checks`,
					json: true,
					timeout: 15000,
				})) as IDataObject;
				const needle = String(filter || '').trim().toLowerCase();
				const results = ((response.checks as IDataObject[]) || [])
					.filter((c) => !needle || String(c.name).toLowerCase().includes(needle))
					.sort((a, b) => String(a.name).localeCompare(String(b.name)))
					.map((c) => ({ name: String(c.name), value: String(c.id), url: `${baseUrl}/checks/${String(c.id)}` }));
				return { results };
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const resource = this.getNodeParameter('resource', 0) as string;
		return resource === 'heartbeat' ? sendHeartbeat.call(this, items) : runMonitorOperations.call(this, items);
	}
}

/** Workflows saved before Grace Time and Report Item Count moved into collections. */
const isVersion1 = (ctx: IExecuteFunctions) => ctx.getNode().typeVersion < 1.1;

/** One ping per execution, not per item. Items pass through unchanged so the node can sit anywhere. */
async function sendHeartbeat(this: IExecuteFunctions, items: INodeExecutionData[]): Promise<INodeExecutionData[][]> {
	const signal = this.getNodeParameter('signal', 0) as Signal;
	const rawUrl = this.getNodeParameter('pingUrl', 0) as string;
	const options = this.getNodeParameter('heartbeatOptions', 0, {}) as { failOnError?: boolean; reportItems?: boolean };
	const base = normalizePingUrl(rawUrl);
	if (!base) {
		throw new NodeOperationError(this.getNode(), "The 'Ping URL' doesn't look like a Deadair ping URL", {
			description: "Copy the URL shown on the monitor in your Deadair dashboard. It ends in /ping/ followed by the monitor's key.",
		});
	}
	const reportItems =
		signal === 'success' &&
		(isVersion1(this) ? (this.getNodeParameter('reportItems', 0, true) as boolean) : options.reportItems !== false);
	const url = pingUrlFor(base, signal, reportItems ? items.length : undefined);

	// The ping URL is the credential here (no API key), so a plain request is correct.
	let lastError: unknown;
	for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
		try {
			await this.helpers.httpRequest({ method: 'GET', url, timeout: 10000 });
			lastError = undefined;
			break;
		} catch (error) {
			lastError = error;
			if (!worthRetrying(error)) break;
			if (attempt < RETRY_DELAYS_MS.length) await sleep(RETRY_DELAYS_MS[attempt]);
		}
	}
	if (lastError && options.failOnError) {
		throw new NodeApiError(this.getNode(), lastError as JsonObject, {
			message: 'Could not reach Deadair',
			description: 'The ping was tried 5 times over about a minute. Check that the server running n8n can reach the ping URL.',
		});
	}
	return [
		items.map((item, index) => ({
			json: item.json,
			...(item.binary ? { binary: item.binary } : {}),
			pairedItem: { item: index },
		})),
	];
}

/** The API body for Create's additional fields or Update's fields. Only fields that were added are sent. */
function settingsBody(fields: IDataObject, forUpdate: boolean): IDataObject {
	const body: IDataObject = {};
	if (forUpdate) {
		if (fields.name !== undefined) body.name = fields.name;
		if (fields.period !== undefined) body.period = fields.period;
	}
	// Deadair uses 5m when Create leaves it out.
	if (fields.grace !== undefined) body.grace = fields.grace;
	if (fields.maxDuration !== undefined && (forUpdate || fields.maxDuration !== '')) body.max_duration = fields.maxDuration;
	if (fields.minItems !== undefined) body.min_items = forUpdate && Number(fields.minItems) === 0 ? null : fields.minItems;
	if (fields.tags !== undefined && (forUpdate || fields.tags !== '')) body.tags = tagList(String(fields.tags));
	if (fields.tz !== undefined) body.tz = fields.tz;
	return body;
}

/** Monitor operations: one authenticated API call per input item. */
async function runMonitorOperations(this: IExecuteFunctions, items: INodeExecutionData[]): Promise<INodeExecutionData[][]> {
	const credentials = await this.getCredentials('deadairApi');
	const baseUrl = trimBaseUrl(credentials.baseUrl as string);
	const returnData: INodeExecutionData[] = [];

	// Deadair's API answers in plain words ({ error }), so its own message is shown for anything we can act on.
	const api = async (i: number, method: IHttpRequestMethods, path: string, body?: IDataObject) => {
		const request: IHttpRequestOptions = {
			method,
			url: `${baseUrl}${path}`,
			json: true,
			timeout: 15000,
			ignoreHttpStatusErrors: true,
			returnFullResponse: true,
		};
		if (body) request.body = body;
		const response = (await this.helpers.httpRequestWithAuthentication.call(this, 'deadairApi', request)) as IN8nHttpFullResponse;
		const data = (response.body || {}) as IDataObject;
		const status = response.statusCode;
		if (status >= 200 && status < 300) return data;
		const said = typeof data.error === 'string' ? data.error : '';
		if (status === 401) {
			throw new NodeOperationError(this.getNode(), "Deadair didn't accept the API key", {
				itemIndex: i,
				description: "Check the API key in the 'Deadair API' credential. You can generate a new one on your Deadair dashboard.",
			});
		}
		if (status === 404) {
			throw new NodeOperationError(this.getNode(), "The monitor in 'Monitor' wasn't found", {
				itemIndex: i,
				description: 'It may have been deleted, or belong to another Deadair account. Pick the monitor from the list.',
			});
		}
		if (status === 429) {
			throw new NodeOperationError(this.getNode(), 'Deadair is limiting requests from this API key', {
				itemIndex: i,
				description: 'Wait a minute and run the node again, or spread the requests out.',
			});
		}
		if (status >= 400 && status < 500 && said) {
			throw new NodeOperationError(this.getNode(), said, {
				itemIndex: i,
				description: typeof data.upgrade_url === 'string' ? `You can change your plan at ${data.upgrade_url}` : 'Change the node\'s settings and run it again.',
			});
		}
		throw new NodeApiError(this.getNode(), { statusCode: status, ...data } as JsonObject, {
			itemIndex: i,
			httpCode: String(status),
			message: 'Deadair could not complete the request',
			description: 'Try again in a minute. If it keeps happening, write to hello@deadair.dev.',
		});
	};

	for (let i = 0; i < items.length; i++) {
		try {
			const operation = this.getNodeParameter('operation', i) as string;
			const simplify = ['get', 'getAll'].includes(operation) && (this.getNodeParameter('simplify', i, true) as boolean);
			let id = '';
			if (ID_OPERATIONS.includes(operation)) {
				id = monitorIdFrom(this.getNodeParameter('monitorId', i, '', { extractValue: true }));
				if (!id) {
					throw new NodeOperationError(this.getNode(), "The 'Monitor' doesn't look like a Deadair monitor ID", {
						itemIndex: i,
						description: 'Pick the monitor from the list, or use the 36-character ID returned by Create or Get Many.',
					});
				}
			}
			let results: IDataObject[];
			if (operation === 'getAll') {
				const filters = this.getNodeParameter('filters', i, {}) as { tag?: string };
				const tag = String(filters.tag || '').trim();
				const response = await api(i, 'GET', `/api/v1/checks${tag ? `?tag=${encodeURIComponent(tag)}` : ''}`);
				results = (response.checks as IDataObject[]) || [];
				if (!(this.getNodeParameter('returnAll', i) as boolean)) {
					results = results.slice(0, this.getNodeParameter('limit', i) as number);
				}
			} else if (operation === 'create') {
				const extra = this.getNodeParameter('additionalFields', i, {}) as IDataObject;
				const body: IDataObject = {
					name: this.getNodeParameter('name', i) as string,
					period: this.getNodeParameter('period', i) as string,
					...(isVersion1(this) ? { grace: this.getNodeParameter('grace', i, '5m') as string } : {}),
					...settingsBody(extra, false),
				};
				results = [(await api(i, 'POST', '/api/v1/checks', body)).check as IDataObject];
			} else if (operation === 'get') {
				results = [(await api(i, 'GET', `/api/v1/checks/${id}`)).check as IDataObject];
			} else if (operation === 'update') {
				const body = settingsBody(this.getNodeParameter('updateFields', i, {}) as IDataObject, true);
				if (!Object.keys(body).length) {
					throw new NodeOperationError(this.getNode(), 'Nothing to update', {
						itemIndex: i,
						description: "Add at least one field under 'Update Fields'.",
					});
				}
				results = [(await api(i, 'PATCH', `/api/v1/checks/${id}`, body)).check as IDataObject];
			} else if (operation === 'pause' || operation === 'resume') {
				results = [(await api(i, 'POST', `/api/v1/checks/${id}/${operation}`)).check as IDataObject];
			} else if (operation === 'delete') {
				await api(i, 'DELETE', `/api/v1/checks/${id}`);
				results = [{ id, deleted: true }];
			} else {
				throw new NodeOperationError(this.getNode(), `The operation "${operation}" isn't supported`, { itemIndex: i });
			}
			for (const json of results) returnData.push({ json: simplify ? (simplifyMonitor(json) as IDataObject) : json, pairedItem: { item: i } });
		} catch (error) {
			if (this.continueOnFail()) {
				returnData.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
				continue;
			}
			if (error instanceof NodeOperationError) {
				throw new NodeOperationError(this.getNode(), error, { itemIndex: i }); // n8n hands back the same error, message and description intact
			}
			throw new NodeApiError(this.getNode(), error as JsonObject, { itemIndex: i });
		}
	}
	return [returnData];
}

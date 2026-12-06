import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';

import { normalizePingUrl, pingUrlFor, trimBaseUrl, type Signal } from './heartbeat';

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

export class Deadair implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Deadair',
		name: 'deadair',
		icon: { light: 'file:deadair.svg', dark: 'file:deadair.dark.svg' },
		group: ['output'],
		version: 1,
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
					{ name: 'Monitor', value: 'monitor', description: 'Create, list or delete monitors' },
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
					{ name: 'Report Success', value: 'success', action: 'Report a successful run', description: 'Put this at the end of your workflow' },
					{ name: 'Report Start', value: 'start', action: 'Report that a run started', description: 'Put this right after the trigger to catch runs that hang' },
					{ name: 'Report Failure', value: 'fail', action: 'Report a failed run', description: 'Use in an error workflow for an immediate alert' },
				],
				default: 'success',
			},
			{
				displayName: 'Ping URL',
				name: 'pingUrl',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'https://deadair.dev/ping/abc123…',
				description: 'Copy it from the monitor on your Deadair dashboard. A URL ending in /start or /fail works too.',
				displayOptions: { show: { resource: ['heartbeat'] } },
			},
			{
				displayName: 'Report Item Count',
				name: 'reportItems',
				type: 'boolean',
				default: true,
				description: 'Whether to send the number of input items, so Deadair can alert when a run processes fewer items than the monitor\'s minimum',
				displayOptions: { show: { resource: ['heartbeat'], signal: ['success'] } },
			},
			{
				displayName: 'Options',
				name: 'heartbeatOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { resource: ['heartbeat'] } },
				options: [
					{
						displayName: 'Fail Workflow If Deadair Is Unreachable',
						name: 'failOnError',
						type: 'boolean',
						default: false,
						description: 'Whether to stop the workflow when the ping can\'t be delivered after retries. Off by default, so monitoring never breaks your workflow.',
					},
				],
			},

			// ----- Monitor -----
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['monitor'] } },
				options: [
					{ name: 'Create', value: 'create', action: 'Create a monitor' },
					{ name: 'Delete', value: 'delete', action: 'Delete a monitor' },
					{ name: 'Get Many', value: 'getAll', action: 'Get many monitors' },
				],
				default: 'getAll',
			},
			{
				displayName: 'Name',
				name: 'name',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'Nightly CRM sync',
				displayOptions: { show: { resource: ['monitor'], operation: ['create'] } },
			},
			{
				displayName: 'Period',
				name: 'period',
				type: 'string',
				required: true,
				default: '1h',
				description: 'How often the job runs, e.g. 15m, 1h, 1d',
				displayOptions: { show: { resource: ['monitor'], operation: ['create'] } },
			},
			{
				displayName: 'Grace Time',
				name: 'grace',
				type: 'string',
				default: '5m',
				description: 'How late a ping can be before you are alerted, e.g. 5m, 30m',
				displayOptions: { show: { resource: ['monitor'], operation: ['create'] } },
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: { show: { resource: ['monitor'], operation: ['create'] } },
				options: [
					{
						displayName: 'Max Run Time',
						name: 'maxDuration',
						type: 'string',
						default: '',
						description: 'Alert if a run reports a start but doesn\'t finish within this time, e.g. 30m',
					},
					{
						displayName: 'Minimum Items',
						name: 'minItems',
						type: 'number',
						typeOptions: { minValue: 1 },
						default: 1,
						description: 'Alert if a successful run reports fewer items than this',
					},
				],
			},
			{
				displayName: 'Monitor ID',
				name: 'monitorId',
				type: 'string',
				required: true,
				default: '',
				description: 'The ID returned by Create or Get Many',
				displayOptions: { show: { resource: ['monitor'], operation: ['delete'] } },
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
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const resource = this.getNodeParameter('resource', 0) as string;
		return resource === 'heartbeat' ? sendHeartbeat.call(this, items) : runMonitorOperations.call(this, items);
	}
}

/** One ping per execution, not per item. Items pass through unchanged so the node can sit anywhere. */
async function sendHeartbeat(this: IExecuteFunctions, items: INodeExecutionData[]): Promise<INodeExecutionData[][]> {
	const signal = this.getNodeParameter('signal', 0) as Signal;
	const rawUrl = this.getNodeParameter('pingUrl', 0) as string;
	const options = this.getNodeParameter('heartbeatOptions', 0, {}) as { failOnError?: boolean };
	const base = normalizePingUrl(rawUrl);
	if (!base) {
		throw new NodeOperationError(this.getNode(), "The Ping URL doesn't look like a Deadair ping URL", {
			description: "Copy the URL shown on the monitor in your Deadair dashboard. It ends in /ping/ followed by the monitor's key.",
		});
	}
	const reportItems = signal === 'success' && (this.getNodeParameter('reportItems', 0, true) as boolean);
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
		throw new NodeApiError(this.getNode(), lastError as JsonObject, { message: 'Could not reach Deadair' });
	}
	return [
		items.map((item, index) => ({
			json: item.json,
			...(item.binary ? { binary: item.binary } : {}),
			pairedItem: { item: index },
		})),
	];
}

/** Monitor operations: one authenticated API call per input item. */
async function runMonitorOperations(this: IExecuteFunctions, items: INodeExecutionData[]): Promise<INodeExecutionData[][]> {
	const credentials = await this.getCredentials('deadairApi');
	const baseUrl = trimBaseUrl(credentials.baseUrl as string);
	const returnData: INodeExecutionData[] = [];

	const api = async (method: IHttpRequestMethods, path: string, body?: IDataObject) => {
		const request: IHttpRequestOptions = { method, url: `${baseUrl}${path}`, json: true, timeout: 15000 };
		if (body) request.body = body;
		return (await this.helpers.httpRequestWithAuthentication.call(this, 'deadairApi', request)) as IDataObject;
	};

	for (let i = 0; i < items.length; i++) {
		try {
			const operation = this.getNodeParameter('operation', i) as string;
			let results: IDataObject[];
			if (operation === 'getAll') {
				const response = await api('GET', '/api/v1/checks');
				results = (response.checks as IDataObject[]) || [];
				if (!(this.getNodeParameter('returnAll', i) as boolean)) {
					results = results.slice(0, this.getNodeParameter('limit', i) as number);
				}
			} else if (operation === 'create') {
				const extra = this.getNodeParameter('additionalFields', i, {}) as { maxDuration?: string; minItems?: number };
				const body: IDataObject = {
					name: this.getNodeParameter('name', i) as string,
					period: this.getNodeParameter('period', i) as string,
					grace: this.getNodeParameter('grace', i, '5m') as string,
				};
				if (extra.maxDuration) body.max_duration = extra.maxDuration;
				if (extra.minItems !== undefined) body.min_items = extra.minItems;
				const response = await api('POST', '/api/v1/checks', body);
				results = [response.check as IDataObject];
			} else if (operation === 'delete') {
				const id = String(this.getNodeParameter('monitorId', i)).trim();
				if (!/^[0-9a-f-]{36}$/.test(id)) {
					throw new NodeOperationError(this.getNode(), 'Monitor ID should be the 36-character ID returned by Create or Get Many', { itemIndex: i });
				}
				await api('DELETE', `/api/v1/checks/${id}`);
				results = [{ id, deleted: true }];
			} else {
				throw new NodeOperationError(this.getNode(), `Unknown operation: ${operation}`, { itemIndex: i });
			}
			for (const json of results) returnData.push({ json, pairedItem: { item: i } });
		} catch (error) {
			if (this.continueOnFail()) {
				returnData.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
				continue;
			}
			if (error instanceof NodeOperationError) {
				throw new NodeOperationError(this.getNode(), error, { itemIndex: i });
			}
			throw new NodeApiError(this.getNode(), error as JsonObject, { itemIndex: i });
		}
	}
	return [returnData];
}

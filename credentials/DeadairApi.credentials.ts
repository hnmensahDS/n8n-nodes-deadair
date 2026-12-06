import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class DeadairApi implements ICredentialType {
	name = 'deadairApi';

	displayName = 'Deadair API';

	icon: Icon = { light: 'file:../icons/deadair.svg', dark: 'file:../icons/deadair.dark.svg' };

	documentationUrl = 'https://deadair.dev/docs';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description: 'Shown once when you create your Deadair account. You can generate a new one on your dashboard.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://deadair.dev',
			description: 'Only change this if you run Deadair yourself',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl.replace(/\\/+$/, "")}}',
			url: '/api/v1/checks',
		},
	};
}

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTemporaryFolders } from '../helpers/temporary-folders';

const state = vi.hoisted(() => {
	const clients: FakeHttpClient[] = [];

	class FakeHttpTransport {
		public readonly url: URL;
		public readonly headers: Record<string, string>;

		constructor(url: URL, options: { requestInit?: RequestInit }) {
			this.url = url;
			this.headers = { ...((options.requestInit?.headers as Record<string, string>) ?? {}) };
		}

		async close(): Promise<void> {}
	}

	class FakeHttpClient {
		public readonly id = clients.length + 1;
		public transport: FakeHttpTransport | null = null;
		public closed = false;

		async connect(transport: FakeHttpTransport): Promise<void> {
			this.transport = transport;
			clients.push(this);
		}

		async close(): Promise<void> {
			this.closed = true;
		}

		async listTools() {
			return { tools: [{ name: 'ads_ping', description: 'ping', inputSchema: { type: 'object' } }] };
		}

		async callTool(params: { name: string }) {
			return {
				clientId: this.id,
				tool: params.name,
				url: this.transport?.url.toString(),
				authHeader: this.transport?.headers.Authorization,
			};
		}
	}

	return {
		isCloud: true,
		projectPaths: new Map<string, string>(),
		projectEnvVars: new Map<string, Record<string, string>>(),
		clients,
		FakeHttpTransport,
		FakeHttpClient,
	};
});

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
	Client: state.FakeHttpClient,
}));
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
	StreamableHTTPClientTransport: state.FakeHttpTransport,
}));
vi.mock('@modelcontextprotocol/sdk/client/sse.js', () => ({
	SSEClientTransport: state.FakeHttpTransport,
}));

vi.mock('../../src/db/db', () => ({ db: {} }));
vi.mock('../../src/env', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../src/env')>()),
	get isCloud() {
		return state.isCloud;
	},
}));
vi.mock('../../src/services/warehouse-credentials', () => ({
	getProjectWarehouseEnvVars: async () => ({}),
}));
vi.mock('../../src/queries/project.queries', () => ({
	retrieveProjectById: async (projectId: string) => ({ path: state.projectPaths.get(projectId) ?? '' }),
	getDisabledMcpServers: async () => [],
	getDisabledMcpTools: async () => [],
	getEnvVars: async (projectId: string) => ({ ...(state.projectEnvVars.get(projectId) ?? {}) }),
}));
vi.mock('../../src/queries/mcp-oauth.queries', () => ({
	claimMcpDiscoveryUser: async () => false,
	deleteMcpUserToken: async () => undefined,
	getMcpOAuthClient: async () => null,
	hasMcpUserToken: async () => false,
}));
vi.mock('../../src/services/mcp-oauth', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../src/services/mcp-oauth')>()),
	isOAuthServer: async () => false,
}));

import { getTools } from '../../src/agents/tools';
import { McpService, mcpService } from '../../src/services/mcp';

const createTempFolder = useTemporaryFolders();

async function setupProject(
	projectId: string,
	mcpServers: Record<string, unknown>,
	envVars: Record<string, string>,
): Promise<string> {
	const root = createTempFolder(`nao-mt-${projectId}-`);
	const mcpsDir = join(root, 'agent', 'mcps');
	await mkdir(mcpsDir, { recursive: true });
	await writeFile(join(mcpsDir, 'mcp.json'), JSON.stringify({ mcpServers }, null, 2), 'utf8');
	state.projectPaths.set(projectId, root);
	state.projectEnvVars.set(projectId, envVars);
	return root;
}

describe('McpService multi-tenant isolation & cross-instance refresh', () => {
	beforeEach(() => {
		state.isCloud = true;
		state.projectPaths.clear();
		state.projectEnvVars.clear();
		state.clients.length = 0;
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('isolates HTTP clients, tokens, and server lists across concurrent cloud projects', async () => {
		await setupProject(
			'client-a',
			{
				'meta-ads-write': {
					transport: 'streamable-http',
					url: 'https://mcp.facebook.com/ads',
					headers: { Authorization: 'Bearer ${META_MCP_WRITE_TOKEN}' },
				},
				'only-a': {
					transport: 'streamable-http',
					url: 'https://a.example.com/mcp',
				},
			},
			{ META_MCP_WRITE_TOKEN: 'token-client-A' },
		);

		await setupProject(
			'client-b',
			{
				'meta-ads-write': {
					transport: 'streamable-http',
					url: 'https://mcp.facebook.com/ads',
					headers: { Authorization: 'Bearer ${META_MCP_WRITE_TOKEN}' },
				},
				'only-b': {
					transport: 'streamable-http',
					url: 'https://b.example.com/mcp',
				},
			},
			{ META_MCP_WRITE_TOKEN: 'token-client-B' },
		);

		const service = new McpService();
		await Promise.all([service.initializeMcpState('client-a'), service.initializeMcpState('client-b')]);

		expect(service.getConfiguredServerNames('client-a').sort()).toEqual(['meta-ads-write', 'only-a']);
		expect(service.getConfiguredServerNames('client-b').sort()).toEqual(['meta-ads-write', 'only-b']);
		expect(service.getConfiguredServerNames('unknown-client')).toEqual([]);

		const [resA, resB] = (await Promise.all([
			service.callTool({
				projectId: 'client-a',
				userId: 'user-a',
				server: 'meta-ads-write',
				tool: 'ads_ping',
				args: {},
			}),
			service.callTool({
				projectId: 'client-b',
				userId: 'user-b',
				server: 'meta-ads-write',
				tool: 'ads_ping',
				args: {},
			}),
		])) as { clientId: number; authHeader: string }[];

		expect(resA.authHeader).toBe('Bearer token-client-A');
		expect(resB.authHeader).toBe('Bearer token-client-B');
		expect(resA.clientId).not.toBe(resB.clientId);
	});

	it('refreshes one project without closing or resetting another project HTTP pool', async () => {
		await setupProject(
			'client-a',
			{
				'meta-ads-write': {
					transport: 'streamable-http',
					url: 'https://mcp.facebook.com/ads',
					headers: { Authorization: 'Bearer ${META_MCP_WRITE_TOKEN}' },
				},
			},
			{ META_MCP_WRITE_TOKEN: 'token-A-v1' },
		);
		await setupProject(
			'client-b',
			{
				'meta-ads-write': {
					transport: 'streamable-http',
					url: 'https://mcp.facebook.com/ads',
					headers: { Authorization: 'Bearer ${META_MCP_WRITE_TOKEN}' },
				},
			},
			{ META_MCP_WRITE_TOKEN: 'token-B-v1' },
		);

		const service = new McpService();
		await Promise.all([service.initializeMcpState('client-a'), service.initializeMcpState('client-b')]);

		const beforeA = (await service.callTool({
			projectId: 'client-a',
			userId: 'u-a',
			server: 'meta-ads-write',
			tool: 'ads_ping',
			args: {},
		})) as { clientId: number; authHeader: string };
		const beforeB = (await service.callTool({
			projectId: 'client-b',
			userId: 'u-b',
			server: 'meta-ads-write',
			tool: 'ads_ping',
			args: {},
		})) as { clientId: number; authHeader: string };

		state.projectEnvVars.set('client-a', { META_MCP_WRITE_TOKEN: 'token-A-v2' });
		await service.refreshProjectConfig('client-a');

		const afterA = (await service.callTool({
			projectId: 'client-a',
			userId: 'u-a',
			server: 'meta-ads-write',
			tool: 'ads_ping',
			args: {},
		})) as { clientId: number; authHeader: string };
		const afterB = (await service.callTool({
			projectId: 'client-b',
			userId: 'u-b',
			server: 'meta-ads-write',
			tool: 'ads_ping',
			args: {},
		})) as { clientId: number; authHeader: string };

		expect(afterA.authHeader).toBe('Bearer token-A-v2');
		expect(afterA.clientId).not.toBe(beforeA.clientId);
		expect(afterB.authHeader).toBe('Bearer token-B-v1');
		expect(afterB.clientId).toBe(beforeB.clientId);
	});

	it('auto-reloads stale env vars or mcp.json changes on next call (multi-instance Cloud Run)', async () => {
		const rootA = await setupProject(
			'client-a',
			{
				'meta-ads-write': {
					transport: 'streamable-http',
					url: 'https://mcp.facebook.com/ads',
					headers: { Authorization: 'Bearer ${META_MCP_WRITE_TOKEN}' },
				},
			},
			{ META_MCP_WRITE_TOKEN: 'token-v1' },
		);

		const service = new McpService();
		await service.initializeMcpState('client-a');
		const first = (await service.callTool({
			projectId: 'client-a',
			userId: 'u-a',
			server: 'meta-ads-write',
			tool: 'ads_ping',
			args: {},
		})) as { clientId: number; authHeader: string };
		expect(first.authHeader).toBe('Bearer token-v1');

		// Simulate secret rotation performed on another Cloud Run container (no local refreshProjectConfig call)
		state.projectEnvVars.set('client-a', { META_MCP_WRITE_TOKEN: 'token-v2-rotated' });

		const [second1, second2] = (await Promise.all([
			service.callTool({
				projectId: 'client-a',
				userId: 'u-a',
				server: 'meta-ads-write',
				tool: 'ads_ping',
				args: {},
			}),
			service.callTool({
				projectId: 'client-a',
				userId: 'u-a',
				server: 'meta-ads-write',
				tool: 'ads_ping',
				args: {},
			}),
		])) as { clientId: number; authHeader: string }[];

		expect(second1.authHeader).toBe('Bearer token-v2-rotated');
		expect(second2.authHeader).toBe('Bearer token-v2-rotated');
		expect(second1.clientId).not.toBe(first.clientId);
		expect(second2.clientId).not.toBe(first.clientId);
		// The stale pooled client holding token-v1 must have been closed on reload
		const firstClient = state.clients.find((c) => c.id === first.clientId);
		expect(firstClient?.closed).toBe(true);

		// Simulate mcp.json update adding a second server on shared volume / GCS FUSE
		await writeFile(
			join(rootA, 'agent', 'mcps', 'mcp.json'),
			JSON.stringify(
				{
					mcpServers: {
						'meta-ads-write': {
							transport: 'streamable-http',
							url: 'https://mcp.facebook.com/ads',
							headers: { Authorization: 'Bearer ${META_MCP_WRITE_TOKEN}' },
						},
						'creative-assets': {
							transport: 'streamable-http',
							url: 'https://bridge.example.com/mcp',
						},
					},
				},
				null,
				2,
			),
			'utf8',
		);

		await service.initializeMcpState('client-a');
		expect(service.getConfiguredServerNames('client-a').sort()).toEqual(['creative-assets', 'meta-ads-write']);
	});

	it('scopes getTools MCP registration to the requested projectId', async () => {
		const spy = vi.spyOn(mcpService, 'getConfiguredServerNames').mockImplementation((projectId) => {
			if (projectId === 'client-with-mcp') {
				return ['meta-ads-write'];
			}
			return [];
		});

		const toolsWith = getTools(null, undefined, { projectId: 'client-with-mcp' });
		const toolsWithout = getTools(null, undefined, { projectId: 'client-without-mcp' });

		expect(toolsWith).toHaveProperty('mcp_call');
		expect(toolsWith).toHaveProperty('mcp_connect');
		expect(toolsWithout).not.toHaveProperty('mcp_call');
		expect(toolsWithout).not.toHaveProperty('mcp_connect');
		expect(spy).toHaveBeenCalledWith('client-with-mcp');
		expect(spy).toHaveBeenCalledWith('client-without-mcp');
	});
});

import type { McpServerConfig } from '@nao/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';

const envMocks = vi.hoisted(() => ({ isCloud: false }));

vi.mock('../../src/db/db', () => ({ db: {} }));
vi.mock('../../src/env', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../src/env')>()),
	get isCloud() {
		return envMocks.isCloud;
	},
}));
vi.mock('../../src/services/warehouse-credentials', () => ({
	getProjectWarehouseEnvVars: async () => ({}),
}));

import * as projectQueries from '../../src/queries/project.queries';
import { McpService } from '../../src/services/mcp';
import {
	guardMetaAdsWriteCall,
	isMetaAdsWriteServer,
	isMetaWriteTool,
	MetaAdsWriteGuardError,
	type MetaWriteScope,
	parseMetaDraftsResponse,
	parseMetaLiveEntitiesResponse,
	parseMetaWriteScope,
} from '../../src/services/meta-ads-write-guard';
import { logger } from '../../src/utils/logger';

const EMPTY_SCOPE: MetaWriteScope = {
	allowedAdAccountIds: new Set(),
	allowedCampaignIds: new Set(),
	allowedAdSetIds: new Set(),
	allowedPageIds: new Set(),
};

function makeDraftResponse(drafts: unknown[]) {
	return {
		content: [
			{
				type: 'text',
				text: JSON.stringify({
					ad_drafts: JSON.stringify(drafts),
					client_conversation_id: 'NaoGuardCheck0000001',
				}),
			},
		],
	};
}

function makeLiveResponse(entities: unknown[]) {
	return {
		content: [
			{
				type: 'text',
				text: JSON.stringify({
					ad_entities: JSON.stringify(entities),
					client_conversation_id: 'NaoGuardCheck0000001',
				}),
			},
		],
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('Meta Ads write server & tool classification', () => {
	it('identifies Meta official MCP servers by name or mcp.facebook.com hostname', () => {
		const metaUrlConfig = { transport: 'streamable-http', url: 'https://mcp.facebook.com/ads' } as McpServerConfig;
		const bridgeConfig = { transport: 'sse', url: 'http://127.0.0.1:8080/sse' } as McpServerConfig;

		expect(isMetaAdsWriteServer('meta-ads-write', bridgeConfig)).toBe(true);
		expect(isMetaAdsWriteServer('custom-meta-name', metaUrlConfig)).toBe(true);
		expect(isMetaAdsWriteServer('meta-ads', bridgeConfig)).toBe(false);
		expect(isMetaAdsWriteServer('creative-assets', bridgeConfig)).toBe(false);
	});

	it('treats unknown tools as write (fail-closed) while exempting read-only getters', () => {
		expect(isMetaWriteTool('ads_get_ad_accounts')).toBe(false);
		expect(isMetaWriteTool('ads_get_user_pages')).toBe(false);
		expect(isMetaWriteTool('ads_get_ad_preview')).toBe(false);
		expect(isMetaWriteTool('ads_activate_entity')).toBe(true);
		expect(isMetaWriteTool('ads_create_ad')).toBe(true);
		expect(isMetaWriteTool('ads_update_entity')).toBe(true);
		expect(isMetaWriteTool('ads_some_future_mutation')).toBe(true);
	});
});

describe('Meta Ads write guardrail — ads_activate_entity locks', () => {
	it('blocks direct live activation when object_ids is omitted (reproduces real LLM bypass)', async () => {
		const fetchDrafts = vi.fn();
		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_activate_entity',
				args: {
					ad_account_id: '1435717820988570',
					entity_id: '52649884299182',
					entity_type: 'campaign',
					publish_as_active: false,
				},
				scope: EMPTY_SCOPE,
				fetchDrafts,
			}),
		).rejects.toThrow(MetaAdsWriteGuardError);
		expect(fetchDrafts).not.toHaveBeenCalled();
	});

	it('blocks when object_ids does not contain entity_id', async () => {
		const fetchDrafts = vi.fn();
		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_activate_entity',
				args: {
					ad_account_id: '1435717820988570',
					entity_id: '111',
					entity_type: 'ad',
					object_ids: ['222'],
				},
				scope: EMPTY_SCOPE,
				fetchDrafts,
			}),
		).rejects.toThrow(/must contain/);
		expect(fetchDrafts).not.toHaveBeenCalled();
	});

	it('blocks publishing a brand-new draft whose status is still ACTIVE (default of ads_create_*)', async () => {
		const fetchDrafts = vi.fn().mockResolvedValue(
			makeDraftResponse([
				{
					ad_object_id: '52649881442982',
					ad_object_type: 'campaign',
					action: 'add',
					values: { status: { new: 'ACTIVE' } },
				},
			]),
		);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_activate_entity',
				args: {
					ad_account_id: '1435717820988570',
					entity_id: '52649881442982',
					entity_type: 'campaign',
					object_ids: ['52649881442982'],
					publish_as_active: false,
				},
				scope: EMPTY_SCOPE,
				fetchDrafts,
			}),
		).rejects.toThrow(/has status "ACTIVE"/);
	});

	it('blocks publishing a new draft when status is unset (not explicitly PAUSED)', async () => {
		const fetchDrafts = vi.fn().mockResolvedValue(
			makeDraftResponse([
				{
					ad_object_id: '999',
					ad_object_type: 'ad',
					action: 'add',
					values: { name: { new: 'Test Ad' } },
				},
			]),
		);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_activate_entity',
				args: {
					ad_account_id: '1435717820988570',
					entity_id: '999',
					entity_type: 'ad',
					object_ids: ['999'],
				},
				scope: EMPTY_SCOPE,
				fetchDrafts,
			}),
		).rejects.toThrow(/must have staged status "PAUSED"/);
	});

	it('blocks when a child object in the staged subtree is ACTIVE even if parent is PAUSED', async () => {
		const fetchDrafts = vi.fn().mockResolvedValue(
			makeDraftResponse([
				{
					ad_object_id: 'camp_1',
					ad_object_type: 'campaign',
					action: 'add',
					values: { status: { new: 'PAUSED' } },
				},
				{
					ad_object_id: 'ad_1',
					ad_object_type: 'ad',
					action: 'add',
					values: { status: { new: 'ACTIVE' } },
				},
			]),
		);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_activate_entity',
				args: {
					ad_account_id: '1435717820988570',
					entity_id: 'camp_1',
					entity_type: 'campaign',
					object_ids: ['camp_1'],
				},
				scope: EMPTY_SCOPE,
				fetchDrafts,
			}),
		).rejects.toThrow(/ad ad_1.*ACTIVE/);
	});

	it('blocks (fail-closed) if no staged drafts exist, draft lookup fails, or MCP returns isError', async () => {
		const args = {
			ad_account_id: '1435717820988570',
			entity_id: '52649884299182',
			entity_type: 'campaign',
			object_ids: ['52649884299182'],
		};

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_activate_entity',
				args,
				scope: EMPTY_SCOPE,
				fetchDrafts: vi.fn().mockResolvedValue(makeDraftResponse([])),
			}),
		).rejects.toThrow(/No staged draft found/);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_activate_entity',
				args,
				scope: EMPTY_SCOPE,
				fetchDrafts: vi.fn().mockRejectedValue(new Error('Network timeout')),
			}),
		).rejects.toThrow(/fail-closed/);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_activate_entity',
				args,
				scope: EMPTY_SCOPE,
				fetchDrafts: vi.fn().mockResolvedValue({
					isError: true,
					content: [{ type: 'text', text: '{"ad_drafts":[]}' }],
				}),
			}),
		).rejects.toThrow(/fail-closed/);
	});

	it('allows publishing a PAUSED new draft AND deterministically overrides publish_as_active to false', async () => {
		const fetchDrafts = vi.fn().mockResolvedValue(
			makeDraftResponse([
				{
					ad_object_id: 'ad_777',
					ad_object_type: 'ad',
					parent_id: 'adset_ok',
					action: 'add',
					values: { name: { new: 'Test Table Napoleon' }, status: { new: 'PAUSED' } },
				},
			]),
		);

		const originalArgs = {
			ad_account_id: '1435717820988570',
			entity_id: 'ad_777',
			entity_type: 'ad',
			object_ids: ['ad_777'],
			publish_as_active: true, // LLM tried to activate!
			client_conversation_id: 'AbCdEfGhIj0123456789',
		};

		const safeArgs = await guardMetaAdsWriteCall({
			tool: 'ads_activate_entity',
			args: originalArgs,
			scope: EMPTY_SCOPE,
			fetchDrafts,
		});

		expect(safeArgs.publish_as_active).toBe(false);
		expect(originalArgs.publish_as_active).toBe(true); // input not mutated
		expect(fetchDrafts).toHaveBeenCalledWith('1435717820988570', ['ad_777'], 'AbCdEfGhIj0123456789');
	});

	it('allows publishing a rename edit (action="edit" with no status field) with publish_as_active forced false', async () => {
		const fetchDrafts = vi.fn().mockResolvedValue(
			makeDraftResponse([
				{
					ad_object_id: '52512972197582',
					ad_object_type: 'campaign',
					action: 'edit',
					values: { name: { new: 'Promo printemps 2026 - TEST MCP' } },
				},
			]),
		);

		const safeArgs = await guardMetaAdsWriteCall({
			tool: 'ads_activate_entity',
			args: {
				ad_account_id: '1435717820988570',
				entity_id: '52512972197582',
				entity_type: 'campaign',
				object_ids: ['52512972197582'],
			},
			scope: EMPTY_SCOPE,
			fetchDrafts,
		});

		expect(safeArgs.publish_as_active).toBe(false);
	});
});

describe('Meta Ads write guardrail — optional per-project scope allowlists', () => {
	const strictScope = parseMetaWriteScope(
		{
			META_MCP_ALLOWED_AD_ACCOUNT_IDS: 'act_111111',
			META_MCP_ALLOWED_CAMPAIGN_IDS: 'camp_ok',
			META_MCP_ALLOWED_AD_SET_IDS: 'adset_ok',
			META_MCP_ALLOWED_PAGE_IDS: 'page_ok',
		},
		{ isCloud: true },
	);

	it('never reads process.env fallback in cloud mode, but allows it in self-hosted mode', () => {
		const cloud = parseMetaWriteScope({}, { isCloud: true, processEnv: { META_MCP_ALLOWED_PAGE_IDS: 'p1' } });
		const local = parseMetaWriteScope({}, { isCloud: false, processEnv: { META_MCP_ALLOWED_PAGE_IDS: 'p1' } });

		expect(cloud.allowedPageIds.size).toBe(0);
		expect(local.allowedPageIds.has('p1')).toBe(true);
	});

	it('blocks setting status=ACTIVE via ads_update_entity even without scope allowlists', async () => {
		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_update_entity',
				args: {
					ad_account_id: '111111',
					entity_id: 'ad_1',
					entity_type: 'ad',
					fields: JSON.stringify({ status: 'ACTIVE' }),
				},
				scope: EMPTY_SCOPE,
				fetchDrafts: vi.fn(),
			}),
		).rejects.toThrow(/Setting status to "ACTIVE"/);
	});

	it('blocks writes targeting unauthorized ad_account_id, campaign_id, ad_set_id, inline adset_spec, or page_id', async () => {
		const noopFetch = vi.fn();

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_update_entity',
				args: { ad_account_id: '999999', entity_id: 'x', entity_type: 'ad', fields: '{}' },
				scope: strictScope,
				fetchDrafts: noopFetch,
			}),
		).rejects.toThrow(/ad_account_id "999999"/);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_create_campaign',
				args: { ad_account_id: '111111', campaign_name: 'Forbidden' },
				scope: strictScope,
				fetchDrafts: noopFetch,
			}),
		).rejects.toThrow(/Creating new campaigns is blocked/);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_update_entity',
				args: { ad_account_id: '111111', entity_id: 'camp_other', entity_type: 'campaign', fields: '{}' },
				scope: strictScope,
				fetchDrafts: noopFetch,
			}),
		).rejects.toThrow(/campaign entity_id "camp_other"/);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_create_ad',
				args: { ad_account_id: '111111', ad_set_id: 'adset_other', ad_name: 'Bad' },
				scope: strictScope,
				fetchDrafts: noopFetch,
			}),
		).rejects.toThrow(/ad_set_id "adset_other"/);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_create_ad',
				args: {
					ad_account_id: '111111',
					ad_set_id: 'adset_ok',
					ad_name: 'Sneaky inline adset',
					adset_spec: '{"name":"New Ad Set"}',
				},
				scope: strictScope,
				fetchDrafts: noopFetch,
			}),
		).rejects.toThrow(/Inline `adset_spec` is blocked/);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_create_creative',
				args: { ad_account_id: '111111', page_id: 'page_other', image_hash: 'h' },
				scope: strictScope,
				fetchDrafts: noopFetch,
			}),
		).rejects.toThrow(/page_id "page_other"/);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_create_ad',
				args: {
					ad_account_id: '111111',
					ad_set_id: 'adset_ok',
					ad_name: 'Inline Bad Page',
					creative: JSON.stringify({ object_story_spec: { page_id: 'page_other' } }),
				},
				scope: strictScope,
				fetchDrafts: noopFetch,
			}),
		).rejects.toThrow(/inline creative page_id "page_other"/);
	});

	it('protects live client ads in other ad sets from ads_update_entity while allowing ads inside allowed ad set', async () => {
		const emptyDrafts = vi.fn().mockResolvedValue(makeDraftResponse([]));
		const liveOtherAd = vi
			.fn()
			.mockResolvedValue(
				makeLiveResponse([{ id: 'live_client_ad', adset_id: 'adset_prod', campaign_id: 'camp_prod' }]),
			);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_update_entity',
				args: {
					ad_account_id: '111111',
					entity_id: 'live_client_ad',
					entity_type: 'ad',
					fields: JSON.stringify({ status: 'PAUSED' }),
				},
				scope: strictScope,
				fetchDrafts: emptyDrafts,
				fetchLiveEntities: liveOtherAd,
			}),
		).rejects.toThrow(/belongs to ad_set "adset_prod"/);

		const liveAllowedAd = vi
			.fn()
			.mockResolvedValue(makeLiveResponse([{ id: 'my_test_ad', adset_id: 'adset_ok', campaign_id: 'camp_ok' }]));

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_update_entity',
				args: {
					ad_account_id: '111111',
					entity_id: 'my_test_ad',
					entity_type: 'ad',
					fields: JSON.stringify({ status: 'PAUSED' }),
				},
				scope: strictScope,
				fetchDrafts: emptyDrafts,
				fetchLiveEntities: liveAllowedAd,
			}),
		).resolves.toMatchObject({ entity_id: 'my_test_ad' });

		// Brand-new unpublished draft ad inside allowed ad set succeeds via draft parent_id check
		const draftAllowedAd = vi.fn().mockResolvedValue(
			makeDraftResponse([
				{
					ad_object_id: 'draft_test_ad',
					ad_object_type: 'ad',
					parent_id: 'adset_ok',
					action: 'add',
					values: { status: { new: 'ACTIVE' } },
				},
			]),
		);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_update_entity',
				args: {
					ad_account_id: '111111',
					entity_id: 'draft_test_ad',
					entity_type: 'ad',
					fields: JSON.stringify({ status: 'PAUSED' }),
				},
				scope: strictScope,
				fetchDrafts: draftAllowedAd,
				fetchLiveEntities: vi.fn(),
			}),
		).resolves.toMatchObject({ entity_id: 'draft_test_ad' });

		// Unknown ad not found in drafts or live fails closed
		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_update_entity',
				args: {
					ad_account_id: '111111',
					entity_id: 'ghost_ad',
					entity_type: 'ad',
					fields: JSON.stringify({ status: 'PAUSED' }),
				},
				scope: strictScope,
				fetchDrafts: emptyDrafts,
				fetchLiveEntities: vi.fn().mockResolvedValue(makeLiveResponse([])),
			}),
		).rejects.toThrow(/fail-closed/);
	});

	it('blocks ads_activate_entity if a staged draft ad belongs to an unauthorized ad_set', async () => {
		const fetchDrafts = vi.fn().mockResolvedValue(
			makeDraftResponse([
				{
					ad_object_id: 'draft_rogue_ad',
					ad_object_type: 'ad',
					parent_id: 'adset_prod',
					action: 'add',
					values: { status: { new: 'PAUSED' } },
				},
			]),
		);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_activate_entity',
				args: {
					ad_account_id: '111111',
					entity_id: 'draft_rogue_ad',
					entity_type: 'ad',
					object_ids: ['draft_rogue_ad'],
				},
				scope: strictScope,
				fetchDrafts,
			}),
		).rejects.toThrow(/belongs to ad_set "adset_prod"/);
	});

	it('allows authorized targets and never blocks read-only discovery calls', async () => {
		const noopFetch = vi.fn();

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_get_ad_accounts',
				args: {},
				scope: strictScope,
				fetchDrafts: noopFetch,
			}),
		).resolves.toEqual({});

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_create_creative',
				args: { ad_account_id: '111111', page_id: 'page_ok', image_hash: 'abc' },
				scope: strictScope,
				fetchDrafts: noopFetch,
			}),
		).resolves.toMatchObject({ page_id: 'page_ok' });

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_create_ad',
				args: {
					ad_account_id: '111111',
					ad_set_id: 'adset_ok',
					ad_name: 'Valid Ad',
					creative: JSON.stringify({ creative_id: 'crea_1' }),
				},
				scope: strictScope,
				fetchDrafts: noopFetch,
			}),
		).resolves.toMatchObject({ ad_set_id: 'adset_ok' });
	});

	it('parses structuredContent and text-wrapped ad_drafts & ad_entities responses', () => {
		expect(
			parseMetaDraftsResponse({
				structuredContent: {
					ad_drafts: [
						{
							ad_object_id: '123',
							ad_object_type: 'ad',
							parent_id: 'adset_1',
							action: 'add',
							values: { status: { new: 'PAUSED' } },
						},
					],
				},
			}),
		).toEqual([
			{
				ad_object_id: '123',
				ad_object_type: 'ad',
				parent_id: 'adset_1',
				action: 'add',
				values: { status: { new: 'PAUSED' } },
			},
		]);

		expect(
			parseMetaLiveEntitiesResponse(makeLiveResponse([{ id: '123', adset_id: 'a1', campaign_id: 'c1' }])),
		).toEqual([{ id: '123', adset_id: 'a1', campaign_id: 'c1' }]);
	});

	it('preserves exact 18-digit Meta IDs without IEEE-754 float64 rounding (reproduces real Roady draft)', async () => {
		const rawDraftJson =
			'[{"ad_object_id":120250232885970634,"ad_object_type":"ad","parent_id":120250194575030634,"action":"add","values":{"campaign_id":{"new":120250194575020634},"status":{"new":"ACTIVE"}}}]';
		const rawMcpResponse = {
			content: [{ type: 'text', text: JSON.stringify({ ad_drafts: rawDraftJson }) }],
		};

		const roadyScope = parseMetaWriteScope(
			{
				META_MCP_ALLOWED_AD_ACCOUNT_IDS: '1254073328510743',
				META_MCP_ALLOWED_CAMPAIGN_IDS: '120250194575020634',
				META_MCP_ALLOWED_AD_SET_IDS: '120250194575030634',
			},
			{ isCloud: true },
		);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_update_entity',
				args: {
					ad_account_id: '1254073328510743',
					entity_id: '120250232885970634',
					entity_type: 'ad',
					fields: '{"status":"PAUSED"}',
				},
				scope: roadyScope,
				fetchDrafts: vi.fn().mockResolvedValue(rawMcpResponse),
			}),
		).resolves.toMatchObject({ entity_id: '120250232885970634' });
	});

	it('enforces ad_set_id, adset_spec, and inline page_id allowlists across every item in plural ads_create_ads', async () => {
		const noopFetch = vi.fn();

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_create_ads',
				args: {
					ad_account_id: '111111',
					ads: [
						{ ad_set_id: 'adset_ok', ad_name: 'Good' },
						{ ad_set_id: 'adset_other', ad_name: 'Bad' },
					],
				},
				scope: strictScope,
				fetchDrafts: noopFetch,
			}),
		).rejects.toThrow(/ad_set_id "adset_other"/);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_create_ads',
				args: {
					ad_account_id: '111111',
					ads: [
						{
							ad_set_id: 'adset_ok',
							ad_name: 'Bad inline page',
							creative: JSON.stringify({ object_story_spec: { page_id: 'page_other' } }),
						},
					],
				},
				scope: strictScope,
				fetchDrafts: noopFetch,
			}),
		).rejects.toThrow(/inline creative page_id "page_other"/);

		await expect(
			guardMetaAdsWriteCall({
				tool: 'ads_create_ads',
				args: {
					ad_account_id: '111111',
					ads: [{ ad_set_id: 'adset_ok', ad_name: 'Valid Batch Ad', creative: '{"creative_id":"c1"}' }],
				},
				scope: strictScope,
				fetchDrafts: noopFetch,
			}),
		).resolves.toMatchObject({ ad_account_id: '111111' });
	});
});

describe('McpService.callTool — Meta Ads write guard integration', () => {
	function createConfiguredService(envVars: Record<string, string>, opts: { isCloud?: boolean } = {}) {
		envMocks.isCloud = opts.isCloud ?? false;
		vi.spyOn(projectQueries, 'getEnvVars').mockResolvedValue(envVars);

		const service = new McpService() as unknown as {
			_projectId: string;
			_initPromise: Promise<void>;
			_mcpServers: Record<string, McpServerConfig>;
			_loadDisabled: () => Promise<{ servers: Set<string>; tools: Set<string> }>;
			_validateArgs: () => Promise<void>;
			_ensureOAuthFlag: () => Promise<boolean>;
			_callToolMcporter: (
				server: string,
				tool: string,
				args: Record<string, unknown>,
				signal?: AbortSignal,
				state?: unknown,
			) => Promise<unknown>;
			_withPublicHttpClient: (
				server: string,
				config: McpServerConfig,
				fn: (client: unknown) => Promise<unknown>,
				state: unknown,
				options?: unknown,
			) => Promise<unknown>;
			callTool: McpService['callTool'];
		};

		service._projectId = 'proj-test';
		service._initPromise = Promise.resolve();
		service._mcpServers = {
			'meta-ads-write': {
				transport: 'streamable-http',
				url: new URL('https://mcp.facebook.com/ads'),
			},
			'creative-assets': {
				transport: 'streamable-http',
				url: new URL('http://127.0.0.1:8081/mcp'),
			},
		};
		vi.spyOn(service, '_loadDisabled').mockResolvedValue({ servers: new Set(), tools: new Set() });
		vi.spyOn(service, '_validateArgs').mockResolvedValue();
		vi.spyOn(service, '_ensureOAuthFlag').mockResolvedValue(false);

		const mcporterSpy = vi.spyOn(service, '_callToolMcporter');
		const publicHttpSpy = vi.spyOn(service, '_withPublicHttpClient');
		return { service, mcporterSpy, publicHttpSpy };
	}

	it('blocks unsafe ads_activate_entity inside McpService.callTool before any remote MCP call', async () => {
		const { service, mcporterSpy } = createConfiguredService({});
		const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

		await expect(
			service.callTool({
				projectId: 'proj-test',
				userId: 'user-1',
				server: 'meta-ads-write',
				tool: 'ads_activate_entity',
				args: {
					ad_account_id: '111111',
					entity_id: 'ad_live',
					entity_type: 'ad',
				},
			}),
		).rejects.toThrow(MetaAdsWriteGuardError);

		expect(mcporterSpy).not.toHaveBeenCalled();
		expect(warnSpy).toHaveBeenCalledOnce();
	});

	it('blocks unsafe ads_activate_entity in cloud mode before any public HTTP MCP call', async () => {
		const { service, publicHttpSpy } = createConfiguredService({}, { isCloud: true });
		const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

		await expect(
			service.callTool({
				projectId: 'proj-test',
				userId: 'user-1',
				server: 'meta-ads-write',
				tool: 'ads_activate_entity',
				args: {
					ad_account_id: '111111',
					entity_id: 'ad_live',
					entity_type: 'ad',
				},
			}),
		).rejects.toThrow(MetaAdsWriteGuardError);

		expect(publicHttpSpy).not.toHaveBeenCalled();
		expect(warnSpy).toHaveBeenCalledOnce();
	});

	it('runs ads_get_ad_entities draft check then forces publish_as_active=false on remote dispatch', async () => {
		const { service, mcporterSpy } = createConfiguredService({
			META_MCP_ALLOWED_AD_ACCOUNT_IDS: '111111',
			META_MCP_ALLOWED_AD_SET_IDS: 'adset_ok',
		});

		mcporterSpy
			.mockResolvedValueOnce(
				makeDraftResponse([
					{
						ad_object_id: 'ad_draft_1',
						ad_object_type: 'ad',
						parent_id: 'adset_ok',
						action: 'add',
						values: { status: { new: 'PAUSED' } },
					},
				]),
			)
			.mockResolvedValueOnce({ content: [{ type: 'text', text: '{"result":"PUBLISHING"}' }] });

		await service.callTool({
			projectId: 'proj-test',
			userId: 'user-1',
			server: 'meta-ads-write',
			tool: 'ads_activate_entity',
			args: {
				ad_account_id: '111111',
				entity_id: 'ad_draft_1',
				entity_type: 'ad',
				object_ids: ['ad_draft_1'],
				publish_as_active: true,
			},
		});

		expect(mcporterSpy).toHaveBeenCalledTimes(2);
		expect(mcporterSpy).toHaveBeenNthCalledWith(
			1,
			'meta-ads-write',
			'ads_get_ad_entities',
			expect.objectContaining({
				ad_account_id: '111111',
				object_state: 'draft',
				object_ids: ['ad_draft_1'],
			}),
			undefined,
			expect.any(Object),
		);
		expect(mcporterSpy).toHaveBeenNthCalledWith(
			2,
			'meta-ads-write',
			'ads_activate_entity',
			expect.objectContaining({
				ad_account_id: '111111',
				entity_id: 'ad_draft_1',
				object_ids: ['ad_draft_1'],
				publish_as_active: false,
			}),
			undefined,
			expect.any(Object),
		);
	});

	it('does not intercept calls on non-Meta servers such as creative-assets', async () => {
		const { service, mcporterSpy } = createConfiguredService({});
		mcporterSpy.mockResolvedValueOnce({ content: [{ type: 'text', text: '{"folders":[]}' }] });

		await service.callTool({
			projectId: 'proj-test',
			userId: 'user-1',
			server: 'creative-assets',
			tool: 'list_creative_folders',
			args: {},
		});

		expect(mcporterSpy).toHaveBeenCalledOnce();
		expect(mcporterSpy).toHaveBeenCalledWith(
			'creative-assets',
			'list_creative_folders',
			{},
			undefined,
			expect.any(Object),
		);
	});
});

import type { McpServerConfig } from '@nao/shared';

/** Env vars (Settings > Project > Environment variables, or .env in self-hosted mode) restricting write targets. */
export const META_WRITE_GUARD_ENV_KEYS = {
	allowedAdAccountIds: 'META_MCP_ALLOWED_AD_ACCOUNT_IDS',
	allowedCampaignIds: 'META_MCP_ALLOWED_CAMPAIGN_IDS',
	allowedAdSetIds: 'META_MCP_ALLOWED_AD_SET_IDS',
	allowedPageIds: 'META_MCP_ALLOWED_PAGE_IDS',
} as const;

const FALLBACK_CONVERSATION_ID = 'NaoGuardCheck0000001';

const READ_ONLY_TOOL_PREFIXES = [
	'ads_get_',
	'ads_library_',
	'ads_insights_',
	'ads_account_get_',
	'ads_catalog_list_',
	'ads_catalog_get_',
	'ads_catalog_event_source_get',
	'ads_experiment_list_',
	'ads_experiment_check_',
	'ads_experiment_abtest_get_',
	'ads_experiment_lift_get_',
	'ads_permission_list_',
	'ads_permission_preview_',
];

const READ_ONLY_TOOL_EXACT = new Set([
	'ads_pixel_event_read',
	'ads_pixel_parameter_read',
	'ads_log_ui_interaction',
	'offer_report',
]);

const TOOLS_REQUIRING_AD_ACCOUNT = new Set([
	'ads_activate_entity',
	'ads_update_entity',
	'ads_create_campaign',
	'ads_create_campaigns',
	'ads_create_ad_set',
	'ads_create_ad_sets',
	'ads_create_ad',
	'ads_create_ads',
	'ads_create_creative',
	'ads_creative_update',
	'ads_creative_upload_media',
	'ads_creative_upload_local_image',
	'ads_finalize_local_ad_image_upload',
	'ads_finalize_upload',
]);

export interface MetaWriteScope {
	allowedAdAccountIds: Set<string>;
	allowedCampaignIds: Set<string>;
	allowedAdSetIds: Set<string>;
	allowedPageIds: Set<string>;
}

export interface MetaDraftObject {
	ad_object_id: string;
	ad_object_type?: string;
	parent_id?: string;
	action?: string;
	values?: Record<string, { new?: unknown }>;
}

export interface MetaLiveEntity {
	id: string;
	adset_id?: string;
	campaign_id?: string;
}

export type FetchMetaDraftsFn = (adAccountId: string, objectIds: string[], conversationId: string) => Promise<unknown>;

export type FetchMetaLiveEntitiesFn = (
	adAccountId: string,
	level: 'campaign' | 'adset' | 'ad',
	objectIds: string[],
	fields: string[],
	conversationId: string,
) => Promise<unknown>;

/** Thrown when a Meta Ads MCP write call violates nao's deterministic safety policy. */
export class MetaAdsWriteGuardError extends Error {
	constructor(
		public readonly tool: string,
		public readonly reason: string,
	) {
		super(`Meta Ads write guardrail blocked "${tool}": ${reason}`);
		this.name = 'MetaAdsWriteGuardError';
	}
}

/** Identifies Meta's official Ads MCP server (`https://mcp.facebook.com/ads` or server named `meta-ads-write`). */
export function isMetaAdsWriteServer(server: string, config: McpServerConfig): boolean {
	if (server === 'meta-ads-write') {
		return true;
	}
	if (!config.url) {
		return false;
	}
	try {
		const url = new URL(config.url.toString());
		return url.hostname === 'mcp.facebook.com' || url.hostname.endsWith('.mcp.facebook.com');
	} catch {
		return false;
	}
}

/** Fail-closed classification: any tool not explicitly known to be read-only is treated as a write tool. */
export function isMetaWriteTool(tool: string): boolean {
	if (READ_ONLY_TOOL_EXACT.has(tool)) {
		return false;
	}
	return !READ_ONLY_TOOL_PREFIXES.some((prefix) => tool.startsWith(prefix));
}

function toIdString(value: unknown): string {
	if (typeof value === 'string') {
		return value.trim();
	}
	if (typeof value === 'number' && Number.isFinite(value)) {
		return String(value);
	}
	return '';
}

function normalizeAdAccountId(value: string): string {
	const trimmed = value.trim();
	return trimmed.startsWith('act_') ? trimmed.slice(4) : trimmed;
}

function normalizeEntityType(value: unknown): 'campaign' | 'ad_set' | 'ad' | null {
	if (typeof value !== 'string') {
		return null;
	}
	const lowered = value.trim().toLowerCase();
	if (lowered === 'campaign') {
		return 'campaign';
	}
	if (lowered === 'ad_set' || lowered === 'adset') {
		return 'ad_set';
	}
	if (lowered === 'ad') {
		return 'ad';
	}
	return null;
}

function parseIdAllowlist(raw: string | undefined, normalize: (v: string) => string = (v) => v.trim()): Set<string> {
	if (!raw) {
		return new Set();
	}
	return new Set(
		raw
			.split(',')
			.map((item) => normalize(item))
			.filter((item) => item.length > 0),
	);
}

/**
 * Resolves optional per-project write allowlists. In cloud mode only the project's own env vars are
 * read; in self-hosted local dev, `processEnv` may serve as fallback when a key is not set on the project.
 */
export function parseMetaWriteScope(
	projectEnvVars: Record<string, string>,
	options: { isCloud: boolean; processEnv?: Record<string, string | undefined> },
): MetaWriteScope {
	const lookup = (key: string): string | undefined => {
		const fromProject = projectEnvVars[key];
		if (fromProject !== undefined && fromProject.trim() !== '') {
			return fromProject;
		}
		if (!options.isCloud) {
			return options.processEnv?.[key];
		}
		return undefined;
	};

	return {
		allowedAdAccountIds: parseIdAllowlist(
			lookup(META_WRITE_GUARD_ENV_KEYS.allowedAdAccountIds),
			normalizeAdAccountId,
		),
		allowedCampaignIds: parseIdAllowlist(lookup(META_WRITE_GUARD_ENV_KEYS.allowedCampaignIds)),
		allowedAdSetIds: parseIdAllowlist(lookup(META_WRITE_GUARD_ENV_KEYS.allowedAdSetIds)),
		allowedPageIds: parseIdAllowlist(lookup(META_WRITE_GUARD_ENV_KEYS.allowedPageIds)),
	};
}

/**
 * Parses a JSON string while quoting any unquoted 16+ digit integer literals (outside string values)
 * so 18-digit Meta IDs (e.g. `120250194575020634`) never suffer IEEE-754 float64 rounding (`...0640`).
 */
export function parseJsonPreservingLargeIds(raw: string): unknown {
	const safeJson = raw.replace(/"(?:\\.|[^"\\])*"|(?<=[:[,]\s*)-?\d{16,}(?=\s*[,}\]])/g, (match) =>
		match.startsWith('"') ? match : `"${match}"`,
	);
	return JSON.parse(safeJson) as unknown;
}

function tryParseJsonObject(value: unknown): Record<string, unknown> | null {
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	if (typeof value === 'string') {
		try {
			const parsed = parseJsonPreservingLargeIds(value);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			return null;
		}
	}
	return null;
}

function extractPageIdFromStoryId(storyId: unknown): string {
	if (typeof storyId !== 'string') {
		return '';
	}
	const [pagePart] = storyId.split('_');
	return pagePart?.trim() ?? '';
}

function extractInlineCreativePageIds(creativeValue: unknown): string[] {
	const creative = tryParseJsonObject(creativeValue);
	if (!creative) {
		return [];
	}
	const pageIds: string[] = [];

	const storySpec = tryParseJsonObject(creative.object_story_spec);
	const specPageId = storySpec ? toIdString(storySpec.page_id) : '';
	if (specPageId) {
		pageIds.push(specPageId);
	}
	const storyPageId = extractPageIdFromStoryId(creative.object_story_id);
	if (storyPageId) {
		pageIds.push(storyPageId);
	}
	return pageIds;
}

function checkAllowedPageId(tool: string, label: string, pageId: string, scope: MetaWriteScope): void {
	if (!pageId || !scope.allowedPageIds.has(pageId)) {
		throw new MetaAdsWriteGuardError(
			tool,
			`${label} "${pageId || '(missing)'}" is not in ${META_WRITE_GUARD_ENV_KEYS.allowedPageIds}.`,
		);
	}
}

function enforceStaticWritePolicy(tool: string, args: Record<string, unknown>, scope: MetaWriteScope): void {
	if (!isMetaWriteTool(tool)) {
		return;
	}

	if (tool === 'ads_update_entity') {
		const fields = tryParseJsonObject(args.fields);
		const requestedStatus = typeof fields?.status === 'string' ? fields.status.trim().toUpperCase() : undefined;
		if (requestedStatus === 'ACTIVE') {
			throw new MetaAdsWriteGuardError(
				tool,
				'Setting status to "ACTIVE" via ads_update_entity is disabled by nao security policy.',
			);
		}
	}

	if (scope.allowedAdAccountIds.size > 0) {
		const accountId = normalizeAdAccountId(toIdString(args.ad_account_id));
		if (accountId) {
			if (!scope.allowedAdAccountIds.has(accountId)) {
				throw new MetaAdsWriteGuardError(
					tool,
					`ad_account_id "${accountId}" is not in ${META_WRITE_GUARD_ENV_KEYS.allowedAdAccountIds}.`,
				);
			}
		} else if (TOOLS_REQUIRING_AD_ACCOUNT.has(tool)) {
			throw new MetaAdsWriteGuardError(
				tool,
				`ad_account_id is required when ${META_WRITE_GUARD_ENV_KEYS.allowedAdAccountIds} is configured.`,
			);
		}
	}

	const entityType = normalizeEntityType(args.entity_type);

	if (scope.allowedCampaignIds.size > 0) {
		if (tool === 'ads_create_campaign' || tool === 'ads_create_campaigns') {
			throw new MetaAdsWriteGuardError(
				tool,
				`Creating new campaigns is blocked while ${META_WRITE_GUARD_ENV_KEYS.allowedCampaignIds} restricts writes to existing campaigns.`,
			);
		}
		if (tool === 'ads_create_ad_set' || tool === 'ads_create_ad_sets') {
			const items = tool === 'ads_create_ad_sets' && Array.isArray(args.ad_sets) ? args.ad_sets : [args];
			for (const rawItem of items) {
				const item = tryParseJsonObject(rawItem) ?? {};
				const campaignId = toIdString(item.campaign_id);
				if (!campaignId || !scope.allowedCampaignIds.has(campaignId)) {
					throw new MetaAdsWriteGuardError(
						tool,
						`campaign_id "${campaignId || '(missing)'}" is not in ${META_WRITE_GUARD_ENV_KEYS.allowedCampaignIds}.`,
					);
				}
			}
		}
		if ((tool === 'ads_update_entity' || tool === 'ads_activate_entity') && entityType === 'campaign') {
			const entityId = toIdString(args.entity_id);
			if (!entityId || !scope.allowedCampaignIds.has(entityId)) {
				throw new MetaAdsWriteGuardError(
					tool,
					`campaign entity_id "${entityId || '(missing)'}" is not in ${META_WRITE_GUARD_ENV_KEYS.allowedCampaignIds}.`,
				);
			}
		}
	}

	const adItems: Record<string, unknown>[] =
		tool === 'ads_create_ad'
			? [args]
			: tool === 'ads_create_ads'
				? Array.isArray(args.ads)
					? args.ads.map((item) => tryParseJsonObject(item) ?? {})
					: []
				: [];

	if (scope.allowedAdSetIds.size > 0) {
		if (tool === 'ads_create_ad_set' || tool === 'ads_create_ad_sets') {
			throw new MetaAdsWriteGuardError(
				tool,
				`Creating new ad sets is blocked while ${META_WRITE_GUARD_ENV_KEYS.allowedAdSetIds} restricts writes to existing ad sets.`,
			);
		}
		if (tool === 'ads_create_ad' || tool === 'ads_create_ads') {
			if (adItems.length === 0) {
				throw new MetaAdsWriteGuardError(
					tool,
					`At least one ad item with an allowed ad_set_id is required when ${META_WRITE_GUARD_ENV_KEYS.allowedAdSetIds} is configured.`,
				);
			}
			for (const item of adItems) {
				const adSetId = toIdString(item.ad_set_id);
				if (!adSetId || !scope.allowedAdSetIds.has(adSetId)) {
					throw new MetaAdsWriteGuardError(
						tool,
						`ad_set_id "${adSetId || '(missing)'}" is not in ${META_WRITE_GUARD_ENV_KEYS.allowedAdSetIds}.`,
					);
				}
				const hasInlineAdSetSpec =
					item.adset_spec !== undefined &&
					item.adset_spec !== null &&
					(typeof item.adset_spec !== 'string' || item.adset_spec.trim() !== '');
				if (hasInlineAdSetSpec) {
					throw new MetaAdsWriteGuardError(
						tool,
						`Inline \`adset_spec\` is blocked when ${META_WRITE_GUARD_ENV_KEYS.allowedAdSetIds} is configured.`,
					);
				}
			}
		}
		if ((tool === 'ads_update_entity' || tool === 'ads_activate_entity') && entityType === 'ad_set') {
			const entityId = toIdString(args.entity_id);
			if (!entityId || !scope.allowedAdSetIds.has(entityId)) {
				throw new MetaAdsWriteGuardError(
					tool,
					`ad_set entity_id "${entityId || '(missing)'}" is not in ${META_WRITE_GUARD_ENV_KEYS.allowedAdSetIds}.`,
				);
			}
		}
	}

	if (scope.allowedPageIds.size > 0) {
		if (tool === 'ads_create_creative') {
			checkAllowedPageId(tool, 'page_id', toIdString(args.page_id), scope);

			const storyPageId = extractPageIdFromStoryId(args.object_story_id);
			if (storyPageId) {
				checkAllowedPageId(tool, 'object_story_id page_id', storyPageId, scope);
			}
			const fbPartner = tryParseJsonObject(args.facebook_partnership_ad);
			if (fbPartner && 'sponsor_page_id' in fbPartner) {
				checkAllowedPageId(
					tool,
					'facebook_partnership_ad.sponsor_page_id',
					toIdString(fbPartner.sponsor_page_id),
					scope,
				);
			}
			const igPartner = tryParseJsonObject(args.instagram_partnership_ad);
			if (igPartner && 'sponsor_page_id' in igPartner) {
				checkAllowedPageId(
					tool,
					'instagram_partnership_ad.sponsor_page_id',
					toIdString(igPartner.sponsor_page_id),
					scope,
				);
			}
		}
		if (tool === 'ads_create_ad' || tool === 'ads_create_ads') {
			for (const item of adItems) {
				for (const pageId of extractInlineCreativePageIds(item.creative)) {
					checkAllowedPageId(tool, 'inline creative page_id', pageId, scope);
				}
			}
		}
		if (tool === 'ads_update_entity') {
			const fields = tryParseJsonObject(args.fields);
			if (fields && 'creative' in fields) {
				for (const pageId of extractInlineCreativePageIds(fields.creative)) {
					checkAllowedPageId(tool, 'updated creative page_id', pageId, scope);
				}
			}
		}
	}
}

function unwrapMcpPayload(rawResponse: unknown, expectedKey: string): Record<string, unknown> | null {
	if (typeof rawResponse === 'string') {
		const parsed = tryParseJsonObject(rawResponse);
		return parsed && expectedKey in parsed ? parsed : null;
	}
	if (!rawResponse || typeof rawResponse !== 'object') {
		return null;
	}
	const obj = rawResponse as Record<string, unknown>;
	if (obj.isError === true) {
		return null;
	}
	if (expectedKey in obj) {
		return obj;
	}
	if (obj.structuredContent && typeof obj.structuredContent === 'object') {
		const structured = obj.structuredContent as Record<string, unknown>;
		if (expectedKey in structured) {
			return structured;
		}
	}
	if (Array.isArray(obj.content)) {
		for (const block of obj.content) {
			if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
				const parsed = tryParseJsonObject((block as { text?: unknown }).text);
				if (parsed && expectedKey in parsed) {
					return parsed;
				}
			}
		}
	}
	return null;
}

/** Extracts `ad_drafts` entries from any MCP response shape returned by `mcporter` or the MCP SDK. */
export function parseMetaDraftsResponse(rawResponse: unknown): MetaDraftObject[] {
	const payload = unwrapMcpPayload(rawResponse, 'ad_drafts');
	if (!payload) {
		throw new Error('Empty or unparseable response from ads_get_ad_entities(object_state="draft").');
	}

	let draftsValue: unknown = payload.ad_drafts;
	if (typeof draftsValue === 'string') {
		draftsValue = parseJsonPreservingLargeIds(draftsValue);
	}
	if (!Array.isArray(draftsValue)) {
		throw new Error('ads_get_ad_entities(object_state="draft") response did not contain an ad_drafts array.');
	}

	return draftsValue.map((item): MetaDraftObject => {
		if (!item || typeof item !== 'object') {
			throw new Error('Invalid draft object entry returned by ads_get_ad_entities.');
		}
		const record = item as Record<string, unknown>;
		const id = toIdString(record.ad_object_id);
		if (!id) {
			throw new Error('Draft object entry missing ad_object_id.');
		}
		const parentId =
			toIdString(record.parent_id) ||
			toIdString(record.parent_object_id) ||
			toIdString(record.parent_ad_object_id) ||
			undefined;
		return {
			ad_object_id: id,
			ad_object_type: typeof record.ad_object_type === 'string' ? record.ad_object_type : undefined,
			parent_id: parentId,
			action: typeof record.action === 'string' ? record.action : undefined,
			values:
				record.values && typeof record.values === 'object' && !Array.isArray(record.values)
					? (record.values as Record<string, { new?: unknown }>)
					: undefined,
		};
	});
}

/** Extracts `ad_entities` entries from a live `ads_get_ad_entities` MCP response. */
export function parseMetaLiveEntitiesResponse(rawResponse: unknown): MetaLiveEntity[] {
	const payload = unwrapMcpPayload(rawResponse, 'ad_entities');
	if (!payload) {
		throw new Error('Empty or unparseable response from ads_get_ad_entities(object_state="live").');
	}

	let entitiesValue: unknown = payload.ad_entities;
	if (typeof entitiesValue === 'string') {
		entitiesValue = parseJsonPreservingLargeIds(entitiesValue);
	}
	if (!Array.isArray(entitiesValue)) {
		throw new Error('ads_get_ad_entities(object_state="live") response did not contain an ad_entities array.');
	}

	return entitiesValue.map((item): MetaLiveEntity => {
		if (!item || typeof item !== 'object') {
			throw new Error('Invalid live entity entry returned by ads_get_ad_entities.');
		}
		const record = item as Record<string, unknown>;
		const id = toIdString(record.id);
		if (!id) {
			throw new Error('Live entity entry missing id.');
		}
		return {
			id,
			adset_id: toIdString(record.adset_id) || undefined,
			campaign_id: toIdString(record.campaign_id) || undefined,
		};
	});
}

function pickConversationId(args: Record<string, unknown>): string {
	const existing = args.client_conversation_id;
	if (typeof existing === 'string' && existing.length === 20) {
		return existing;
	}
	return FALLBACK_CONVERSATION_ID;
}

function extractDraftParentIds(draft: MetaDraftObject): { adSetId?: string; campaignId?: string } {
	const type = normalizeEntityType(draft.ad_object_type);
	const valuesAdSetId = toIdString(draft.values?.adset_id?.new) || toIdString(draft.values?.ad_set_id?.new);
	const valuesCampaignId = toIdString(draft.values?.campaign_id?.new);

	return {
		adSetId: valuesAdSetId || (type === 'ad' ? draft.parent_id : undefined),
		campaignId: valuesCampaignId || (type === 'ad_set' ? draft.parent_id : undefined),
	};
}

function enforceDraftScope(tool: string, draft: MetaDraftObject, scope: MetaWriteScope): void {
	const type = normalizeEntityType(draft.ad_object_type);
	const { adSetId, campaignId } = extractDraftParentIds(draft);

	if (type === 'campaign' && scope.allowedCampaignIds.size > 0 && !scope.allowedCampaignIds.has(draft.ad_object_id)) {
		throw new MetaAdsWriteGuardError(
			tool,
			`Staged campaign "${draft.ad_object_id}" is not in ${META_WRITE_GUARD_ENV_KEYS.allowedCampaignIds}.`,
		);
	}
	if (type === 'ad_set') {
		if (scope.allowedAdSetIds.size > 0 && !scope.allowedAdSetIds.has(draft.ad_object_id)) {
			throw new MetaAdsWriteGuardError(
				tool,
				`Staged ad_set "${draft.ad_object_id}" is not in ${META_WRITE_GUARD_ENV_KEYS.allowedAdSetIds}.`,
			);
		}
		if (scope.allowedCampaignIds.size > 0 && campaignId && !scope.allowedCampaignIds.has(campaignId)) {
			throw new MetaAdsWriteGuardError(
				tool,
				`Staged ad_set "${draft.ad_object_id}" belongs to campaign "${campaignId}", which is not in ${META_WRITE_GUARD_ENV_KEYS.allowedCampaignIds}.`,
			);
		}
	}
	if (type === 'ad') {
		if (scope.allowedAdSetIds.size > 0) {
			if (!adSetId || !scope.allowedAdSetIds.has(adSetId)) {
				throw new MetaAdsWriteGuardError(
					tool,
					`Staged ad "${draft.ad_object_id}" belongs to ad_set "${adSetId ?? '(unknown)'}", which is not in ${META_WRITE_GUARD_ENV_KEYS.allowedAdSetIds}.`,
				);
			}
		} else if (scope.allowedCampaignIds.size > 0) {
			if (!campaignId || !scope.allowedCampaignIds.has(campaignId)) {
				throw new MetaAdsWriteGuardError(
					tool,
					`Staged ad "${draft.ad_object_id}" belongs to campaign "${campaignId ?? '(unknown)'}", which is not in ${META_WRITE_GUARD_ENV_KEYS.allowedCampaignIds}.`,
				);
			}
		}
		if (scope.allowedCampaignIds.size > 0 && campaignId && !scope.allowedCampaignIds.has(campaignId)) {
			throw new MetaAdsWriteGuardError(
				tool,
				`Staged ad "${draft.ad_object_id}" belongs to campaign "${campaignId}", which is not in ${META_WRITE_GUARD_ENV_KEYS.allowedCampaignIds}.`,
			);
		}
	}
}

async function verifyAdUpdateScope(opts: {
	tool: string;
	adAccountId: string;
	entityId: string;
	conversationId: string;
	scope: MetaWriteScope;
	fetchDrafts: FetchMetaDraftsFn;
	fetchLiveEntities?: FetchMetaLiveEntitiesFn;
}): Promise<void> {
	const { tool, adAccountId, entityId, conversationId, scope, fetchDrafts, fetchLiveEntities } = opts;

	// 1. Check staged drafts first (fast path for newly created/unpublished draft ads).
	let draftMatch: MetaDraftObject | undefined;
	try {
		const rawDrafts = await fetchDrafts(adAccountId, [entityId], conversationId);
		const drafts = parseMetaDraftsResponse(rawDrafts);
		draftMatch = drafts.find((d) => d.ad_object_id === entityId);
	} catch {
		// Fall through to live lookup; if both fail we reject fail-closed below.
	}

	if (draftMatch) {
		enforceDraftScope(tool, draftMatch, scope);
		return;
	}

	// 2. Otherwise verify the live ad's parent adset_id / campaign_id (fail-closed).
	if (!fetchLiveEntities) {
		throw new MetaAdsWriteGuardError(
			tool,
			`Could not verify parent ad_set/campaign of ad "${entityId}" (fail-closed).`,
		);
	}

	let liveMatch: MetaLiveEntity | undefined;
	try {
		const rawLive = await fetchLiveEntities(
			adAccountId,
			'ad',
			[entityId],
			['id', 'adset_id', 'campaign_id'],
			conversationId,
		);
		const entities = parseMetaLiveEntitiesResponse(rawLive);
		liveMatch = entities.find((e) => e.id === entityId);
	} catch (error) {
		throw new MetaAdsWriteGuardError(
			tool,
			`Could not verify parent ad_set/campaign of ad "${entityId}" before updating (fail-closed): ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}

	if (!liveMatch) {
		throw new MetaAdsWriteGuardError(
			tool,
			`Ad "${entityId}" was not found in drafts or live entities; refusing update outside verified scope (fail-closed).`,
		);
	}

	if (scope.allowedAdSetIds.size > 0 && (!liveMatch.adset_id || !scope.allowedAdSetIds.has(liveMatch.adset_id))) {
		throw new MetaAdsWriteGuardError(
			tool,
			`Ad "${entityId}" belongs to ad_set "${liveMatch.adset_id ?? '(unknown)'}", which is not in ${META_WRITE_GUARD_ENV_KEYS.allowedAdSetIds}.`,
		);
	}
	if (
		scope.allowedCampaignIds.size > 0 &&
		(!liveMatch.campaign_id || !scope.allowedCampaignIds.has(liveMatch.campaign_id))
	) {
		throw new MetaAdsWriteGuardError(
			tool,
			`Ad "${entityId}" belongs to campaign "${liveMatch.campaign_id ?? '(unknown)'}", which is not in ${META_WRITE_GUARD_ENV_KEYS.allowedCampaignIds}.`,
		);
	}
}

/**
 * Enforces nao's deterministic safety policy before dispatching a Meta Ads MCP tool call:
 * 1. Optional per-project allowlists (`META_MCP_ALLOWED_AD_ACCOUNT_IDS`, `CAMPAIGN_IDS`, `AD_SET_IDS`, `PAGE_IDS`),
 *    including parent-hierarchy verification for `ads_update_entity` on ads.
 * 2. Mandatory `ads_activate_entity` lock (fail-closed):
 *    - Forces `publish_as_active = false`.
 *    - Requires non-empty `object_ids` containing `entity_id` (prevents direct live activation).
 *    - Verifies staged drafts via `ads_get_ad_entities(object_state="draft")` so no new object (`action="add"`)
 *      or staged status change can be published as `ACTIVE`.
 */
export async function guardMetaAdsWriteCall(opts: {
	tool: string;
	args: Record<string, unknown>;
	scope: MetaWriteScope;
	fetchDrafts: FetchMetaDraftsFn;
	fetchLiveEntities?: FetchMetaLiveEntitiesFn;
}): Promise<Record<string, unknown>> {
	const { tool, args, scope, fetchDrafts, fetchLiveEntities } = opts;

	enforceStaticWritePolicy(tool, args, scope);

	const hasEntityScope = scope.allowedAdSetIds.size > 0 || scope.allowedCampaignIds.size > 0;
	if (tool === 'ads_update_entity' && hasEntityScope && normalizeEntityType(args.entity_type) === 'ad') {
		const adAccountId = normalizeAdAccountId(toIdString(args.ad_account_id));
		const entityId = toIdString(args.entity_id);
		if (!adAccountId || !entityId) {
			throw new MetaAdsWriteGuardError(
				tool,
				'Both ad_account_id and entity_id are required to verify ad update scope.',
			);
		}
		await verifyAdUpdateScope({
			tool,
			adAccountId,
			entityId,
			conversationId: pickConversationId(args),
			scope,
			fetchDrafts,
			fetchLiveEntities,
		});
	}

	if (tool !== 'ads_activate_entity') {
		return args;
	}

	const adAccountId = normalizeAdAccountId(toIdString(args.ad_account_id));
	const entityId = toIdString(args.entity_id);

	if (!adAccountId || !entityId) {
		throw new MetaAdsWriteGuardError(
			tool,
			'Both ad_account_id and entity_id are required to verify draft publication safely.',
		);
	}

	const rawObjectIds = args.object_ids;
	if (!Array.isArray(rawObjectIds) || rawObjectIds.length === 0) {
		throw new MetaAdsWriteGuardError(
			tool,
			'Direct live activation is disabled by nao security policy. Pass non-empty `object_ids` (including `entity_id`) with `publish_as_active: false` to publish staged PAUSED drafts only.',
		);
	}

	const objectIds = rawObjectIds.map((item) => toIdString(item)).filter(Boolean);
	if (objectIds.length !== rawObjectIds.length || !objectIds.includes(entityId)) {
		throw new MetaAdsWriteGuardError(
			tool,
			`\`object_ids\` must contain non-empty string IDs including entity_id "${entityId}".`,
		);
	}

	// Fail-closed pre-flight check against Meta's current draft queue.
	let drafts: MetaDraftObject[];
	try {
		const rawDrafts = await fetchDrafts(adAccountId, objectIds, pickConversationId(args));
		drafts = parseMetaDraftsResponse(rawDrafts);
	} catch (error) {
		throw new MetaAdsWriteGuardError(
			tool,
			`Could not verify staged draft statuses before publication (fail-closed): ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}

	if (drafts.length === 0) {
		throw new MetaAdsWriteGuardError(
			tool,
			`No staged draft found for object_ids [${objectIds.join(', ')}]. Direct live activation of already-published entities is forbidden.`,
		);
	}

	const byId = new Map(drafts.map((d) => [d.ad_object_id, d]));
	const missingIds = objectIds.filter((id) => !byId.has(id));
	if (missingIds.length > 0) {
		throw new MetaAdsWriteGuardError(
			tool,
			`Draft object(s) not found in staged queue: ${missingIds.join(', ')}. Only staged drafts may be published.`,
		);
	}

	for (const draft of drafts) {
		enforceDraftScope(tool, draft, scope);

		const rawStatus = draft.values?.status?.new;
		const stagedStatus = typeof rawStatus === 'string' ? rawStatus.trim().toUpperCase() : undefined;
		const action = draft.action?.trim().toLowerCase();
		const label = `${draft.ad_object_type ?? 'entity'} ${draft.ad_object_id}`;

		if (stagedStatus === 'ACTIVE') {
			throw new MetaAdsWriteGuardError(
				tool,
				`Staged ${label} has status "ACTIVE". Update it to "PAUSED" via ads_update_entity (fields: {"status":"PAUSED"}) before publishing.`,
			);
		}
		if (action === 'add' && stagedStatus !== 'PAUSED') {
			throw new MetaAdsWriteGuardError(
				tool,
				`New draft ${label} must have staged status "PAUSED" before publication (found: ${stagedStatus ?? 'unset'}). Call ads_update_entity with fields='{"status":"PAUSED"}' first.`,
			);
		}
	}

	// Deterministically force publish_as_active = false regardless of what the LLM passed.
	return {
		...args,
		object_ids: objectIds,
		publish_as_active: false,
	};
}

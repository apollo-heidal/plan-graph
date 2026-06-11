/**
 * plan-graph/plane.ts — Plane REST API client + 16 Plane tools
 *
 * Consolidated from two sources:
 *   - pi extension "plane" (17 tools: projects, work items, states, labels, etc.)
 *   - plan-graph/plane-client.ts (work item relations, sync helpers)
 *
 * Requires environment variables:
 *   PLANE_API_KEY        — Personal or workspace access token
 *   PLANE_WORKSPACE_SLUG — Workspace short identifier
 *   PLANE_BASE_URL       — (optional) Self-hosted API base URL; defaults to
 *                          https://api.plane.so
 *
 * Plane API reference: https://developers.plane.so/api-reference
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// ── Configuration ──────────────────────────────────────────────────────────

const DEFAULT_BASE_URL = "https://api.plane.so";

let _cachedConfig: { apiKey: string; workspaceSlug: string; baseUrl: string } | null = null;

export function config() {
	if (_cachedConfig) return _cachedConfig;
	const apiKey = process.env["PLANE_API_KEY"];
	const workspaceSlug = process.env["PLANE_WORKSPACE_SLUG"];
	const baseUrl = process.env["PLANE_BASE_URL"] || DEFAULT_BASE_URL;

	if (!apiKey) throw new Error("PLANE_API_KEY environment variable is not set.");
	if (!workspaceSlug) throw new Error("PLANE_WORKSPACE_SLUG environment variable is not set.");

	_cachedConfig = { apiKey, workspaceSlug, baseUrl };
	return _cachedConfig;
}

// ── Low-level HTTP client ──────────────────────────────────────────────────

interface PlanePaginatedResponse<T> {
	results: T[];
	next_cursor: string;
	prev_cursor: string;
	next_page_results: boolean;
	prev_page_results: boolean;
	count: number;
	total_pages: number;
	total_results: number;
}

export async function apiGet<T>(
	path: string,
	params?: Record<string, string | undefined>,
	signal?: AbortSignal,
): Promise<T> {
	const { apiKey, baseUrl } = config();
	const url = new URL(`${baseUrl}/api/v1${path}`);
	if (params) {
		for (const [k, v] of Object.entries(params)) {
			if (v !== undefined && v !== "") url.searchParams.set(k, v);
		}
	}
	const resp = await fetch(url.toString(), {
		method: "GET",
		headers: { "X-API-Key": apiKey, Accept: "application/json" },
		signal,
	});
	if (!resp.ok) {
		const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
		const detail = (body.error || body.detail || resp.statusText) as string;
		throw new Error(`Plane API error ${resp.status} (GET ${path}): ${detail}`);
	}
	return resp.json() as Promise<T>;
}

export async function apiPost<T>(
	path: string,
	body: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<T> {
	const { apiKey, baseUrl } = config();
	const url = `${baseUrl}/api/v1${path}`;
	const resp = await fetch(url, {
		method: "POST",
		headers: {
			"X-API-Key": apiKey,
			"Content-Type": "application/json",
			Accept: "application/json",
		},
		body: JSON.stringify(body),
		signal,
	});
	if (!resp.ok) {
		const err = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
		const detail = (err.error || err.detail || resp.statusText) as string;
		throw new Error(`Plane API error ${resp.status} (POST ${path}): ${detail}`);
	}
	return resp.json() as Promise<T>;
}

export async function apiPatch<T>(
	path: string,
	body: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<T> {
	const { apiKey, baseUrl } = config();
	const url = `${baseUrl}/api/v1${path}`;
	const resp = await fetch(url, {
		method: "PATCH",
		headers: {
			"X-API-Key": apiKey,
			"Content-Type": "application/json",
			Accept: "application/json",
		},
		body: JSON.stringify(body),
		signal,
	});
	if (!resp.ok) {
		const err = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
		const detail = (err.error || err.detail || resp.statusText) as string;
		throw new Error(`Plane API error ${resp.status} (PATCH ${path}): ${detail}`);
	}
	return resp.json() as Promise<T>;
}

export async function apiDelete(
	path: string,
	signal?: AbortSignal,
): Promise<void> {
	const { apiKey, baseUrl } = config();
	const url = `${baseUrl}/api/v1${path}`;
	const resp = await fetch(url, {
		method: "DELETE",
		headers: {
			"X-API-Key": apiKey,
			Accept: "application/json",
		},
		signal,
	});
	if (!resp.ok) {
		const err = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
		const detail = (err.error || err.detail || resp.statusText) as string;
		throw new Error(`Plane API error ${resp.status} (DELETE ${path}): ${detail}`);
	}
}

// Convenience: fetch all pages of a paginated list
export async function apiGetAll<T>(
	path: string,
	params?: Record<string, string | undefined>,
	signal?: AbortSignal,
): Promise<T[]> {
	const all: T[] = [];
	let cursor: string | undefined;
	while (true) {
		const pageParams = { ...params, per_page: "100", cursor };
		const page = await apiGet<PlanePaginatedResponse<T>>(path, pageParams, signal);
		all.push(...page.results);
		if (!page.next_page_results || !page.next_cursor) break;
		cursor = page.next_cursor;
	}
	return all;
}

// ── High-level Plane API functions (used by plan-graph tools) ──────────────

export interface PlaneWorkItemRef {
	id: string;
	name?: string;
	sequence_id?: number;
	project__identifier?: string;
	state_id?: string;
	priority?: string;
}

export interface PlaneRelations {
	blocking: string[];
	blocked_by: string[];
	duplicate: string[];
	relates_to: string[];
	start_before: string[];
	start_after: string[];
	finish_before: string[];
	finish_after: string[];
}

/** Get all relations for a work item. */
export async function getRelations(
	projectId: string,
	workItemId: string,
	signal?: AbortSignal,
): Promise<PlaneRelations> {
	const { workspaceSlug } = config();
	return apiGet<PlaneRelations>(
		`/workspaces/${workspaceSlug}/projects/${projectId}/work-items/${workItemId}/relations/`,
		{},
		signal,
	);
}

/** Create blocking relations. */
export async function createBlockingRelations(
	projectId: string,
	workItemId: string,
	blockingIds: string[],
	signal?: AbortSignal,
): Promise<PlaneWorkItemRef[][]> {
	const { workspaceSlug } = config();
	return apiPost<PlaneWorkItemRef[][]>(
		`/workspaces/${workspaceSlug}/projects/${projectId}/work-items/${workItemId}/relations/`,
		{ relation_type: "blocking", issues: blockingIds },
		signal,
	);
}

/** Delete blocking relations. */
export async function deleteBlockingRelations(
	projectId: string,
	workItemId: string,
	blockingIds: string[],
	signal?: AbortSignal,
): Promise<void> {
	const { workspaceSlug } = config();
	for (const targetId of blockingIds) {
		await apiDelete(
			`/workspaces/${workspaceSlug}/projects/${projectId}/work-items/${workItemId}/relations/${targetId}/`,
			signal,
		).catch(() => {
			/* relation might not exist — ignore */
		});
	}
}

/** Fetch all work items for a project. */
export async function getProjectWorkItems(
	projectId: string,
	signal?: AbortSignal,
): Promise<
	Array<{
		id: string;
		name: string;
		sequence_id?: number;
		project__identifier?: string;
		state_id?: string;
		priority?: string;
		assignee_ids?: string[];
		state_detail?: { name?: string; group?: string };
	}>
> {
	const { workspaceSlug } = config();
	return apiGetAll<Record<string, unknown>>(
		`/workspaces/${workspaceSlug}/projects/${projectId}/work-items/`,
		{ expand: "state" },
		signal,
	) as Promise<
		Array<{
			id: string;
			name: string;
			sequence_id?: number;
			project__identifier?: string;
			state_id?: string;
			priority?: string;
			assignee_ids?: string[];
			state_detail?: { name?: string; group?: string };
		}>
	>;
}

/** Create a work item and return its UUID. */
export async function createWorkItem(
	projectId: string,
	name: string,
	descriptionHtml?: string,
	priority?: string,
	signal?: AbortSignal,
): Promise<{ id: string; sequence_id?: number; project__identifier?: string }> {
	const { workspaceSlug } = config();
	const body: Record<string, unknown> = { name };
	if (descriptionHtml) body["description_html"] = descriptionHtml;
	if (priority) body["priority"] = priority;
	return apiPost<{
		id: string;
		sequence_id?: number;
		project__identifier?: string;
	}>(`/workspaces/${workspaceSlug}/projects/${projectId}/work-items/`, body, signal);
}

/** Update work item state. */
export async function updateWorkItemState(
	projectId: string,
	workItemId: string,
	stateId: string,
	signal?: AbortSignal,
): Promise<void> {
	const { workspaceSlug } = config();
	await apiPatch<Record<string, unknown>>(
		`/workspaces/${workspaceSlug}/projects/${projectId}/work-items/${workItemId}/`,
		{ state: stateId },
		signal,
	);
}

// ── Formatting helpers ─────────────────────────────────────────────────────

function fmtPriority(p: string): string {
	const map: Record<string, string> = {
		urgent: "🔴 Urgent",
		high: "🟠 High",
		medium: "🟡 Medium",
		low: "🟢 Low",
		none: "⚪ None",
	};
	return map[p] ?? p;
}

function fmtDate(d: string | null | undefined): string {
	if (!d) return "—";
	return d.slice(0, 10);
}

function truncate(s: string | null | undefined, max = 120): string {
	if (!s) return "";
	return s.length > max ? s.slice(0, max) + "…" : s;
}

// ── Shared schemas ─────────────────────────────────────────────────────────

const ProjectIdParam = Type.Object({
	project_id: Type.String({ description: "UUID of the project" }),
});

const PriorityEnum = Type.Union([
	Type.Literal("urgent"),
	Type.Literal("high"),
	Type.Literal("medium"),
	Type.Literal("low"),
	Type.Literal("none"),
]);

const StateGroupEnum = Type.Union([
	Type.Literal("backlog"),
	Type.Literal("unstarted"),
	Type.Literal("started"),
	Type.Literal("completed"),
	Type.Literal("cancelled"),
]);

// ── Tool registration ──────────────────────────────────────────────────────

export function registerPlaneTools(pi: ExtensionAPI) {

	// ── plane_projects ──────────────────────────────────────────────────
	pi.registerTool({
		name: "plane_projects",
		label: "Plane Projects",
		description:
			"List all projects in the Plane workspace. " +
			"Returns project UUIDs, identifiers, and names — useful for resolving " +
			"project IDs needed by other Plane tools.",
		promptSnippet:
			"List all Plane projects (id, identifier, name)",
		promptGuidelines: [
			"Use plane_projects to discover available Plane projects and their UUIDs.",
			"Plane tools require project_id (UUID), not project identifier. Resolve with plane_projects first.",
		],
		parameters: Type.Object({}),
		async execute(
			_toolCallId: string,
			_params: Record<string, never>,
			signal?: AbortSignal,
		) {
			const projects = await apiGetAll<{
				id: string;
				name: string;
				identifier: string;
				description: string;
			}>(`/workspaces/${config().workspaceSlug}/projects/`, {}, signal);

			const lines = ["## Plane Projects", ""];
			if (projects.length === 0) {
				lines.push("_(no projects found)_");
			} else {
				for (const p of projects) {
					lines.push(
						`- **${p.identifier}** — \`${p.id}\` — ${p.name}${p.description ? ` — ${truncate(p.description, 80)}` : ""}`,
					);
				}
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: projects.length, projects },
			};
		},
	});

	// ── plane_work_items ────────────────────────────────────────────────
	pi.registerTool({
		name: "plane_work_items",
		label: "Plane Work Items",
		description:
			"List work items (WI) in a Plane project. Supports filtering by state, " +
			"priority, assignee, cycle, labels, and free-text query. " +
			"When filters are provided, uses workspace-wide advanced search; " +
			"otherwise lists items scoped to a single project.",
		promptSnippet:
			"List Plane work items (WI) with optional filters (state, priority, cycle, query, etc.)",
		promptGuidelines: [
			"Use plane_work_items to browse or search for work items (WI) in a Plane project.",
			"To find work items by readable identifier (e.g. ENG-42), use plane_get_work_item with the identifier instead.",
			"Filters (state, priority, cycle, etc.) use advanced-search, which may fail on self-hosted Plane (upstream bug plane#8822) — prefer plane_search_work_items for text queries.",
		],
		parameters: Type.Object({
			project_id: Type.Optional(
				Type.String({ description: "UUID of the project. Required when no filters are provided." }),
			),
			query: Type.Optional(
				Type.String({ description: "Free-text search across work item name and description." }),
			),
			assignee_ids: Type.Optional(
				Type.Array(Type.String(), { description: "Filter by assignee user UUIDs." }),
			),
			state_ids: Type.Optional(
				Type.Array(Type.String(), { description: "Filter by state UUIDs." }),
			),
			state_groups: Type.Optional(
				Type.Array(StateGroupEnum, { description: "Filter by state group." }),
			),
			priorities: Type.Optional(
				Type.Array(PriorityEnum, { description: "Filter by priority." }),
			),
			label_ids: Type.Optional(
				Type.Array(Type.String(), { description: "Filter by label UUIDs." }),
			),
			cycle_ids: Type.Optional(
				Type.Array(Type.String(), { description: "Filter by cycle UUIDs." }),
			),
			module_ids: Type.Optional(
				Type.Array(Type.String(), { description: "Filter by module UUIDs." }),
			),
			type_ids: Type.Optional(
				Type.Array(Type.String(), { description: "Filter by work item type UUIDs." }),
			),
			limit: Type.Optional(
				Type.Integer({ minimum: 1, maximum: 100, default: 25, description: "Max results (with filters)." }),
			),
		}),
		async execute(
			_toolCallId: string,
			params: {
				project_id?: string;
				query?: string;
				assignee_ids?: string[];
				state_ids?: string[];
				state_groups?: string[];
				priorities?: string[];
				label_ids?: string[];
				cycle_ids?: string[];
				module_ids?: string[];
				type_ids?: string[];
				limit?: number;
			},
			signal?: AbortSignal,
		) {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const conditions: any[] = [];
			if (params.assignee_ids?.length) conditions.push({ assignee_id__in: params.assignee_ids });
			if (params.state_ids?.length) conditions.push({ state_id__in: params.state_ids });
			if (params.state_groups?.length) conditions.push({ state_group__in: params.state_groups });
			if (params.priorities?.length) conditions.push({ priority__in: params.priorities });
			if (params.label_ids?.length) conditions.push({ label_id__in: params.label_ids });
			if (params.cycle_ids?.length) conditions.push({ cycle_id__in: params.cycle_ids });
			if (params.module_ids?.length) conditions.push({ module_id__in: params.module_ids });
			if (params.type_ids?.length) conditions.push({ type_id__in: params.type_ids });

			const hasFilters =
				conditions.length > 0 || (params.query && params.query.length > 0);

			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			let items: any[];

			if (hasFilters) {
				const body: Record<string, unknown> = {
					query: params.query || undefined,
					limit: params.limit ?? 25,
				};
				if (conditions.length === 1) {
					body["filters"] = conditions[0];
				} else if (conditions.length > 1) {
					body["filters"] = { and: conditions };
				}
				if (params.project_id) body["project_id"] = params.project_id;

				items = await apiPost<{ results?: Array<Record<string, unknown>> }>(
					`/workspaces/${config().workspaceSlug}/work-items/advanced-search`,
					body,
					signal,
				).then((r) => (r.results ?? []) as Array<Record<string, unknown>>);
			} else {
				if (!params.project_id) {
					throw new Error("project_id is required when no filters are provided.");
				}
				items = await apiGetAll<Record<string, unknown>>(
					`/workspaces/${config().workspaceSlug}/projects/${params.project_id}/work-items/`,
					{ expand: "state" },
					signal,
				);
			}

			const lines = ["## Plane Work Items", ""];
			if (items.length === 0) {
				lines.push("_(no work items found)_");
			} else {
				lines.push(`**${items.length} item(s)**\n`);
				for (const item of items) {
					const id = item.id as string;
					const identifier = (item.sequence_id || item.project__identifier
						? `${item.project__identifier || "?"}-${item.sequence_id}`
						: null) as string | null;
					const name = item.name as string;
					const state = item.state_detail || item.state;
					const stateName = state?.name as string | undefined;
					const priority = item.priority as string | undefined;
					const assignees = (item.assignee_details || item.assignees || []) as Array<{
						display_name?: string;
						first_name?: string;
					}>;
					const assigneeNames = assignees
						.map((a) => a.display_name || a.first_name || "?")
						.join(", ");

					const parts: string[] = [];
					if (identifier) parts.push(`**${identifier}**`);
					parts.push(`\`${(id as string).slice(0, 8)}…\``);
					parts.push(name);
					if (priority && priority !== "none") parts.push(fmtPriority(priority));
					if (stateName) parts.push(`[${stateName}]`);
					if (assigneeNames) parts.push(`👤 ${assigneeNames}`);

					lines.push(`- ${parts.join("  ")}`);
				}
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: items.length, items },
			};
		},
	});

	// ── plane_get_work_item ─────────────────────────────────────────────
	pi.registerTool({
		name: "plane_get_work_item",
		label: "Plane Get Work Item",
		description:
			"Retrieve a single Plane work item (WI) by UUID or by readable identifier " +
			"(e.g., 'ENG-42'). Resolves the project automatically from the identifier " +
			"prefix.",
		promptSnippet:
			"Get a Plane work item (WI) by UUID or readable identifier (ENG-42)",
		promptGuidelines: [
			"Use plane_get_work_item to look up a specific work item (WI) by its UUID or human-readable ID (ENG-42).",
			"When looking up by identifier, provide the project_identifier (e.g. 'ENG') and the sequence number separately.",
		],
		parameters: Type.Object({
			work_item_id: Type.Optional(
				Type.String({ description: "UUID of the work item (required if not using identifier lookup)." }),
			),
			project_id: Type.Optional(
				Type.String({ description: "UUID of the project (required for UUID lookup)." }),
			),
			project_identifier: Type.Optional(
				Type.String({ description: "Project identifier prefix, e.g. 'ENG'. Use with issue_identifier." }),
			),
			issue_identifier: Type.Optional(
				Type.Integer({ description: "Issue sequence number, e.g. 42. Use with project_identifier." }),
			),
		}),
		async execute(
			_toolCallId: string,
			params: {
				work_item_id?: string;
				project_id?: string;
				project_identifier?: string;
				issue_identifier?: number;
			},
			signal?: AbortSignal,
		) {
			let item: Record<string, unknown>;
			let projectId = params.project_id;

			if (params.project_identifier && params.issue_identifier != null) {
				// Resolve readable project identifier (e.g. ENG) to project UUID first.
				const projects = await apiGetAll<{
					id: string;
					identifier: string;
					name: string;
				}>(`/workspaces/${config().workspaceSlug}/projects/`, {}, signal);
				const project = projects.find(
					(p) => p.identifier.toLowerCase() === params.project_identifier!.toLowerCase(),
				);
				if (!project) {
					throw new Error(`Plane project not found for identifier: ${params.project_identifier}`);
				}
				projectId = project.id;

				// Search narrows the page set; sequence_id filter selects the exact WI number.
				const candidates = await apiGetAll<Record<string, unknown>>(
					`/workspaces/${config().workspaceSlug}/projects/${projectId}/work-items/`,
					{ search: String(params.issue_identifier), expand: "state,assignees,labels" },
					signal,
				);
				const matches = candidates.filter(
					(candidate) => Number(candidate.sequence_id) === params.issue_identifier,
				);
				if (matches.length === 0) {
					throw new Error(`Plane work item not found: ${project.identifier}-${params.issue_identifier}`);
				}
				if (matches.length > 1) {
					throw new Error(`Multiple Plane work items matched: ${project.identifier}-${params.issue_identifier}`);
				}
				item = matches[0];
				item.project__identifier ??= project.identifier;
			} else if (params.work_item_id && projectId) {
				// Look up by UUID
				item = await apiGet<Record<string, unknown>>(
					`/workspaces/${config().workspaceSlug}/projects/${projectId}/work-items/${params.work_item_id}/`,
					{ expand: "state,assignees,labels" },
					signal,
				);
			} else {
				throw new Error(
					"Provide either (work_item_id + project_id) or (project_identifier + issue_identifier).",
				);
			}

			const name = item.name as string;
			const desc = truncate((item.description_html || item.description_stripped) as string, 500);
			const state = (item.state_detail || item.state) as Record<string, unknown> | undefined;
			const priority = item.priority as string | undefined;
			const assignees = (item.assignee_details || item.assignees || []) as Array<Record<string, unknown>>;

			const lines = [
				"## Plane Work Item",
				"",
				`**Name:** ${name}`,
				`**ID:** \`${item.id}\``,
			];
			if (item.sequence_id != null)
				lines.push(`**Identifier:** ${item.project__identifier || "?"}-${item.sequence_id}`);
			if (priority) lines.push(`**Priority:** ${fmtPriority(priority)}`);
			if (state?.name) lines.push(`**State:** ${state.name} (${state.group || "?"})`);
			if (assignees.length) {
				lines.push(`**Assignees:** ${assignees.map((a) => a.display_name || a.first_name || "?").join(", ")}`);
			}
			if (item.start_date) lines.push(`**Start:** ${fmtDate(item.start_date as string)}`);
			if (item.target_date) lines.push(`**Due:** ${fmtDate(item.target_date as string)}`);
			if (desc) {
				lines.push("");
				lines.push("**Description:**");
				lines.push(desc);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { item },
			};
		},
	});

	// ── plane_create_work_item ──────────────────────────────────────────
	pi.registerTool({
		name: "plane_create_work_item",
		label: "Plane Create Work Item",
		description:
			"Create a new work item (WI) (issue, task, bug, etc.) in a Plane project.",
		promptSnippet:
			"Create a Plane work item (WI) (name, priority, state, assignee, labels)",
		promptGuidelines: [
			"Use plane_create_work_item to create work items (WI) from TODOs, bug reports, or feature requests.",
			"To resolve assignee UUIDs, use plane_members. For state UUIDs, use plane_states. For label UUIDs, use plane_labels.",
			"The name is the only required field; all others are optional.",
		],
		parameters: Type.Object({
			project_id: Type.String({ description: "UUID of the target project." }),
			name: Type.String({ description: "Work item title (required)." }),
			description_html: Type.Optional(
				Type.String({ description: "HTML description body." }),
			),
			priority: Type.Optional(PriorityEnum),
			state_id: Type.Optional(
				Type.String({ description: "UUID of the initial state. Use plane_states to discover." }),
			),
			assignee_ids: Type.Optional(
				Type.Array(Type.String(), { description: "UUIDs of assigned members." }),
			),
			label_ids: Type.Optional(
				Type.Array(Type.String(), { description: "UUIDs of labels to attach." }),
			),
			type_id: Type.Optional(
				Type.String({ description: "UUID of the work item type (Bug, Feature, etc.)." }),
			),
			parent_id: Type.Optional(
				Type.String({ description: "UUID of the parent work item (for sub-issues)." }),
			),
			start_date: Type.Optional(
				Type.String({ description: "Start date as YYYY-MM-DD." }),
			),
			target_date: Type.Optional(
				Type.String({ description: "Due date as YYYY-MM-DD." }),
			),
		}),
		async execute(
			_toolCallId: string,
			params: Record<string, unknown>,
			signal?: AbortSignal,
		) {
			const body: Record<string, unknown> = { name: params.name };
			if (params.description_html) body["description_html"] = params.description_html;
			if (params.priority) body["priority"] = params.priority;
			if (params.state_id) body["state"] = params.state_id;
			if (params.assignee_ids) body["assignees"] = params.assignee_ids;
			if (params.label_ids) body["labels"] = params.label_ids;
			if (params.type_id) body["type_id"] = params.type_id;
			if (params.parent_id) body["parent"] = params.parent_id;
			if (params.start_date) body["start_date"] = params.start_date;
			if (params.target_date) body["target_date"] = params.target_date;

			const item = await apiPost<Record<string, unknown>>(
				`/workspaces/${config().workspaceSlug}/projects/${params.project_id}/work-items/`,
				body,
				signal,
			);

			// Fetch project to resolve its identifier for the readable slug
			let projectIdentifier: string | null = null;
			try {
				const project = await apiGet<{ identifier: string }>(
					`/workspaces/${config().workspaceSlug}/projects/${params.project_id}/`,
					{},
					signal,
				);
				projectIdentifier = project.identifier;
			} catch {
				projectIdentifier = (item.project__identifier as string) || null;
			}

			const readable = (projectIdentifier && item.sequence_id)
				? `${projectIdentifier}-${item.sequence_id}`
				: null;

			return {
				content: [
					{
						type: "text",
						text: [
							"## Plane Work Item Created",
							"",
							readable ? `**${readable}** — ${item.name}` : `**${item.name}**`,
							`**UUID:** \`${item.id}\``,
						].join("\n"),
					},
				],
				details: { item, readable_id: readable },
			};
		},
	});

	// ── plane_update_work_item ──────────────────────────────────────────
	pi.registerTool({
		name: "plane_update_work_item",
		label: "Plane Update Work Item",
		description:
			"Update fields on a Plane work item (WI). Only the fields you provide " +
			"will be changed; all other fields are left as-is. " +
			"Use this to change state, assignee, priority, labels, dates, etc.",
		promptSnippet:
			"Update a Plane work item (WI) (state, priority, assignee, dates, etc.)",
		promptGuidelines: [
			"Use plane_update_work_item to change a work item's (WI) state, priority, assignee, labels, or other fields.",
			"Only the fields you pass are updated. Omitted fields are left unchanged.",
			"To find valid state UUIDs, call plane_states. For label UUIDs, call plane_labels.",
		],
		parameters: Type.Object({
			project_id: Type.String({ description: "UUID of the project." }),
			work_item_id: Type.String({ description: "UUID of the work item to update." }),
			name: Type.Optional(Type.String({ description: "New title." })),
			description_html: Type.Optional(Type.String({ description: "New HTML description." })),
			priority: Type.Optional(PriorityEnum),
			state_id: Type.Optional(
				Type.String({ description: "UUID of the new state." }),
			),
			assignee_ids: Type.Optional(
				Type.Array(Type.String(), { description: "Replacement list of assignee UUIDs." }),
			),
			label_ids: Type.Optional(
				Type.Array(Type.String(), { description: "Replacement list of label UUIDs." }),
			),
			type_id: Type.Optional(
				Type.String({ description: "UUID of the new work item type." }),
			),
			parent_id: Type.Optional(
				Type.String({ description: "UUID of the new parent work item." }),
			),
			start_date: Type.Optional(
				Type.String({ description: "New start date as YYYY-MM-DD." }),
			),
			target_date: Type.Optional(
				Type.String({ description: "New due date as YYYY-MM-DD." }),
			),
		}),
		async execute(
			_toolCallId: string,
			params: Record<string, unknown>,
			signal?: AbortSignal,
		) {
			const body: Record<string, unknown> = {};
			if (params.name !== undefined) body["name"] = params.name;
			if (params.description_html !== undefined) body["description_html"] = params.description_html;
			if (params.priority !== undefined) body["priority"] = params.priority;
			if (params.state_id !== undefined) body["state"] = params.state_id;
			if (params.assignee_ids !== undefined) body["assignees"] = params.assignee_ids;
			if (params.label_ids !== undefined) body["labels"] = params.label_ids;
			if (params.type_id !== undefined) body["type_id"] = params.type_id;
			if (params.parent_id !== undefined) body["parent"] = params.parent_id;
			if (params.start_date !== undefined) body["start_date"] = params.start_date;
			if (params.target_date !== undefined) body["target_date"] = params.target_date;

			if (Object.keys(body).length === 0) {
				throw new Error("At least one field to update must be provided.");
			}

			const item = await apiPatch<Record<string, unknown>>(
				`/workspaces/${config().workspaceSlug}/projects/${params.project_id}/work-items/${params.work_item_id}/`,
				body,
				signal,
			);

			const changed = Object.keys(body).join(", ");
			return {
				content: [
					{
						type: "text",
						text: [
							"## Plane Work Item Updated",
							"",
							`**${item.name}** (\`${item.id}\`)`,
							`**Changed:** ${changed}`,
						].join("\n"),
					},
				],
				details: { item, changedFields: Object.keys(body) },
			};
		},
	});

	// ── plane_states ────────────────────────────────────────────────────
	pi.registerTool({
		name: "plane_states",
		label: "Plane States",
		description:
			"List all workflow states for a Plane project. Each state has a UUID, " +
			"name, color, and group (backlog, unstarted, started, completed, cancelled). " +
			"Use the state UUIDs with plane_create_work_item and plane_update_work_item.",
		promptSnippet:
			"List workflow states for a Plane project (UUID, name, group)",
		promptGuidelines: [
			"Use plane_states to discover valid state UUIDs before creating or updating work items.",
		],
		parameters: ProjectIdParam,
		async execute(
			_toolCallId: string,
			params: { project_id: string },
			signal?: AbortSignal,
		) {
			const states = await apiGetAll<{
				id: string;
				name: string;
				color: string;
				group: string;
			}>(`/workspaces/${config().workspaceSlug}/projects/${params.project_id}/states/`, {}, signal);

			const lines = ["## Plane States", ""];
			for (const s of states) {
				lines.push(`- \`${s.id}\` — **${s.name}** (${s.group}) ${s.color}`);
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: states.length, states },
			};
		},
	});

	// ── plane_labels ────────────────────────────────────────────────────
	pi.registerTool({
		name: "plane_labels",
		label: "Plane Labels",
		description:
			"List all labels for a Plane project. Use label UUIDs with " +
			"plane_create_work_item and plane_update_work_item.",
		promptSnippet:
			"List labels for a Plane project (UUID, name, color)",
		promptGuidelines: [
			"Use plane_labels to discover valid label UUIDs before creating or updating work items.",
		],
		parameters: ProjectIdParam,
		async execute(
			_toolCallId: string,
			params: { project_id: string },
			signal?: AbortSignal,
		) {
			const labels = await apiGetAll<{
				id: string;
				name: string;
				color: string;
			}>(`/workspaces/${config().workspaceSlug}/projects/${params.project_id}/labels/`, {}, signal);

			const lines = ["## Plane Labels", ""];
			if (labels.length === 0) {
				lines.push("_(no labels defined)_");
			} else {
				for (const l of labels) {
					lines.push(`- \`${l.id}\` — **${l.name}** ${l.color || ""}`);
				}
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: labels.length, labels },
			};
		},
	});

	// ── plane_create_label ──────────────────────────────────────────────
	pi.registerTool({
		name: "plane_create_label",
		label: "Plane Create Label",
		description:
			"Create a new label in a Plane project.",
		promptSnippet:
			"Create a new label in a Plane project (name, color)",
		promptGuidelines: [
			"Use plane_create_label to create labels before applying them to work items.",
			"Color should be a hex color code (e.g. '#ff0000').",
		],
		parameters: Type.Object({
			project_id: Type.String({ description: "UUID of the project." }),
			name: Type.String({ description: "Label name." }),
			color: Type.Optional(Type.String({ description: "Hex color code (e.g. '#ff0000')." })),
			description: Type.Optional(Type.String({ description: "Label description." })),
		}),
		async execute(
			_toolCallId: string,
			params: { project_id: string; name: string; color?: string; description?: string },
			signal?: AbortSignal,
		) {
			const body: Record<string, unknown> = { name: params.name };
			if (params.color) body["color"] = params.color;
			if (params.description) body["description"] = params.description;

			const label = await apiPost<Record<string, unknown>>(
				`/workspaces/${config().workspaceSlug}/projects/${params.project_id}/labels/`,
				body,
				signal,
			);

			return {
				content: [
					{
						type: "text",
						text: [
							"## Plane Label Created",
							"",
							`**${label.name}**  ${label.color || ""}`,
							`**UUID:** \`${label.id}\``,
						].join("\n"),
					},
				],
				details: { label },
			};
		},
	});

	// ── plane_update_label ──────────────────────────────────────────────
	pi.registerTool({
		name: "plane_update_label",
		label: "Plane Update Label",
		description:
			"Update a label in a Plane project (name, color, description).",
		promptSnippet:
			"Update a Plane label (name, color)",
		promptGuidelines: [
			"Use plane_update_label to rename, recolor, or update a label's description.",
		],
		parameters: Type.Object({
			project_id: Type.String({ description: "UUID of the project." }),
			label_id: Type.String({ description: "UUID of the label to update." }),
			name: Type.Optional(Type.String({ description: "New label name." })),
			color: Type.Optional(Type.String({ description: "New hex color code." })),
			description: Type.Optional(Type.String({ description: "New description." })),
		}),
		async execute(
			_toolCallId: string,
			params: { project_id: string; label_id: string; name?: string; color?: string; description?: string },
			signal?: AbortSignal,
		) {
			const body: Record<string, unknown> = {};
			if (params.name !== undefined) body["name"] = params.name;
			if (params.color !== undefined) body["color"] = params.color;
			if (params.description !== undefined) body["description"] = params.description;

			if (Object.keys(body).length === 0) {
				throw new Error("At least one field to update must be provided.");
			}

			const label = await apiPatch<Record<string, unknown>>(
				`/workspaces/${config().workspaceSlug}/projects/${params.project_id}/labels/${params.label_id}/`,
				body,
				signal,
			);

			return {
				content: [
					{
						type: "text",
						text: [
							"## Plane Label Updated",
							"",
							`**${label.name}**  ${label.color || ""}`,
							`**UUID:** \`${label.id}\``,
						].join("\n"),
					},
				],
				details: { label },
			};
		},
	});

	// ── plane_delete_label ──────────────────────────────────────────────
	pi.registerTool({
		name: "plane_delete_label",
		label: "Plane Delete Label",
		description:
			"Delete a label from a Plane project by UUID.",
		promptSnippet:
			"Delete a Plane label by UUID",
		promptGuidelines: [
			"Use plane_delete_label to remove a label from a project.",
			"This cannot be undone; labels removed from work items will be unset.",
		],
		parameters: Type.Object({
			project_id: Type.String({ description: "UUID of the project." }),
			label_id: Type.String({ description: "UUID of the label to delete." }),
		}),
		async execute(
			_toolCallId: string,
			params: { project_id: string; label_id: string },
			signal?: AbortSignal,
		) {
			await apiDelete(
				`/workspaces/${config().workspaceSlug}/projects/${params.project_id}/labels/${params.label_id}/`,
				signal,
			);

			return {
				content: [
					{
						type: "text",
						text: [
							"## Plane Label Deleted",
							"",
							`**UUID:** \`${params.label_id}\``,
						].join("\n"),
					},
				],
				details: { label_id: params.label_id },
			};
		},
	});

	// ── plane_cycles ────────────────────────────────────────────────────
	pi.registerTool({
		name: "plane_cycles",
		label: "Plane Cycles",
		description:
			"List all cycles (sprints) for a Plane project, including upcoming, " +
			"active, and completed cycles.",
		promptSnippet:
			"List cycles/sprints for a Plane project (UUID, name, dates, status)",
		promptGuidelines: [
			"Use plane_cycles to discover cycle UUIDs for filtering work items.",
		],
		parameters: ProjectIdParam,
		async execute(
			_toolCallId: string,
			params: { project_id: string },
			signal?: AbortSignal,
		) {
			const cycles = await apiGetAll<{
				id: string;
				name: string;
				start_date: string | null;
				end_date: string | null;
				status: string;
			}>(`/workspaces/${config().workspaceSlug}/projects/${params.project_id}/cycles/`, {}, signal);

			const lines = ["## Plane Cycles", ""];
			if (cycles.length === 0) {
				lines.push("_(no cycles defined)_");
			} else {
				for (const c of cycles) {
					const status = c.end_date && c.end_date < new Date().toISOString().slice(0, 10)
						? "✅ completed"
						: c.status || "active";
					lines.push(
						`- \`${c.id}\` — **${c.name}** (${status})  ${fmtDate(c.start_date)} → ${fmtDate(c.end_date)}`,
					);
				}
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: cycles.length, cycles },
			};
		},
	});

	// ── plane_modules ───────────────────────────────────────────────────
	pi.registerTool({
		name: "plane_modules",
		label: "Plane Modules",
		description:
			"List all modules (feature groupings) for a Plane project.",
		promptSnippet:
			"List modules for a Plane project (UUID, name, status, dates)",
		promptGuidelines: [
			"Use plane_modules to discover module UUIDs for filtering or organizing work items.",
		],
		parameters: ProjectIdParam,
		async execute(
			_toolCallId: string,
			params: { project_id: string },
			signal?: AbortSignal,
		) {
			const modules = await apiGetAll<{
				id: string;
				name: string;
				status: string;
				start_date: string | null;
				target_date: string | null;
			}>(`/workspaces/${config().workspaceSlug}/projects/${params.project_id}/modules/`, {}, signal);

			const lines = ["## Plane Modules", ""];
			if (modules.length === 0) {
				lines.push("_(no modules defined)_");
			} else {
				for (const m of modules) {
					lines.push(
						`- \`${m.id}\` — **${m.name}** (${m.status || "active"})  ${fmtDate(m.start_date)} → ${fmtDate(m.target_date)}`,
					);
				}
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: modules.length, modules },
			};
		},
	});

	// ── plane_create_comment ────────────────────────────────────────────
	pi.registerTool({
		name: "plane_create_comment",
		label: "Plane Create Comment",
		description:
			"Add a comment to a Plane work item (WI). Comments are stored as HTML.",
		promptSnippet:
			"Add a comment to a Plane work item (WI)",
		promptGuidelines: [
			"Use plane_create_comment to add notes, status updates, or commit references to a work item (WI).",
			"The comment content is HTML; plain text is automatically wrapped in <p> tags by Plane.",
		],
		parameters: Type.Object({
			project_id: Type.String({ description: "UUID of the project." }),
			work_item_id: Type.String({ description: "UUID of the work item." }),
			comment_html: Type.String({
				description:
					"Comment body as HTML, e.g. '<p>Fixed in commit abc123.</p>'.",
			}),
		}),
		async execute(
			_toolCallId: string,
			params: { project_id: string; work_item_id: string; comment_html: string },
			signal?: AbortSignal,
		) {
			const comment = await apiPost<Record<string, unknown>>(
				`/workspaces/${config().workspaceSlug}/projects/${params.project_id}/work-items/${params.work_item_id}/comments/`,
				{ comment_html: params.comment_html },
				signal,
			);

			return {
				content: [
					{
						type: "text",
						text: [
							"## Plane Comment Added",
							"",
							`**Work Item:** \`${params.work_item_id}\``,
							`**Comment ID:** \`${comment.id}\``,
						].join("\n"),
					},
				],
				details: { comment },
			};
		},
	});

	// ── plane_me ────────────────────────────────────────────────────────
	pi.registerTool({
		name: "plane_me",
		label: "Plane Me",
		description:
			"Return the profile of the currently authenticated Plane user. " +
			"Useful for resolving 'me' to a user UUID for assignee fields.",
		promptSnippet: "Get current Plane user profile (id, name, email)",
		promptGuidelines: [
			"Use plane_me to resolve the current user's UUID when creating or updating work items assigned to 'me'.",
		],
		parameters: Type.Object({}),
		async execute(
			_toolCallId: string,
			_params: Record<string, never>,
			signal?: AbortSignal,
		) {
			const user = await apiGet<{
				id: string;
				display_name: string;
				email: string;
			}>("/users/me/", {}, signal);

			return {
				content: [
					{
						type: "text",
						text: [
							"## Plane Current User",
							"",
							`**Name:** ${user.display_name}`,
							`**Email:** ${user.email}`,
							`**UUID:** \`${user.id}\``,
						].join("\n"),
					},
				],
				details: { user },
			};
		},
	});

	// ── plane_members ───────────────────────────────────────────────────
	pi.registerTool({
		name: "plane_members",
		label: "Plane Members",
		description:
			"List all members of the Plane workspace. Returns user UUIDs, names, " +
			"and emails — useful for resolving assignee IDs.",
		promptSnippet:
			"List Plane workspace members (UUID, name, email)",
		promptGuidelines: [
			"Use plane_members to discover member UUIDs for assignee fields in work item tools.",
		],
		parameters: Type.Object({}),
		async execute(
			_toolCallId: string,
			_params: Record<string, never>,
			signal?: AbortSignal,
		) {
			const members = await apiGetAll<{
				id: string;
				display_name: string;
				email: string;
			}>(`/workspaces/${config().workspaceSlug}/members/`, {}, signal);

			const lines = ["## Plane Workspace Members", ""];
			for (const m of members) {
				lines.push(`- \`${m.id}\` — **${m.display_name}** (${m.email})`);
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: members.length, members },
			};
		},
	});

	// ── plane_search_work_items ─────────────────────────────────────────
	pi.registerTool({
		name: "plane_search_work_items",
		label: "Plane Search Work Items",
		description:
			"Full-text search across all work items (WI) in the workspace. " +
			"Searches work item (WI) names and descriptions.",
		promptSnippet:
			"Search Plane work items (WI) by text query across the workspace",
		promptGuidelines: [
			"Use plane_search_work_items for broad workspace-wide text search (works on both Cloud and self-hosted).",
			"For filtered listing within a project, use plane_work_items with filters (Cloud only — self-hosted has a routing bug, plane#8822).",
		],
		parameters: Type.Object({
			query: Type.String({
				description: "Free-text search query (searches name and description).",
			}),
		}),
		async execute(
			_toolCallId: string,
			params: { query: string },
			signal?: AbortSignal,
		) {
			const result = await apiGet<{ issues?: Array<Record<string, unknown>> }>(
				`/workspaces/${config().workspaceSlug}/work-items/search`,
				{ search: params.query },
				signal,
			);
			const items = (result.issues ?? []) as Array<Record<string, unknown>>;

			const lines = [
				"## Plane Search Results",
				"",
				`**Query:** ${params.query}`,
				`**Results:** ${items.length}`,
				"",
			];
			if (items.length === 0) {
				lines.push("_(no results)_");
			} else {
				for (const item of items) {
					const id = item.id as string;
					const identifier = item.sequence_id
						? `${item.project__identifier || "?"}-${item.sequence_id}`
						: null;
					const name = item.name as string;
					const state = (item.state_detail || item.state) as Record<string, unknown> | undefined;
					const priority = item.priority as string | undefined;

					const parts: string[] = [];
					parts.push(identifier ? `**${identifier}**` : `\`${(id as string).slice(0, 8)}…\``);
					parts.push(name);
					if (priority && priority !== "none") parts.push(fmtPriority(priority));
					if (state?.name) parts.push(`[${state.name}]`);

					lines.push(`- ${parts.join("  ")}`);
				}
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { query: params.query, count: items.length, items },
			};
		},
	});
}

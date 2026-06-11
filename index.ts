/**
 * plan-graph — Dependency graph planning extension
 *
 * Models a plan as a Directed Acyclic Graph (DAG) mapped to work items.
 * Each node is a task (optionally backed by a Plane work item), and each edge
 * is a "blocks" dependency mirrored to Plane's native relations API.
 *
 * Includes the full Plane REST API tool suite (16 tools) registered via
 * registerPlaneTools() from ./plane.ts.
 *
 * ── Backend support ────────────────────────────────────────────────────────
 *
 * Plane is the current backend.  The architecture allows adding other backends
 * (Linear, GitHub Issues, etc.) by creating additional backend modules that
 * export a register*Tools(pi) function and typed API helpers matching the
 * Plane module's shape.
 *
 * ── Mathematical foundation ────────────────────────────────────────────────
 *
 * The "blocks" relation defines a strict partial order over work items.
 * Scheduling must respect the Hasse diagram of this poset.
 *
 * Kahn's topological sort (O(V+E)) produces a valid linear execution order by
 * iteratively removing nodes with in-degree 0.  If some nodes remain, the
 * graph contains a cycle — a deadlock that must be resolved.
 *
 * DFS cycle detection uses white/gray/black coloring.  A back edge from a
 * gray node to another gray node indicates a cycle.  The extension rejects
 * cyclic edges at insertion time, keeping the graph a valid DAG.
 *
 * The critical path is the longest dependency chain from any source to any sink —
 * computed via dynamic programming on the topological order: dist[v] = max(dist[v],
 * dist[u] + 1). This is the minimum number of sequential task steps; no amount
 * of parallelism can beat it. Tasks on the critical path have zero slack.
 *
 * The ready queue is the set of incomplete nodes whose predecessors are all
 * done — effectively nodes with in-degree 0 in the subgraph of incomplete
 * work.  This answers "what can we work on right now?"
 *
 * ── Plane integration ──────────────────────────────────────────────────────
 *
 * Edges are mirrored to Plane's native blocking/blocked_by relations via the
 * REST API, so Plane's Timeline layout shows connector lines between dependent
 * work items.  Syncing is bidirectional: existing Plane relations can be
 * imported into the graph, and graph edges are pushed to Plane.  Nodes
 * optionally auto-create Plane work items (with plane_create: true).
 *
 * ── Session persistence ────────────────────────────────────────────────────
 *
 * State is stored in each tool result's details field.  On session resume,
 * all plan_graph_* tool results are replayed in branch order to reconstruct
 * the graph.  This gives correct state at any point in the conversation tree,
 * the same pattern used by the todo extension.
 *
 * ── Architecture ───────────────────────────────────────────────────────────
 *
 *   plane.ts  — Plane REST API client + 16 Plane tools
 *   graph.ts  — Pure DAG algorithms, no side effects
 *   widget.ts — Custom TUI widget for /plan-graph
 *   index.ts  — (this file) Extension entry: 11 plan-graph tools + 1 command
 *
 * Tools (27 total):
 *   Plane (16): plane_projects, plane_work_items, plane_get_work_item,
 *     plane_create_work_item, plane_update_work_item, plane_states,
 *     plane_labels, plane_create_label, plane_update_label, plane_delete_label,
 *     plane_cycles, plane_modules, plane_create_comment, plane_me,
 *     plane_members, plane_search_work_items
 *   Plan-graph (11): plan_graph_init, plan_graph_add_task,
 *     plan_graph_add_dependency, plan_graph_sync, plan_graph_status,
 *     plan_graph_ready, plan_graph_critical_path, plan_graph_topo_sort,
 *     plan_graph_validate, plan_graph_update, plan_graph_export
 *
 * Commands:
 *   /plan-graph — interactive TUI widget
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { PlanGraphWidget } from "./widget.ts";
import {
	type PlanGraph,
	type PlanNode,
	criticalPath,
	findCycle,
	getNode,
	getReadyNodes,
	stats,
	topologicalLayers,
	topologicalSort,
	validate,
} from "./graph.ts";
import * as Plane from "./plane.ts";
import { registerPlaneTools } from "./plane.ts";

// ── State ──────────────────────────────────────────────────────────────────

interface GraphDetails {
	graph: PlanGraph;
}

let currentGraph: PlanGraph | null = null;

function serializeGraph(graph: PlanGraph): PlanGraph {
	return JSON.parse(JSON.stringify(graph)) as PlanGraph;
}

// ── State persistence (session replay) ─────────────────────────────────────

/**
 * Reconstruct graph state from all plan_graph_* tool results in the session.
 * Each tool that mutates the graph stores the full graph in its result details.
 * The last such result on the current branch is the current state.
 */
function reconstructState(ctx: ExtensionContext): void {
	currentGraph = null;

	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "message") continue;
		const msg = entry.message as {
			role?: string;
			toolName?: string;
			details?: GraphDetails;
		};
		if (msg.role !== "toolResult") continue;
		if (!msg.toolName?.startsWith("plan_graph")) continue;

		const details = msg.details as GraphDetails | undefined;
		if (details?.graph) {
			currentGraph = details.graph;
		}
	}
}

function resolveNodeRef(graph: PlanGraph, ref: string, label: string): PlanNode {
	const value = ref.trim();
	if (value.length < 4) {
		throw new Error(`${label} must be at least 4 characters to avoid ambiguous task IDs.`);
	}

	const exact = graph.nodes.filter((node) => node.id === value);
	const matches = exact.length > 0
		? exact
		: graph.nodes.filter((node) => node.id.startsWith(value));

	if (matches.length === 0) {
		throw new Error(`${label} not found: ${value.slice(0, 8)}…`);
	}
	if (matches.length > 1) {
		const options = matches
			.map((node) => `${node.id.slice(0, 8)}… (${node.name})`)
			.join(", ");
		throw new Error(`${label} is ambiguous: ${value}. Matches: ${options}`);
	}
	return matches[0];
}

// ── Extension entry point ──────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	// Register Plane backend tools (restores from existing plane extension)
	registerPlaneTools(pi);

	// Session hooks for graph state persistence
	pi.on("session_start", async (_event, ctx) => reconstructState(ctx));
	pi.on("session_tree", async (_event, ctx) => reconstructState(ctx));

	// ── plan_graph_init ─────────────────────────────────────────────────
	pi.registerTool({
		name: "plan_graph_init",
		label: "Plan Graph Init",
		description:
			"Initialize a new dependency graph plan for a Plane project. " +
			"All tasks added later will be nodes in this graph, and dependencies " +
			"will be edges. Replaces any existing graph in the current session.",
		promptSnippet:
			"Initialize a dependency graph plan for a Plane project (name, project_id)",
		promptGuidelines: [
			"Use plan_graph_init once at the start of planning to create a new dependency graph.",
			"The project_id must be a Plane project UUID (use plane_projects to discover).",
			"This replaces any existing graph in the current session.",
		],
		parameters: Type.Object({
			name: Type.String({ description: "Plan name (e.g. 'Q2 Feature Delivery')." }),
			project_id: Type.String({
				description: "UUID of the Plane project this plan maps to.",
			}),
		}),
		async execute(_tcid, params, _signal, _onUpdate, _ctx) {
			const graph: PlanGraph = {
				name: params.name,
				projectId: params.project_id,
				nodes: [],
				edges: [],
			};
			currentGraph = graph;

			return {
				content: [
					{
						type: "text",
						text: [
							"## Plan Graph Initialized",
							"",
							`**Plan:** ${params.name}`,
							`**Plane Project:** \`${params.project_id}\``,
							"",
							"Add tasks with `plan_graph_add_task` and dependencies with `plan_graph_add_dependency`.",
						].join("\n"),
					},
				],
				details: { graph: serializeGraph(graph) } satisfies GraphDetails,
			};
		},
	});

	// ── plan_graph_add_task ─────────────────────────────────────────────
	pi.registerTool({
		name: "plan_graph_add_task",
		label: "Plan Graph Add Task",
		description:
			"Add a task node to the dependency graph. " +
			"Optionally creates a corresponding Plane work item if plane_create is true. " +
			"Each task has a name, optional description, and optional assignee.",
		promptSnippet:
			"Add a task node to the plan dependency graph (name, plane_create, assignee)",
		promptGuidelines: [
			"Use plan_graph_add_task to add each task to the plan graph after initialization.",
			"Set plane_create: true to also create a real Plane work item for this task.",
		],
		parameters: Type.Object({
			name: Type.String({ description: "Task name." }),
			description: Type.Optional(Type.String({ description: "Task description." })),
			assignee: Type.Optional(Type.String({ description: "Assignee name (not UUID)." })),
			plane_create: Type.Optional(
				Type.Boolean({
					description: "If true, also create a real Plane work item for this task.",
					default: false,
				}),
			),
			plane_priority: Type.Optional(
				Type.Union([
					Type.Literal("urgent"),
					Type.Literal("high"),
					Type.Literal("medium"),
					Type.Literal("low"),
					Type.Literal("none"),
				]),
			),
		}),
		async execute(_tcid, params, signal, _onUpdate, _ctx) {
			if (!currentGraph) {
				throw new Error(
					"No plan graph exists. Use plan_graph_init first to create one.",
				);
			}

			const nodeId = crypto.randomUUID();
			const node: PlanNode = {
				id: nodeId,
				name: params.name,
				description: params.description,
				state: "pending",
				assignee: params.assignee,
			};

			// Optionally create a real Plane work item
			let planeInfo: { id?: string; identifier?: string } = {};
			if (params.plane_create) {
				try {
					const wi = await Plane.createWorkItem(
						currentGraph.projectId,
						params.name,
						params.description,
						params.plane_priority ?? undefined,
						signal,
					);
					node.planeWorkItemId = wi.id;
					if (wi.sequence_id != null && wi.project__identifier) {
						node.planeIdentifier = `${wi.project__identifier}-${wi.sequence_id}`;
					}
					planeInfo = { id: wi.id, identifier: node.planeIdentifier };
				} catch (err) {
					// Plane creation is best-effort; don't block the plan-graph
					node.planeWorkItemId = undefined;
					node.planeIdentifier = undefined;
					planeInfo = {};
					const msg = err instanceof Error ? err.message : String(err);
					console.error(`[plan-graph] Failed to create Plane work item: ${msg}`);
				}
			}

			currentGraph = {
				...currentGraph,
				nodes: [...currentGraph.nodes, node],
			};

			const lines = [
				"## Task Added",
				"",
				`**Task:** ${node.name}`,
				`**ID:** \`${node.id.slice(0, 8)}…\``,
			];
			if (node.assignee) lines.push(`**Assignee:** ${node.assignee}`);
			if (planeInfo.identifier) lines.push(`**Plane:** ${planeInfo.identifier}`);
			else if (planeInfo.id) lines.push(`**Plane:** \`${planeInfo.id.slice(0, 8)}…\``);

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { graph: serializeGraph(currentGraph) } satisfies GraphDetails,
			};
		},
	});

	// ── plan_graph_add_dependency ───────────────────────────────────────
	pi.registerTool({
		name: "plan_graph_add_dependency",
		label: "Plan Graph Add Dependency",
		description:
			"Add a blocking dependency between two tasks. " +
			"The 'from' task blocks the 'to' task — 'to' cannot start until 'from' is done. " +
			"Also creates a 'blocking' relation in Plane if both tasks have linked work items. " +
			"Cycles are rejected.",
		promptSnippet:
			"Add a blocking dependency between two tasks (from blocks to)",
		promptGuidelines: [
			"Use plan_graph_add_dependency to link tasks: the 'from' task must complete before the 'to' task can start.",
			"Run plan_graph_validate after adding multiple dependencies to check for cycles.",
			"Dependencies are mirrored to Plane's native 'blocking' relations if both tasks have linked work items.",
		],
		parameters: Type.Object({
			from: Type.String({
				description:
					"UUID of the blocking task (the one that must finish first). Use the id prefix shown in plan_graph_status.",
			}),
			to: Type.String({
				description:
					"UUID of the blocked task (the one that depends on 'from').",
			}),
		}),
		async execute(_tcid, params, signal, _onUpdate, _ctx) {
			if (!currentGraph) {
				throw new Error(
					"No plan graph exists. Use plan_graph_init first.",
				);
			}

			const fromNode = resolveNodeRef(currentGraph, params.from, "Blocking task");
			const toNode = resolveNodeRef(currentGraph, params.to, "Blocked task");

			// Check for self-loop after resolving prefixes to full task IDs.
			if (fromNode.id === toNode.id) {
				throw new Error("A task cannot depend on itself.");
			}

			// Check for duplicate edge after resolving prefixes to full task IDs.
			const exists = currentGraph.edges.some(
				(e) => e.from === fromNode.id && e.to === toNode.id,
			);
			if (exists) {
				throw new Error(
					`Dependency already exists: ${fromNode.name} → ${toNode.name}`,
				);
			}

			// Check for cycles
			const tempGraph: PlanGraph = {
				...currentGraph,
				edges: [...currentGraph.edges, { from: fromNode.id, to: toNode.id }],
			};
			const cycle = findCycle(tempGraph);
			if (cycle) {
				const names = cycle
					.map((id) => getNode(tempGraph, id)?.name ?? id.slice(0, 8) + "…")
					.join(" → ");
				throw new Error(
					`Adding this dependency would create a cycle: ${names} → ${names.split(" → ")[0]}. ` +
						"Dependency graphs must be acyclic (DAG).",
				);
			}

			currentGraph = tempGraph;
			// Update toNode state to "blocked" if it was "pending"
			if (toNode.state === "pending") {
				toNode.state = "blocked";
			}

			// Mirror to Plane if both nodes have linked work items
			let planeResult = "";
			if (fromNode.planeWorkItemId && toNode.planeWorkItemId) {
				try {
					await Plane.createBlockingRelations(
						currentGraph.projectId,
						fromNode.planeWorkItemId,
						[toNode.planeWorkItemId],
						signal,
					);
					planeResult = "\n**Plane relation:** created `blocking` relation.";
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					planeResult = `\n**Plane warning:** failed to create relation: ${msg}`;
				}
			}

			return {
				content: [
					{
						type: "text",
						text: [
							"## Dependency Added",
							"",
							`**${fromNode.name}** → blocks → **${toNode.name}**`,
							planeResult,
						].join("\n"),
					},
				],
				details: { graph: serializeGraph(currentGraph) } satisfies GraphDetails,
			};
		},
	});

	// ── plan_graph_sync ─────────────────────────────────────────────────
	pi.registerTool({
		name: "plan_graph_sync",
		label: "Plan Graph Sync",
		description:
			"Pull existing Plane work items and their blocking relations into the graph. " +
			"Existing graph nodes with matching planeWorkItemIds are updated; " +
			"new Plane work items are added as nodes. Relations become edges.",
		promptSnippet:
			"Sync graph state with Plane work items and their blocking relations",
		promptGuidelines: [
			"Use plan_graph_sync to import an existing Plane project's work items into the dependency graph.",
			"This is additive — existing graph nodes are updated, new Plane items are added.",
			"Only 'blocking' / 'blocked_by' relations are imported as edges.",
		],
		parameters: Type.Object({}),
		async execute(_tcid, _params, signal, _onUpdate, _ctx) {
			if (!currentGraph) {
				throw new Error("No plan graph exists. Use plan_graph_init first.");
			}

			try {
				const workItems = await Plane.getProjectWorkItems(
					currentGraph.projectId,
					signal,
				);

				// Build maps
				const existingByPlaneId = new Map<string, PlanNode>();
				for (const node of currentGraph.nodes) {
					if (node.planeWorkItemId) {
						existingByPlaneId.set(node.planeWorkItemId, node);
					}
				}

				const allPlaneIds = new Map<
					string,
					{ id: string; name: string; seq?: number; prefix?: string }
				>();
				for (const wi of workItems) {
					allPlaneIds.set(wi.id, {
						id: wi.id,
						name: wi.name,
						seq: wi.sequence_id,
						prefix: wi.project__identifier,
					});
				}

				// Fetch relations for each work item
				const blockingMap = new Map<string, string[]>(); // from → [to...]
				for (const [id] of allPlaneIds) {
					try {
						const rels = await Plane.getRelations(
							currentGraph.projectId,
							id,
							signal,
						);
						if (rels.blocking.length > 0) {
							blockingMap.set(id, rels.blocking);
						}
					} catch {
						// Skip items we can't read relations for
					}
				}

				let addedNodes = 0;
				let updatedNodes = 0;
				let addedEdges = 0;

				// Add new nodes for Plane items not in graph
				for (const [pid, info] of allPlaneIds) {
					if (!existingByPlaneId.has(pid)) {
						const node: PlanNode = {
							id: crypto.randomUUID(),
							name: info.name,
							state: "pending",
							planeWorkItemId: pid,
							planeIdentifier:
								info.seq != null && info.prefix
									? `${info.prefix}-${info.seq}`
									: undefined,
						};
						currentGraph = {
							...currentGraph,
							nodes: [...currentGraph.nodes, node],
						};
						existingByPlaneId.set(pid, node);
						addedNodes++;
					} else {
						updatedNodes++;
					}
				}

				// Add edges from blocking relations
				const existingEdgeKeys = new Set(
					currentGraph.edges.map((e) => `${e.from}→${e.to}`),
				);
				for (const [fromPlaneId, toIds] of blockingMap) {
					const fromNode = existingByPlaneId.get(fromPlaneId);
					if (!fromNode) continue;

					for (const toPlaneId of toIds) {
						const toNode = existingByPlaneId.get(toPlaneId);
						if (!toNode) continue;

						const key = `${fromNode.id}→${toNode.id}`;
						if (!existingEdgeKeys.has(key)) {
							currentGraph = {
								...currentGraph,
								edges: [
									...currentGraph.edges,
									{ from: fromNode.id, to: toNode.id },
								],
							};
							existingEdgeKeys.add(key);
							addedEdges++;
						}
					}
				}

				return {
					content: [
						{
							type: "text",
							text: [
								"## Graph Synced with Plane",
								"",
								`**Work items found:** ${workItems.length}`,
								`**Nodes added:** ${addedNodes}`,
								`**Nodes updated:** ${updatedNodes}`,
								`**Edges added:** ${addedEdges}`,
							].join("\n"),
						},
					],
					details: { graph: serializeGraph(currentGraph) } satisfies GraphDetails,
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(`Sync failed: ${msg}`);
			}
		},
	});

	// ── plan_graph_status ───────────────────────────────────────────────
	pi.registerTool({
		name: "plan_graph_status",
		label: "Plan Graph Status",
		description:
			"Show the full dependency graph overview: stats, topological layers, " +
			"ready tasks, critical path, and validation warnings.",
		promptSnippet:
			"Show full plan graph overview with stats, layers, ready tasks, and critical path",
		promptGuidelines: [
			"Use plan_graph_status to get a complete overview of the plan graph state.",
			"This shows all you need to understand what's ready to work on and what's blocking progress.",
		],
		parameters: Type.Object({}),
		async execute(_tcid, _params, _signal, _onUpdate, _ctx) {
			if (!currentGraph) {
				return {
					content: [
						{
							type: "text",
							text: "No plan graph exists. Use `plan_graph_init` to create one.",
						},
					],
					details: { graph: null } satisfies GraphDetails,
				};
			}

			const st = stats(currentGraph);
			const ready = getReadyNodes(currentGraph);
			const cp = criticalPath(currentGraph);
			const layers = topologicalLayers(currentGraph);
			const topo = topologicalSort(currentGraph);
			const validation = validate(currentGraph);

			const lines: string[] = [
				"## Plan Graph Status",
				"",
				`**Plan:** ${currentGraph.name}`,
				`**Project:** \`${currentGraph.projectId}\``,
				"",
				`**Nodes:** ${st.nodeCount} | **Edges:** ${st.edgeCount}`,
				`**Done:** ${st.doneCount} | **In Progress:** ${st.inProgressCount} | **Pending:** ${st.pendingCount}`,
				`**Ready:** ${st.readyCount} | **Total:** ${st.nodeCount} tasks`,
			];

			if (st.isCyclic) {
				lines.push("", "⚠️ **GRAPH HAS CYCLES** — not a valid DAG.");
			}

			// Topological layers
			if (layers.length > 0) {
				lines.push("", "### Topological Layers");
				for (const layer of layers) {
					const label = layer.layer === 0 ? " (Ready)" : "";
					lines.push(`**Layer ${layer.layer}${label}:**`);
					for (const nodeId of layer.nodeIds) {
						const node = getNode(currentGraph, nodeId);
						if (!node) continue;
						const icon =
							node.state === "done"
								? "✓"
								: node.state === "in_progress"
									? "▶"
									: node.state === "blocked"
										? "🔒"
										: "☐";
						const cpMark = cp?.path.includes(nodeId) ? " ★" : "";
						const planeRef = node.planeIdentifier
							? ` (${node.planeIdentifier})`
							: "";
						lines.push(
							`  ${icon} \`${node.id.slice(0, 8)}…\` ${node.name}${planeRef}${cpMark}`,
						);
					}
				}
			}

			// Ready tasks
			if (ready.length > 0) {
				lines.push("", "### Ready to Start");
				for (const n of ready) {
					lines.push(`  ☐ ${n.name}`);
				}
			} else if (!st.isCyclic && st.pendingCount > 0) {
				lines.push("", "### Ready to Start");
				lines.push("  _(all pending tasks are blocked)_");
			}

			// Critical path
			if (cp) {
				const cpNames = cp.path
					.map((id) => getNode(currentGraph, id)?.name ?? id.slice(0, 8) + "…")
					.join(" → ");
				lines.push("", `**Critical Path:** ${cpNames}  **(${cp.length} tasks)**`);
			}

			// Validation warnings
			if (validation.warnings.length > 0) {
				lines.push("", "### Warnings");
				for (const w of validation.warnings) {
					lines.push(`  ⚠ ${w}`);
				}
			}
			if (validation.errors.length > 0) {
				lines.push("", "### Errors");
				for (const e of validation.errors) {
					lines.push(`  ❌ ${e}`);
				}
			}

			// Topological order
			if (!topo.cyclic && topo.order.length > 0) {
				const orderNames = topo.order
					.map((id) => getNode(currentGraph!, id)?.name ?? id.slice(0, 8) + "…")
					.join(" → ");
				lines.push("", `**Valid order:** ${orderNames}`);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { graph: serializeGraph(currentGraph) } satisfies GraphDetails,
			};
		},
	});

	// ── plan_graph_ready ────────────────────────────────────────────────
	pi.registerTool({
		name: "plan_graph_ready",
		label: "Plan Graph Ready",
		description:
			"List all tasks that are currently unblocked and ready to start. " +
			"Ready tasks have all their dependencies completed. " +
			"In a valid DAG, at least one task is always ready unless all tasks are done.",
		promptSnippet:
			"List unblocked tasks ready to start (in-degree 0 among incomplete nodes)",
		promptGuidelines: [
			"Use plan_graph_ready to find what to work on next.",
			"Only tasks in 'pending' or 'blocked' state whose predecessors are all 'done' are shown.",
		],
		parameters: Type.Object({}),
		async execute(_tcid, _params, _signal, _onUpdate, _ctx) {
			if (!currentGraph) {
				return {
					content: [
						{
							type: "text",
							text: "No plan graph exists.",
						},
					],
					details: { graph: null } satisfies GraphDetails,
				};
			}

			const ready = getReadyNodes(currentGraph);

			if (ready.length === 0) {
				const allDone = currentGraph.nodes.every((n) => n.state === "done");
				const blocked = currentGraph.nodes.filter(
					(n) => n.state === "pending" || n.state === "blocked",
				);
				const msg = allDone
					? "All tasks are done. 🎉"
					: blocked.length > 0
						? "No unblocked tasks. All pending tasks have unfinished dependencies."
						: "No pending tasks.";

				return {
					content: [{ type: "text", text: msg }],
					details: { graph: serializeGraph(currentGraph) } satisfies GraphDetails,
				};
			}

			const lines = ["## Ready Tasks", ""];
			for (const node of ready) {
				const planeRef = node.planeIdentifier
					? ` (${node.planeIdentifier})`
					: "";
				lines.push(
					`- **${node.name}**${planeRef}${node.assignee ? ` 👤 ${node.assignee}` : ""}`,
				);
				lines.push(`  id: \`${node.id.slice(0, 8)}…\``);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { graph: serializeGraph(currentGraph) } satisfies GraphDetails,
			};
		},
	});

	// ── plan_graph_critical_path ────────────────────────────────────────
	pi.registerTool({
		name: "plan_graph_critical_path",
		label: "Plan Graph Critical Path",
		description:
			"Compute the critical path of the dependency graph. " +
			"The critical path is the longest chain of dependent tasks — " +
			"no amount of parallelism can complete the project faster than this path. " +
			"Uses dependency length (node count) as the path weight.",
		promptSnippet:
			"Compute the critical path (longest dependency chain in the DAG)",
		promptGuidelines: [
			"Use plan_graph_critical_path to identify the bottleneck chain.",
			"The critical path determines the minimum possible project duration.",
			"Tasks on the critical path have zero slack — any delay there delays the whole project.",
		],
		parameters: Type.Object({}),
		async execute(_tcid, _params, _signal, _onUpdate, _ctx) {
			if (!currentGraph) {
				throw new Error("No plan graph exists.");
			}

			const cp = criticalPath(currentGraph);
			if (!cp) {
				return {
					content: [
						{
							type: "text",
							text: "Cannot compute critical path: the graph contains cycles.",
						},
					],
					details: { graph: serializeGraph(currentGraph) } satisfies GraphDetails,
				};
			}

			const lines = ["## Critical Path", ""];
			for (let i = 0; i < cp.path.length; i++) {
				const node = getNode(currentGraph, cp.path[i]);
				if (!node) continue;
				const arrow = i < cp.path.length - 1 ? "  ↓" : "";
				lines.push(
					`${i + 1}. **${node.name}**${node.assignee ? ` 👤 ${node.assignee}` : ""}${arrow}`,
				);
			}
			lines.push("", `**Critical path length:** ${cp.length} tasks`);
			lines.push(
				"",
				"_This is the minimum project duration. No amount of parallelism can beat this path._",
			);

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { graph: serializeGraph(currentGraph) } satisfies GraphDetails,
			};
		},
	});

	// ── plan_graph_topo_sort ────────────────────────────────────────────
	pi.registerTool({
		name: "plan_graph_topo_sort",
		label: "Plan Graph Topo Sort",
		description:
			"Produce a topological ordering of all tasks. " +
			"A topological sort is a linear order that respects all dependencies — " +
			"every task appears after its blockers. Uses Kahn's algorithm O(V+E).",
		promptSnippet:
			"Produce a valid topological sort (linear execution order)",
		promptGuidelines: [
			"Use plan_graph_topo_sort to get a valid execution order respecting all dependencies.",
			"If the graph has cycles, topological sort is impossible — fix cycles first.",
		],
		parameters: Type.Object({}),
		async execute(_tcid, _params, _signal, _onUpdate, _ctx) {
			if (!currentGraph) {
				throw new Error("No plan graph exists.");
			}

			const topo = topologicalSort(currentGraph);

			if (topo.cyclic) {
				const cycle = findCycle(currentGraph);
				const cycleNames = cycle
					? cycle
							.map(
								(id) =>
									getNode(currentGraph!, id)?.name ?? id.slice(0, 8) + "…",
							)
							.join(" → ")
					: "unknown";
				throw new Error(
					`Cannot topologically sort: graph contains a cycle: ${cycleNames}. ` +
						"Fix the cycle before computing a valid order.",
				);
			}

			const lines = ["## Topological Sort (Valid Execution Order)", ""];
			for (let i = 0; i < topo.order.length; i++) {
				const node = getNode(currentGraph, topo.order[i]);
				if (!node) continue;
				lines.push(
					`${i + 1}. ${node.name}` +
						(node.planeIdentifier ? ` (${node.planeIdentifier})` : ""),
				);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { graph: serializeGraph(currentGraph) } satisfies GraphDetails,
			};
		},
	});

	// ── plan_graph_validate ─────────────────────────────────────────────
	pi.registerTool({
		name: "plan_graph_validate",
		label: "Plan Graph Validate",
		description:
			"Validate the dependency graph for structural issues: " +
			"cycles (deadlocks), orphan nodes (no dependencies at all), " +
			"broken edge references, and duplicate edges.",
		promptSnippet:
			"Validate the graph: check for cycles, orphans, broken references",
		promptGuidelines: [
			"Run plan_graph_validate after adding dependencies to catch cycles early.",
			"Cycles indicate deadlocks — the graph must be a DAG.",
		],
		parameters: Type.Object({}),
		async execute(_tcid, _params, _signal, _onUpdate, _ctx) {
			if (!currentGraph) {
				throw new Error("No plan graph exists.");
			}

			const result = validate(currentGraph);

			const lines = ["## Graph Validation", ""];

			if (result.valid) {
				lines.push("✅ **Graph is valid.** No errors found.");
			} else {
				lines.push("❌ **Graph has errors:**");
				for (const e of result.errors) {
					lines.push(`  - ${e}`);
				}
			}

			if (result.warnings.length > 0) {
				lines.push("", "⚠️ **Warnings:**");
				for (const w of result.warnings) {
					lines.push(`  - ${w}`);
				}
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { graph: serializeGraph(currentGraph) } satisfies GraphDetails,
			};
		},
	});

	// ── plan_graph_update ───────────────────────────────────────────────
	pi.registerTool({
		name: "plan_graph_update",
		label: "Plan Graph Update",
		description:
			"Update a task's state. Valid states: pending, in_progress, done, blocked. " +
			"Marking a task 'done' may unblock its dependents — check plan_graph_ready afterward.",
		promptSnippet:
			"Update task state (pending, in_progress, done, blocked)",
		promptGuidelines: [
			"Use plan_graph_update to mark tasks complete as work progresses.",
			"After marking tasks done, use plan_graph_ready to find newly unblocked tasks.",
		],
		parameters: Type.Object({
			task_id: Type.String({
				description: "UUID prefix of the task to update.",
			}),
			state: Type.Union([
				Type.Literal("pending"),
				Type.Literal("in_progress"),
				Type.Literal("done"),
				Type.Literal("blocked"),
			]),
		}),
		async execute(_tcid, params, _signal, _onUpdate, _ctx) {
			if (!currentGraph) {
				throw new Error("No plan graph exists.");
			}

			const node = resolveNodeRef(currentGraph, params.task_id, "Task");

			const oldState = node.state;
			node.state = params.state;

			const lines = [
				"## Task Updated",
				"",
				`**${node.name}:** ${oldState} → ${params.state}`,
			];

			if (params.state === "done") {
				const dependents = currentGraph.edges
					.filter((e) => e.from === node.id)
					.map((e) => getNode(currentGraph, e.to))
					.filter(Boolean);

				if (dependents.length > 0) {
					// Check which dependents are now unblocked
					const nowReady = dependents.filter((dep) => {
						const preds = currentGraph!.edges
							.filter((e) => e.to === dep!.id)
							.map((e) => getNode(currentGraph!, e.from))
							.filter(Boolean);
						return preds.every((p) => p!.state === "done");
					});

					if (nowReady.length > 0) {
						lines.push(
							"",
							`**Unblocked:** ${nowReady.map((n) => n!.name).join(", ")}`,
						);
					}
				}
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { graph: serializeGraph(currentGraph) } satisfies GraphDetails,
			};
		},
	});

	// ── plan_graph_export ──────────────────────────────────────────────
	pi.registerTool({
		name: "plan_graph_export",
		label: "Plan Graph Export",
		description:
			"Export the current dependency graph in a machine-readable format. " +
			"Supports mermaid (for diagrams), dot (Graphviz), and json (raw data).",
		promptSnippet:
			"Export the plan graph as mermaid, dot, or json",
		promptGuidelines: [
			"Use plan_graph_export to get the graph in a portable format for diagrams, docs, or programmatic use.",
			"Mermaid renders in GitHub/GitLab markdown, mermaid.live, and many diagram tools.",
			"DOT is the Graphviz format — use with dot, neato, or other layout engines.",
			"JSON gives the raw PlanGraph data structure for scripts, APIs, or Linear MCP integration.",
		],
		parameters: Type.Object({
			format: Type.Union([
				Type.Literal("mermaid"),
				Type.Literal("dot"),
				Type.Literal("json"),
			], { description: "Export format." }),
		}),
		async execute(_tcid, params, _signal, _onUpdate, _ctx) {
			if (!currentGraph) {
				throw new Error("No plan graph exists.");
			}

			let output: string;

			switch (params.format) {
				case "mermaid": {
					const lines: string[] = ["graph TB"];

					// Node definitions with short aliases
					const aliases = new Map<string, string>();
					const cp = criticalPath(currentGraph);
					const cpIds = new Set(cp?.path ?? []);
					const ready = getReadyNodes(currentGraph);
					const readyIds = new Set(ready.map((n) => n.id));

					for (const [i, node] of currentGraph.nodes.entries()) {
						const alias = `N${i}`;
						aliases.set(node.id, alias);
						const name = node.name.replace(/"/g, "\\\"");
						const icon =
							node.state === "done" ? "✓" :
							node.state === "in_progress" ? "▶" :
							node.state === "blocked" ? "🔒" : "☐";
						const label = `${icon} ${name}`;
						lines.push(`    ${alias}["${label}"]`);
					}

					// Edges
					for (const edge of currentGraph.edges) {
						const fromA = aliases.get(edge.from);
						const toA = aliases.get(edge.to);
						if (fromA && toA) {
							lines.push(`    ${fromA} --> ${toA}`);
						}
					}

					// CSS classes
					lines.push("");
					lines.push("    classDef critical fill:#ff6b6b,stroke:#c92a2a,color:#fff,stroke-width:3px");
					lines.push("    classDef ready fill:#51cf66,stroke:#2f9e44,color:#000");
					lines.push("    classDef inprogress fill:#ffd43b,stroke:#fab005,color:#000");
					lines.push("    classDef blocked fill:#dee2e6,stroke:#adb5bd,color:#495057");
					lines.push("    classDef done fill:#a5d8ff,stroke:#1971c2,color:#000");

					// Apply classes
					const criticalNodes: string[] = [];
					const readyNodes: string[] = [];
					const inProgressNodes: string[] = [];
					const blockedNodes: string[] = [];
					const doneNodes: string[] = [];

					for (const node of currentGraph.nodes) {
						const alias = aliases.get(node.id);
						if (!alias) continue;
						if (cpIds.has(node.id)) criticalNodes.push(alias);
						if (node.state === "done") doneNodes.push(alias);
						else if (node.state === "in_progress") inProgressNodes.push(alias);
						else if (readyIds.has(node.id)) readyNodes.push(alias);
						else blockedNodes.push(alias);
					}

					if (criticalNodes.length) lines.push(`    class ${criticalNodes.join(",")} critical`);
					if (readyNodes.length) lines.push(`    class ${readyNodes.join(",")} ready`);
					if (inProgressNodes.length) lines.push(`    class ${inProgressNodes.join(",")} inprogress`);
					if (blockedNodes.length) lines.push(`    class ${blockedNodes.join(",")} blocked`);
					if (doneNodes.length) lines.push(`    class ${doneNodes.join(",")} done`);

					output = lines.join("\n");
					break;
				}

				case "dot": {
					const lines: string[] = [
						"digraph plan_graph {",
						"    rankdir=TB",
						"    node [shape=box, style=rounded, fontname=\"Helvetica\"]",
						"    edge [fontname=\"Helvetica\"]",
						"",
					];

					const cp = criticalPath(currentGraph);
					const cpIds = new Set(cp?.path ?? []);
					const ready = getReadyNodes(currentGraph);
					const readyIds = new Set(ready.map((n) => n.id));

					for (const node of currentGraph.nodes) {
						const name = node.name.replace(/"/g, "\\\"").replace(/\n/g, " ");
						let attrs = `label="${name}"`;
						if (cpIds.has(node.id)) attrs += ' fillcolor="#ff6b6b" style="filled,rounded" fontcolor="white"';
						else if (node.state === "done") attrs += ' fillcolor="#a5d8ff" style="filled,rounded"';
						else if (node.state === "in_progress") attrs += ' fillcolor="#ffd43b" style="filled,rounded"';
						else if (readyIds.has(node.id)) attrs += ' fillcolor="#51cf66" style="filled,rounded"';
						else attrs += ' fillcolor="#dee2e6" style="filled,rounded"';
						// Use a safe node id: replace non-alphanumeric
						const nodeId = node.id.replace(/-/g, "_");
						lines.push(`    "${nodeId}" [${attrs}]`);
					}

					lines.push("");
					for (const edge of currentGraph.edges) {
						lines.push(`    "${edge.from.replace(/-/g, "_")}" -> "${edge.to.replace(/-/g, "_")}"`);
					}

					lines.push("}");
					output = lines.join("\n");
					break;
				}

				case "json": {
					output = JSON.stringify(serializeGraph(currentGraph), null, 2);
					break;
				}

				default:
					throw new Error(`Unknown format: ${params.format}`);
			}

			return {
				content: [
					{
						type: "text",
						text: [
							`## Graph Export (${params.format})`,
							"",
							"```" + (params.format === "dot" ? "dot" : params.format === "mermaid" ? "mermaid" : "json"),
							output,
							"```",
						].join("\n"),
					},
				],
				details: { graph: serializeGraph(currentGraph) } satisfies GraphDetails,
			};
		},
	});

	// ── /plan-graph command ────────────────────────────────────────────
	pi.registerCommand("plan-graph", {
		description: "Show the dependency graph as an interactive visualization",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/plan-graph requires interactive mode", "error");
				return;
			}

			if (!currentGraph) {
				ctx.ui.notify(
					"No plan graph exists. Ask the agent to create one first.",
					"warning",
				);
				return;
			}

			await ctx.ui.custom<void>((_tui, theme, _kb, done) => {
				return new PlanGraphWidget(currentGraph!, theme, () => done());
			});
		},
	});

	// ── Startup notification ────────────────────────────────────────────
	pi.on("session_start", async (_event, ctx) => {
		try {
			Plane.config();
			ctx.ui.notify(
				"plan-graph: 27 tools (16 Plane + 11 graph) loaded, /plan-graph available",
				"info",
			);
		} catch {
			ctx.ui.notify(
				"plan-graph: tools loaded. Plane API requires PLANE_API_KEY + PLANE_WORKSPACE_SLUG.",
				"warning",
			);
		}
	});
}

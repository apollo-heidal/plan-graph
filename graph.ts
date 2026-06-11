/**
 * plan-graph/graph.ts — DAG algorithms for dependency graph planning
 *
 * Pure functions operating on the plan graph data structure.
 * No side effects, no I/O.  Testable in isolation.
 *
 * Mathematical foundation:
 *   - Partial order: blocking relation defines a strict partial order over tasks
 *   - Topological sort (Kahn's algorithm): O(V+E) linear extension of the poset
 *   - Critical path: longest dependency chain in DAG → minimum sequential steps
 *   - Cycle detection: DFS with white/gray/black coloring
 *   - Ready queue: incomplete nodes with in-degree 0 (unblocked work)
 */

// ── Types ──────────────────────────────────────────────────────────────────

export interface PlanNode {
	id: string;
	name: string;
	description?: string;
	planeWorkItemId?: string; // UUID of linked Plane work item
	planeIdentifier?: string; // e.g. "ENG-42"
	state: "pending" | "in_progress" | "done" | "blocked";
	assignee?: string;
}

export interface PlanEdge {
	from: string; // node id that blocks
	to: string; // node id that is blocked (depends on 'from')
}

export interface PlanGraph {
	name: string;
	projectId: string;
	nodes: PlanNode[];
	edges: PlanEdge[];
}

export interface CriticalPathResult {
	path: string[]; // ordered node ids
	length: number; // number of nodes on the critical path
}

export interface ValidationResult {
	valid: boolean;
	errors: string[];
	warnings: string[];
}

export interface TopoLayer {
	layer: number;
	nodeIds: string[];
}

// ── Graph helpers ──────────────────────────────────────────────────────────

/** Build adjacency lists from the graph. */
export function buildAdjacency(graph: PlanGraph) {
	const outgoing = new Map<string, string[]>();
	const incoming = new Map<string, string[]>();

	for (const node of graph.nodes) {
		outgoing.set(node.id, []);
		incoming.set(node.id, []);
	}
	for (const edge of graph.edges) {
		outgoing.get(edge.from)?.push(edge.to);
		incoming.get(edge.to)?.push(edge.from);
	}
	return { outgoing, incoming };
}

/** Find a node by exact id. */
export function getNode(graph: PlanGraph, id: string): PlanNode | undefined {
	return graph.nodes.find((n) => n.id === id);
}

/** Find a node by id prefix (at least 4 characters). */
export function findNode(graph: PlanGraph, prefix: string): PlanNode | undefined {
	if (prefix.length < 4) return undefined;
	return graph.nodes.find((n) => n.id.startsWith(prefix));
}

// ── Kahn's topological sort ────────────────────────────────────────────────

/**
 * Kahn's algorithm for topological sort: O(V + E).
 *
 * Iteratively removes nodes with in-degree 0.  If all nodes are processed,
 * returns a valid topological ordering.  If some nodes remain, the graph
 * contains a cycle and this returns the partial order + a cycle error.
 */
export function topologicalSort(graph: PlanGraph): {
	order: string[];
	cyclic: boolean;
	remaining: string[];
} {
	const { outgoing, incoming } = buildAdjacency(graph);

	// Track in-degrees (mutable copy)
	const inDegree = new Map<string, number>();
	for (const node of graph.nodes) {
		inDegree.set(node.id, incoming.get(node.id)?.length ?? 0);
	}

	// Initialize queue with source nodes (in-degree 0)
	const queue: string[] = [];
	for (const [id, deg] of inDegree) {
		if (deg === 0) queue.push(id);
	}

	const order: string[] = [];
	while (queue.length > 0) {
		const nodeId = queue.shift()!;
		order.push(nodeId);

		for (const child of outgoing.get(nodeId) ?? []) {
			const newDeg = (inDegree.get(child) ?? 1) - 1;
			inDegree.set(child, newDeg);
			if (newDeg === 0) queue.push(child);
		}
	}

	const remaining: string[] = [];
	for (const [id, deg] of inDegree) {
		if (deg > 0) remaining.push(id);
	}

	return {
		order,
		cyclic: remaining.length > 0,
		remaining,
	};
}

// ── Cycle detection (DFS) ──────────────────────────────────────────────────

/**
 * DFS cycle detection with white/gray/black coloring.
 * Returns the first cycle found as an array of node ids, or null if acyclic.
 */
export function findCycle(graph: PlanGraph): string[] | null {
	const { outgoing } = buildAdjacency(graph);
	const WHITE = 0;
	const GRAY = 1;
	const BLACK = 2;

	const color = new Map<string, number>();
	const parent = new Map<string, string>();

	for (const node of graph.nodes) {
		color.set(node.id, WHITE);
	}

	function dfs(nodeId: string): string[] | null {
		color.set(nodeId, GRAY);
		for (const child of outgoing.get(nodeId) ?? []) {
			if (color.get(child) === GRAY) {
				// Found a back edge → cycle
				const cycle: string[] = [child, nodeId];
				let cur = nodeId;
				while (cur !== child) {
					cur = parent.get(cur) ?? "";
					if (!cur) break;
					cycle.push(cur);
				}
				cycle.reverse();
				return cycle;
			}
			if (color.get(child) === WHITE) {
				parent.set(child, nodeId);
				const result = dfs(child);
				if (result) return result;
			}
		}
		color.set(nodeId, BLACK);
		return null;
	}

	for (const node of graph.nodes) {
		if (color.get(node.id) === WHITE) {
			const cycle = dfs(node.id);
			if (cycle) return cycle;
		}
	}
	return null;
}

// ── Critical path (longest dependency chain in DAG) ────────────────────────

/**
 * Compute the critical path in a DAG.
 *
 * Uses dynamic programming on the topological order:
 *   dist[v] = max(dist[v], dist[u] + 1) for each edge u → v
 *
 * Returns the longest path (by node count) from any source to any sink.
 */
export function criticalPath(graph: PlanGraph): CriticalPathResult | null {
	const topo = topologicalSort(graph);
	if (topo.cyclic) return null; // can't compute CP on cyclic graph

	const { outgoing } = buildAdjacency(graph);

	// dist and predecessor for longest-path DP (each node counts as 1)
	const dist = new Map<string, number>();
	const pred = new Map<string, string | null>();

	for (const node of graph.nodes) {
		dist.set(node.id, 1); // each node counts as 1
		pred.set(node.id, null);
	}

	for (const nodeId of topo.order) {
		const uDist = dist.get(nodeId) ?? 0;
		for (const child of outgoing.get(nodeId) ?? []) {
			const newDist = uDist + 1;
			if (newDist > (dist.get(child) ?? 0)) {
				dist.set(child, newDist);
				pred.set(child, nodeId);
			}
		}
	}

	// Find the sink with maximum distance
	let maxDist = 0;
	let sinkId: string | null = null;
	for (const node of graph.nodes) {
		const d = dist.get(node.id) ?? 0;
		if (d > maxDist) {
			maxDist = d;
			sinkId = node.id;
		}
	}

	// Reconstruct path by walking predecessors backward
	const path: string[] = [];
	let cur: string | null = sinkId;
	while (cur) {
		path.unshift(cur);
		cur = pred.get(cur) ?? null;
	}

	return { path, length: maxDist };
}

// ── Ready queue ────────────────────────────────────────────────────────────

/**
 * Get all "ready to start" nodes:
 * - State is "pending" or "blocked"
 * - All predecessor nodes are "done"
 */
export function getReadyNodes(graph: PlanGraph): PlanNode[] {
	const { incoming } = buildAdjacency(graph);

	return graph.nodes.filter((node) => {
		if (node.state !== "pending" && node.state !== "blocked") return false;

		const predecessors = incoming.get(node.id) ?? [];
		return predecessors.every((predId) => {
			const pred = getNode(graph, predId);
			return pred?.state === "done";
		});
	});
}

// ── Topological layers ─────────────────────────────────────────────────────

/**
 * Group nodes into topological layers for visualization.
 * Layer 0 = source nodes (in-degree 0).
 * Layer k = nodes whose longest incoming path has k edges.
 */
export function topologicalLayers(graph: PlanGraph): TopoLayer[] {
	const { outgoing, incoming } = buildAdjacency(graph);
	const inDegree = new Map<string, number>();

	for (const node of graph.nodes) {
		inDegree.set(node.id, incoming.get(node.id)?.length ?? 0);
	}

	const layers: TopoLayer[] = [];
	const processed = new Set<string>();

	while (processed.size < graph.nodes.length) {
		const currentLayer: string[] = [];

		for (const node of graph.nodes) {
			if (processed.has(node.id)) continue;
			if ((inDegree.get(node.id) ?? 0) === 0) {
				currentLayer.push(node.id);
			}
		}

		if (currentLayer.length === 0) {
			// Cycle detected — dump remaining
			for (const node of graph.nodes) {
				if (!processed.has(node.id)) currentLayer.push(node.id);
			}
			layers.push({ layer: layers.length, nodeIds: currentLayer });
			break;
		}

		layers.push({ layer: layers.length, nodeIds: currentLayer });

		for (const nodeId of currentLayer) {
			processed.add(nodeId);
			for (const child of outgoing.get(nodeId) ?? []) {
				inDegree.set(child, (inDegree.get(child) ?? 1) - 1);
			}
		}
	}

	return layers;
}

// ── Graph validation ───────────────────────────────────────────────────────

export function validate(graph: PlanGraph): ValidationResult {
	const errors: string[] = [];
	const warnings: string[] = [];

	// Check for cycles
	const cycle = findCycle(graph);
	if (cycle) {
		const names = cycle.map((id) => getNode(graph, id)?.name ?? id);
		errors.push(`Cycle detected: ${names.join(" → ")} → ${names[0]}`);
	}

	// Check for orphan edges (references to non-existent nodes)
	const nodeIds = new Set(graph.nodes.map((n) => n.id));
	for (const edge of graph.edges) {
		if (!nodeIds.has(edge.from)) {
			errors.push(`Edge references non-existent source node: ${edge.from}`);
		}
		if (!nodeIds.has(edge.to)) {
			errors.push(`Edge references non-existent target node: ${edge.to}`);
		}
	}

	// Check for duplicate edges
	const edgeKeys = new Set<string>();
	for (const edge of graph.edges) {
		const key = `${edge.from}→${edge.to}`;
		if (edgeKeys.has(key)) {
			warnings.push(`Duplicate edge: ${edge.from} → ${edge.to}`);
		}
		edgeKeys.add(key);
	}

	// Check for nodes with no edges at all
	if (graph.nodes.length > 1) {
		const connected = new Set<string>();
		for (const edge of graph.edges) {
			connected.add(edge.from);
			connected.add(edge.to);
		}
		for (const node of graph.nodes) {
			if (!connected.has(node.id)) {
				warnings.push(`Orphan node (no dependencies): "${node.name}"`);
			}
		}
	}

	return {
		valid: errors.length === 0,
		errors,
		warnings,
	};
}

// ── Graph stats ────────────────────────────────────────────────────────────

export interface GraphStats {
	nodeCount: number;
	edgeCount: number;
	doneCount: number;
	inProgressCount: number;
	pendingCount: number;
	readyCount: number;
	criticalPathLength: number | null;
	isCyclic: boolean;
}

export function stats(graph: PlanGraph): GraphStats {
	const ready = getReadyNodes(graph);
	const cp = criticalPath(graph);

	const done = graph.nodes.filter((n) => n.state === "done");
	const inProgress = graph.nodes.filter((n) => n.state === "in_progress");
	const pending = graph.nodes.filter(
		(n) => n.state === "pending" || n.state === "blocked",
	);

	return {
		nodeCount: graph.nodes.length,
		edgeCount: graph.edges.length,
		doneCount: done.length,
		inProgressCount: inProgress.length,
		pendingCount: pending.length,
		readyCount: ready.length,
		criticalPathLength: cp?.length ?? null,
		isCyclic: topologicalSort(graph).cyclic,
	};
}

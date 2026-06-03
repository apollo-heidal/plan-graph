/**
 * plan-graph/widget.ts — Custom TUI widget for interactive graph visualization
 *
 * Renders the dependency graph as topological layers with node states,
 * ready queue, and critical path highlighting.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import {
	type CriticalPathResult,
	type GraphStats,
	type PlanGraph,
	type PlanNode,
	getNode,
	getReadyNodes,
	topologicalLayers,
	criticalPath,
	stats,
} from "./graph.ts";

// ── Helpers ────────────────────────────────────────────────────────────────

function stateIcon(state: string): string {
	switch (state) {
		case "done":
			return "✓";
		case "in_progress":
			return "▶";
		case "pending":
			return "☐";
		case "blocked":
			return "🔒";
		default:
			return "?";
	}
}

function stateColor(state: string, th: Theme): (s: string) => string {
	switch (state) {
		case "done":
			return (s) => th.fg("success", s);
		case "in_progress":
			return (s) => th.fg("warning", s);
		case "pending":
			return (s) => th.fg("muted", s);
		case "blocked":
			return (s) => th.fg("error", s);
		default:
			return (s) => th.fg("dim", s);
	}
}

function formatNodeLine(
	node: PlanNode,
	cpIds: Set<string>,
	th: Theme,
	width: number,
): string {
	const icon = stateIcon(node.state);
	const col = stateColor(node.state, th);
	const isOnCp = cpIds.has(node.id);

	let prefix = `  ${col(icon)} `;
	if (isOnCp) prefix += th.fg("accent", "★ ");
	else prefix += "  ";

	const nameStr = node.name;
	const assignee = node.assignee
		? `  ${th.fg("dim", node.assignee)}`
		: "";

	let planeRef = "";
	if (node.planeIdentifier) {
		planeRef = `  ${th.fg("muted", node.planeIdentifier)}`;
	} else if (node.planeWorkItemId) {
		planeRef = `  ${th.fg("muted", node.planeWorkItemId.slice(0, 8) + "…")}`;
	}

	return truncateToWidth(`${prefix}${nameStr}${assignee}${planeRef}`, width);
}

// ── Widget component ───────────────────────────────────────────────────────

export class PlanGraphWidget {
	private graph: PlanGraph;
	private theme: Theme;
	private onClose: () => void;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(graph: PlanGraph, theme: Theme, onClose: () => void) {
		this.graph = graph;
		this.theme = theme;
		this.onClose = onClose;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.onClose();
		}
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) {
			return this.cachedLines;
		}

		const th = this.theme;
		const lines: string[] = [];
		const st = stats(this.graph);
		const cp = criticalPath(this.graph);
		const cpIds = new Set(cp?.path ?? []);
		const ready = getReadyNodes(this.graph);
		const readyIds = new Set(ready.map((n) => n.id));
		const layers = topologicalLayers(this.graph);

		// ── Header ──
		lines.push("");
		const title = th.fg("accent", th.bold(` Plan Graph: "${this.graph.name}" `));
		const headerLine =
			th.fg("borderMuted", "═".repeat(3)) +
			title +
			th.fg(
				"borderMuted",
				"═".repeat(Math.max(0, width - title.length - 6)),
			);
		lines.push(truncateToWidth(headerLine, width));

		// ── Stats bar ──
		const statsLine = [
			th.fg("muted", "Nodes:"),
			th.fg("text", String(st.nodeCount)),
			th.fg("muted", "  Edges:"),
			th.fg("text", String(st.edgeCount)),
			th.fg("muted", "  Done:"),
			th.fg("success", String(st.doneCount)),
			th.fg("muted", "  Ready:"),
			th.fg("warning", String(st.readyCount)),
		].join("");
		lines.push("");
		lines.push(truncateToWidth(`  ${statsLine}`, width));

		if (st.isCyclic) {
			lines.push("");
			lines.push(
				truncateToWidth(
					`  ${th.fg("error", th.bold("⚠ CYCLE DETECTED — graph cannot be topologically sorted"))}`,
					width,
				),
			);
		}

		// ── Layers ──
		if (layers.length > 0) {
			lines.push("");
			for (const layer of layers) {
				const layerLabel =
					layer.layer === 0
						? th.fg("warning", `Layer ${layer.layer} (Ready)`)
						: th.fg("muted", `Layer ${layer.layer}`);
				lines.push(truncateToWidth(`  ${layerLabel}:`, width));

				for (const nodeId of layer.nodeIds) {
					const node = getNode(this.graph, nodeId);
					if (!node) continue;
					lines.push(formatNodeLine(node, cpIds, th, width));

					// Show incoming dependencies for non-source nodes
					if (layer.layer > 0) {
						const incoming = this.graph.edges
							.filter((e) => e.to === nodeId)
							.map((e) => getNode(this.graph, e.from))
							.filter(Boolean);
						if (incoming.length > 0) {
							const depNames = incoming
								.map((n) => n!.name)
								.join(", ");
							lines.push(
								truncateToWidth(
									`       ${th.fg("dim", "↑ depends on:")} ${th.fg("dim", depNames)}`,
									width,
								),
							);
						}
					}
				}
			}
		} else {
			lines.push("");
			lines.push(
				truncateToWidth(
					`  ${th.fg("dim", "(empty graph — add tasks with plan_graph_add_task)")}`,
					width,
				),
			);
		}

		// ── Critical path ──
		if (cp && cp.path.length > 0) {
			lines.push("");
			const cpNames = cp.path
				.map((id) => getNode(this.graph, id)?.name ?? id)
				.join(` ${th.fg("dim", "→")} `);
			lines.push(
				truncateToWidth(
					`  ${th.fg("accent", "★ Critical Path:")} ${cpNames}  ${th.fg("warning", `(${cp.length} tasks)`)}`,
					width,
				),
			);
		}

		// ── Footer ──
		lines.push("");
		const footerMetrics: string[] = [];
		if (st.criticalPathLength !== null) {
			footerMetrics.push(`Critical path: ${st.criticalPathLength} tasks`);
		}
		footerMetrics.push(`Ready: ${st.readyCount}  |  Total: ${st.nodeCount}`);
		lines.push(
			truncateToWidth(
				`  ${th.fg("muted", footerMetrics.join("  |  "))}`,
				width,
			),
		);
		lines.push("");
		lines.push(
			truncateToWidth(
				`  ${th.fg("dim", "★ = on critical path    Press Escape to close")}`,
				width,
			),
		);
		lines.push("");

		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	update(graph: PlanGraph): void {
		this.graph = graph;
		this.invalidate();
	}
}

# plan-graph — Dependency Graph Planning for pi

Models a plan as a Directed Acyclic Graph (DAG) mapped to work items, with a full Plane REST API tool suite.

**27 tools total:** 16 Plane API tools + 11 dependency graph planning tools.
Also adds a `/plan-graph` interactive TUI widget.

## Install

```bash
pi install git:github.com/apollo-heidal/plan-graph          # globally
pi install -l git:github.com/apollo-heidal/plan-graph        # project-local (recommended)
```

## Configuration

```bash
export PLANE_API_KEY=your-plane-api-token
export PLANE_WORKSPACE_SLUG=your-workspace-slug
export PLANE_BASE_URL=https://api.plane.so            # optional, for self-hosted
```

## Tools

### Plane API (16 tools)

| Tool | Description |
|------|-------------|
| `plane_projects` | List all Plane projects |
| `plane_work_items` | List work items with optional filters |
| `plane_get_work_item` | Get a work item by UUID or identifier (ENG-42) |
| `plane_create_work_item` | Create a new work item |
| `plane_update_work_item` | Update a work item (state, priority, assignee, etc.) |
| `plane_states` | List workflow states for a project |
| `plane_labels` | List labels for a project |
| `plane_create_label` | Create a new label |
| `plane_update_label` | Update a label |
| `plane_delete_label` | Delete a label |
| `plane_cycles` | List cycles/sprints for a project |
| `plane_modules` | List modules for a project |
| `plane_create_comment` | Add a comment to a work item |
| `plane_me` | Get current Plane user profile |
| `plane_members` | List workspace members |
| `plane_search_work_items` | Full-text search across work items |

### Plan Graph (11 tools + 1 command)

| Tool | Description |
|------|-------------|
| `plan_graph_init` | Initialize a new dependency graph |
| `plan_graph_add_task` | Add a task node (optionally creates Plane WI) |
| `plan_graph_add_dependency` | Add a blocking dependency (cycles rejected) |
| `plan_graph_sync` | Import Plane work items + relations into the graph |
| `plan_graph_status` | Full overview: stats, layers, ready tasks, critical path |
| `plan_graph_ready` | List unblocked tasks ready to start |
| `plan_graph_critical_path` | Compute the critical path (bottleneck chain) |
| `plan_graph_topo_sort` | Produce a valid topological execution order |
| `plan_graph_validate` | Check for cycles, orphans, broken references |
| `plan_graph_update` | Update task state (pending → done, etc.) |
| `plan_graph_export` | Export as mermaid, dot (Graphviz), or json |
| `/plan-graph` | Interactive TUI visualization widget |

## Architecture

```
plane.ts   — Plane REST API client (config, HTTP helpers, high-level functions, 16 tools)
graph.ts   — Pure DAG algorithms (Kahn's sort, cycle detection, critical path, ready queue)
widget.ts  — TUI widget for interactive graph visualization
index.ts   — Extension entry: 10 plan-graph tools + /plan-graph command
```

### Backend extensibility

Plane is the first supported backend. The architecture allows adding other backends (Linear, GitHub Issues, etc.) by creating additional backend modules that export a `register*Tools(pi)` function and typed API helpers matching Plane's shape.

## License

MIT

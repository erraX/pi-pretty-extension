/** Shared view types. */

/** A stretch of detail text; `lang` marks code for the renderer's syntax highlighter. */
export interface ToolDetailBlock {
	text: string;
	lang?: string;
}

export interface ToolSummaryPart {
	text: string;
	role: "name" | "command" | "target" | "args";
}

export interface ToolGroup {
	/** Calls sharing a kind used to collapse into one card; the request number owns grouping now. */
	kind: string;
	/** This call's row inside a merged card. */
	label: string;
	/** The merged card's summary; the count is at least 2 when it shows. */
	header(count: number): string;
}

/** How a tool call is shown: a one-line summary and the text revealed on expand. */
export interface ToolView {
	summary: string;
	detail: string;
	/** The detail as highlightable blocks; joined with a blank line it equals `detail`. Absent blocks render plain. */
	detailBlocks?: ToolDetailBlock[];
	group?: ToolGroup;
	/** Nerd font glyph leading the summary; width-1. */
	icon?: string;
	/** Diff counts at the end of the summary, drawn in the diff colors. */
	stats?: { added: number; removed: number };
	parts?: ToolSummaryPart[];
}

/** Nerd font glyphs per tool, all width-1. */
export const TOOL_GLYPHS = {
	read: "\uf0f6", // nf-fa-file-text-o
	write: "\uf040", // nf-fa-pencil
	edit: "\uf044", // nf-fa-edit
	bash: "\uf120", // nf-fa-terminal
	search: "\uf002", // nf-fa-search
	mcp: "\uf1e6", // nf-fa-plug
	tool: "\uf0ad", // nf-fa-wrench
	codemode: "\uf121", // nf-fa-code
	todo: "\uf03a", // nf-fa-list
} as const;

/** What the presenter learns about one call; the extension adapts pi's records to this. */
export interface CallInfo {
	name: string;
	args: Record<string, unknown>;
	status: "running" | "completed" | "error";
	output?: string;
	/** A tool's structured details (codemode's nested calls, edit's diff), never sent to the model. */
	details?: unknown;
	/** The MCP server that served the call, parsed from `mcp__<server>__<tool>`. */
	provider?: string;
}

/** Path environment for summaries: paths relativize to the cwd, home becomes `~`. */
export interface PresentEnv {
	cwd: string;
	home: string;
}

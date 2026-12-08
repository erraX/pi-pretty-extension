/**
 * Grouping: one card per model request. Built from the session's active
 * branch, so live turns and replayed history group the same way — every
 * assistant message with tool calls opens a group numbered within its turn
 * (the count resets at each user message), its calls are the members in
 * order, and their tool results settle the status.
 */

import type { CallStatus } from "./card.ts";

export interface ToolResultLike {
	content: { type: string; text?: string }[];
	details?: unknown;
	isError: boolean;
	timestamp: number;
	durationMs?: number;
}

export interface GroupMember {
	id: string;
	name: string;
	args: Record<string, unknown>;
	status: CallStatus;
	result?: ToolResultLike;
	startedAt?: number;
	endedAt?: number;
}

export interface CallGroup {
	/** The 1-based model request inside the turn; the card's `#n` tag. */
	request: number;
	members: GroupMember[];
}

export interface GroupIndex {
	byId: Map<string, { group: CallGroup; member: GroupMember }>;
	/** Cache key over the entries this index was built from. */
	key: string;
}

interface EntryLike {
	type: string;
	id: string;
	message?: {
		role: string;
		timestamp?: number;
		content?: unknown;
		toolCallId?: string;
		toolName?: string;
		details?: unknown;
		isError?: boolean;
		durationMs?: number;
	};
}

export function groupKey(entries: readonly EntryLike[]): string {
	return `${entries.length}:${entries.at(-1)?.id ?? ""}`;
}

export function buildGroups(
	entries: readonly EntryLike[],
	opts: { idle: boolean; liveStarts: ReadonlyMap<string, number> },
): GroupIndex {
	const byId = new Map<string, { group: CallGroup; member: GroupMember }>();
	let request = 0;
	for (const entry of entries) {
		if (entry.type !== "message" || !entry.message) continue;
		const message = entry.message;
		if (message.role === "user") {
			// Numbering is per turn: a fresh prompt restarts the count.
			request = 0;
			continue;
		}
		if (message.role === "assistant") {
			const content = Array.isArray(message.content) ? message.content : [];
			const calls = content.filter(
				(block): block is { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> } =>
					typeof block === "object" && block !== null && (block as { type?: string }).type === "toolCall",
			);
			if (calls.length === 0) continue;
			request += 1;
			const group: CallGroup = { request, members: [] };
			for (const call of calls) {
				const member: GroupMember = {
					id: call.id,
					name: call.name,
					args: call.arguments ?? {},
					status: "running",
				};
				group.members.push(member);
				byId.set(call.id, { group, member });
			}
			continue;
		}
		if (message.role === "toolResult") {
			const hit = byId.get(message.toolCallId ?? "");
			if (!hit) continue;
			const result: ToolResultLike = {
				content: Array.isArray(message.content) ? (message.content as ToolResultLike["content"]) : [],
				details: message.details,
				isError: message.isError === true,
				timestamp: message.timestamp ?? 0,
				durationMs: message.durationMs,
			};
			hit.member.result = result;
			hit.member.status = result.isError ? "error" : "completed";
			hit.member.endedAt = result.timestamp || undefined;
		}
	}
	for (const { member } of byId.values()) {
		const live = opts.liveStarts.get(member.id);
		if (live !== undefined) member.startedAt = live;
		else if (member.result && member.result.durationMs !== undefined && member.result.timestamp) {
			member.startedAt = member.result.timestamp - member.result.durationMs;
		}
		// A stream that ended before this call produced a result settled it,
		// settles it as failed: a row never spins forever.
		if (!member.result && opts.idle) member.status = "error";
	}
	return { byId, key: groupKey(entries) };
}

/** Text content of a tool result, for the detail view. */
export function resultText(result: { content: { type: string; text?: string }[] } | undefined): string | undefined {
	if (!result) return undefined;
	const text = result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
	return text || undefined;
}

/** The MCP server and tool, from the `mcp__<server>__<tool>` name; server names may carry `_` and `-`. */
export function parseMcp(name: string): { server: string; tool: string } | undefined {
	const match = /^mcp__([A-Za-z0-9_-]+?)__(.+)$/.exec(name);
	return match ? { server: match[1]!, tool: match[2]! } : undefined;
}

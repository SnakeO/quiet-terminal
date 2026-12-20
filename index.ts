import type {
	ExtensionAPI, ExtensionContext, MessageEndEvent, TranscriptBlock, TranscriptPresentation,
} from "@oh-my-pi/pi-coding-agent";
import type { Signal } from "@oh-my-pi/pi-tui/reactive";
import { attach, connect, type Controls, type Member, summary } from "./terminal";

const plurals = {
	Read: "reads", Search: "searches", Command: "commands", Eval: "evaluations", Plan: "plan updates", MCP: "MCP calls",
};
type Category = keyof typeof plurals;
type Outcome = "success" | "error" | "background" | "Not run" | "Interrupted";
type Call = {
	id: string;
	name: string;
	intent: string;
	group?: Group;
	status: Outcome | "pending" | "released" | "ambiguous";
	recorded: boolean;
	open: boolean;
	description?: string;
	read?: Member["read"];
};
type Group = {
	kind: Category;
	members: Call[];
	first?: Call;
	count: number;
	all: boolean;
	follow: boolean;
	revision?: Signal<number>;
};

function category(name: string): Category | undefined {
	switch (name) {
		case "read": return "Read";
		case "grep": case "glob": case "find": case "web_search": return "Search";
		case "bash": return "Command";
		case "eval": return "Eval";
		case "todo": return "Plan";
		default: return name.startsWith("mcp__") ? "MCP" : undefined;
	}
}

function short(text: unknown) {
	if (typeof text !== "string") return "";
	const line = Bun.stripANSI(text).replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
	if (line.length <= 96) return line;
	let end = 0;
	for (let i = 0; i < 95 && end < line.length; i++) end += line.codePointAt(end)! > 0xffff ? 2 : 1;
	return end >= line.length ? line : line.slice(0, end) + "…";
}

// Only the presenter's display projection supplies paths and tool arguments. Never
// show shell arguments, source code or result bodies in a compact row.
function describe(call: Call, args: unknown) {
	const a = args as Record<string, unknown> | undefined;
	const intent = short(a?.i) || call.intent;
	switch (call.name) {
		case "read": {
			const target = a?.path ?? a?.file_path;
			if (typeof target !== "string" || !target) return intent || "File";
			const path = target.replace(/^(https?:\/\/)(?:[^/]*@)?([^?#]*).*$/i, "$1$2");
			const parts = path.replace(/\/$/, "").split("/");
			const tail = parts.slice(-2).join("/");
			return short(tail.length > 88 ? parts.at(-1) : tail) || intent || "File";
		}
		case "bash": {
			if (intent) return intent;
			const command = typeof a?.command === "string" && /^\s*([\w.-]+)(?:\s|$)/.exec(a.command);
			return command ? `Running ${short(command[1])}` : "Running shell command";
		}
		case "eval": return short(a?.title) || intent || (a?.language === "py" ? "Running Python" : "Running JavaScript");
		case "todo": return intent || "Updating plan";
		default: return intent || short(call.name.replace(/^mcp__/, "").replaceAll("__", " · "));
	}
}

function outcome(name: string, error: boolean, details: unknown): Outcome {
	const d = details as Record<string, unknown> | undefined;
	if (d?.executed === false) return "Not run";
	if (d?.__interrupted === true || d?.source === "interrupt_skipped") return "Interrupted";
	if (error || d?.timedOut || (name === "bash" && typeof d?.exitCode === "number" && d.exitCode !== 0)) return "error";
	if (d?.async || (Array.isArray(d?.backgroundJobs) && d.backgroundJobs.length)) return "background";
	return "success";
}

function eligible(call: Call) {
	return call.status === "pending" || call.status === "success";
}

export default function quietTerminal(pi: ExtensionAPI, mount = attach): void {
	if (typeof pi.registerTranscriptPresenter !== "function") return;
	const guidance = "Unless the user asks for more detail, skip routine narration. Give at most one short sentence per meaningful progress update: a finding, decision, blocker or change of direction. Don't repeat tool activity. Keep questions, warnings and final answers complete.";
	function interactive(ctx: ExtensionContext): boolean {
		return ctx.mode === "tui" && ctx.hasUI && ctx.agent.kind === "main";
	}

	type Message = MessageEndEvent["message"];
	let detach: (() => void) | undefined;
	let controls: Controls | undefined;
	let ui: ExtensionContext["ui"] | undefined;
	let composing = false;
	let opening = false;
	let tail: { count: number; groups: Map<Category, Group> } | undefined;
	let calls = new Map<string, Call>();
	const children = new Map<string, Map<string, Call>>();
	let focused: string | undefined;
	let focusRevision: Signal<number> | undefined;
	const visibleCalls = () => focused === undefined ? calls : children.get(focused);
	// Outgoing and parked cards can still be presented while a new view is being built.
	// Only the committed view change determines which calls receive clicks.
	pi.on("agent_view_changed", event => {
		focused = event.agentId === undefined ? undefined : event.sessionId;
		focusRevision?.update(n => n + 1);
	});
	let seen = new WeakSet<object>();
	const pending = new Set<Call>();
	const running = new Set<string>();
	const early = new Map<string, { status: Outcome; recorded: boolean }>();
	const dirty = new Set<Group>();
	const changed = new Set<string>();

	pi.on("before_agent_start", (event, ctx) => {
		if (!interactive(ctx) || event.reason !== "prompt") return;
		tail = undefined;
		if (!event.systemPrompt.includes(guidance)) return { systemPrompt: [...event.systemPrompt, guidance] };
	});

	// The host owns chronological order. A category only shares a bulk control,
	// attached to its first eligible action in this uninterrupted run (at most 64).
	function flush() {
		for (const group of dirty) {
			let first: Call | undefined;
			let count = 0, opened = 0;
			for (const member of group.members) {
				if (!eligible(member)) continue;
				first ??= member;
				count++;
				if (member.open) opened++;
			}
			const all = count > 0 && opened === count;
			if (group.first === first && group.count === count && group.all === all) continue;
			group.first = first;
			group.count = count;
			group.all = all;
			// A change to the category control need not change a native card's props.
			group.revision?.update(n => n + 1);
		}
		dirty.clear();
		if (changed.size) {
			ui?.refreshTranscript([...changed]);
			changed.clear();
		}
	}

	function settle(id: string, status: Outcome, recorded: boolean) {
		if (!id) return;
		running.delete(id);
		const call = calls.get(id);
		if (!call) {
			const previous = early.get(id);
			if (!previous?.recorded && (previous?.status !== status || recorded)) {
				early.set(id, { status, recorded });
				changed.add(id);
			}
			return;
		}
		if (call.recorded || call.status === "ambiguous") return;
		call.recorded = recorded;
		if (call.status === status) return;
		pending.delete(call);
		call.status = status;
		if (!eligible(call)) call.read = undefined;
		changed.add(id);
		if (call.group) dirty.add(call.group);
	}

	function append(id: string, name: string, intent?: string) {
		if (!id?.trim()) { tail = undefined; return; }
		changed.add(id);
		running.delete(id);
		const previous = calls.get(id);
		if (previous) {
			// A repeated ID cannot be addressed independently. Leave it to omp.
			previous.status = "ambiguous";
			previous.read = undefined;
			pending.delete(previous);
			if (previous.group) dirty.add(previous.group);
			tail = undefined;
			return;
		}
		const kind = category(name);
		let group: Group | undefined;
		if (!kind) tail = undefined;
		else {
			if (!tail || tail.count === 64) tail = { count: 0, groups: new Map() };
			tail.count++;
			group = tail.groups.get(kind);
			if (!group) {
				group = { kind, members: [], count: 0, all: false, follow: false };
				tail.groups.set(kind, group);
			}
		}
		const result = early.get(id);
		early.delete(id);
		const call: Call = {
			id, name, group, intent: short(intent), open: group?.follow ?? false,
			status: result?.status ?? "pending", recorded: result?.recorded ?? false,
		};
		calls.set(id, call);
		if (!result) pending.add(call);
		if (group) {
			group.members.push(call);
			dirty.add(group);
		}
	}

	function reduce(message: Message) {
		if (message.role === "toolResult") {
			settle(message.toolCallId, outcome(message.toolName, message.isError, message.details), true);
		} else if (message.role === "assistant") {
			composing = false;
			if (seen.has(message)) return;
			seen.add(message);
			for (const part of message.content) {
				if (part.type === "toolCall") append(part.id, part.name, part.intent);
				else if (part.type === "image" || (part.type === "text" && part.text.trim())) tail = undefined;
			}
		} else tail = undefined;
	}

	function finish() {
		composing = false;
		tail = undefined;
		for (const call of pending) {
			call.status = "released";
			call.read = undefined;
			changed.add(call.id);
			if (call.group) dirty.add(call.group);
		}
		pending.clear();
		running.clear();
		early.clear();
	}

	pi.on("message_start", ({ message }, ctx) => {
		if (interactive(ctx) && message.role === "assistant") composing = true;
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (!interactive(ctx)) return;
		reduce(message);
		flush();
	});
	pi.on("tool_execution_start", ({ toolCallId: id }, ctx) => {
		if (!interactive(ctx) || !id || calls.has(id) || running.has(id)) return;
		running.add(id);
		ctx.ui.refreshTranscript([id]);
	});
	pi.on("tool_execution_end", (event, ctx) => {
		if (!interactive(ctx)) return;
		const result = event.result as { details?: unknown } | undefined;
		settle(event.toolCallId, outcome(event.toolName, event.isError, result?.details), false);
		flush();
	});
	pi.on("agent_end", (_event, ctx) => {
		if (!interactive(ctx)) return;
		finish();
		flush();
	});

	function reset() {
		composing = opening = false;
		tail = undefined;
		seen = new WeakSet();
		pending.clear();
		running.clear();
		early.clear();
		dirty.clear();
		changed.clear();
	}

	function rebuild(event: { type: string }, ctx: ExtensionContext) {
		if (!interactive(ctx)) return;
		if (event.type === "session_switch" || event.type === "session_clear") {
			children.clear();
			focused = undefined;
		}
		const old = calls;
		calls = new Map();
		reset();
		ui = ctx.ui;
		for (const entry of ctx.sessionManager.getBranch()) {
			switch (entry.type) {
				case "message": reduce(entry.message); break;
				case "custom_message": case "branch_summary": case "reset_boundary": case "compaction":
					tail = undefined;
			}
		}
		finish();
		for (const [id, previous] of old) {
			const call = calls.get(id);
			if (!call) changed.add(id);
			else if (event.type === "session_compact" && previous.name === call.name && eligible(call)) call.open = previous.open;
		}
		flush();
	}

	function resolve(id: string, name: string): Member | undefined {
		focusRevision?.();
		const call = visibleCalls()?.get(id);
		if (!ui || !controls || !call?.group || call.name !== name || !eligible(call) || !call.description) return;
		const group = call.group;
		(group.revision ??= controls.signal(0))();
		return {
			call, open: call.open, kind: group.kind, description: call.description, read: call.read,
			bulk: group.first === call && group.count > 1
				? { label: `all ${group.count} ${plurals[group.kind]}`, open: group.all } : undefined,
		};
	}

	function toggle(id: string, bulk: boolean) {
		const call = visibleCalls()!.get(id)!;
		const group = call.group!;
		const open = bulk ? !group.all : !call.open;
		group.follow = bulk && open;
		for (const member of group.members) {
			if ((!bulk && member !== call) || !eligible(member) || member.open === open) continue;
			member.open = open;
			if (!open) member.read = undefined;
			changed.add(member.id);
		}
		dirty.add(group);
		flush();
	}

	pi.on("session_start", async (event, ctx) => {
		if (!interactive(ctx)) return;
		rebuild(event, ctx);
		detach = await connect(mount, ctx, resolve, toggle, available => {
			controls = available;
			focusRevision = controls.signal(0);
		});
	});
	pi.on("session_switch", rebuild);
	pi.on("session_branch", rebuild);
	pi.on("session_tree", rebuild);
	pi.on("session_compact", rebuild);
	pi.on("session_clear", rebuild);
	pi.on("session_shutdown", () => {
		detach?.();
		detach = undefined;
		focusRevision = controls = ui = undefined;
		calls.clear();
		children.clear();
		focused = undefined;
		reset();
	});

	// The main runner does not receive child tool events. Derive each child row
	// from the projected block, not draw order (which is not chronological).
	function childCall(session: string, id: string, name: string): Call | undefined {
		const kind = category(name);
		if (!kind) return;
		let rows = children.get(session);
		if (!rows) children.set(session, rows = new Map());
		const previous = rows.get(id);
		if (previous?.name === name) return previous;
		const call: Call = { id, name, intent: "", status: "success", recorded: true, open: false };
		call.group = { kind, members: [call], first: call, count: 1, all: false, follow: false };
		rows.set(id, call);
		return call;
	}

	function present(block: TranscriptBlock, session?: string): TranscriptPresentation {
		if (!ui || block.type !== "toolCall") return;
		if (ui.getToolsExpanded() || opening || block.toolName === "ask") return "full";
		const { id, toolName } = block;
		const actual = outcome(toolName, block.isError, block.result?.details);
		const call = session === undefined ? calls.get(id) : childCall(session, id, toolName);
		const status = session !== undefined || actual !== "success" ? actual : call?.status ?? early.get(id)?.status;
		if (session !== undefined && call) {
			call.status = actual;
			if (actual !== "success") call.read = undefined;
		}
		if (status === "Not run" || status === "Interrupted") return { compact: { label: status + " · " + short(toolName) } };
		if (!id?.trim() || (status && status !== "success" && status !== "pending")) return;
		if (!call) {
			if (composing && !status && block.isPartial && !block.result && !running.has(id) && category(toolName)) return "hidden";
			return;
		}
		if (!call.group || call.name !== toolName) return;
		call.description = describe(call, block.args);
		const label = call.group.kind.padEnd(9) + call.description;
		if (!controls?.enabled()) return { compact: { label } };
		if (call.open) {
			if (toolName !== "read" || !controls.grouped(block.args)) return "full";
			// A native full presentation would merge adjacent reads and lose their keys.
			call.read = block;
		}
		const span = { t: label, [summary]: id };
		return { compact: { label: [span] } };
	}
	pi.registerTranscriptPresenter(present, { focusedSubagents: true });

	pi.registerCommand("quiet-details", {
		description: "Toggle all tool details, including scrollback",
		handler: async (_args, ctx) => {
			if (!ui || !interactive(ctx)) return;
			const expand = !ctx.ui.getToolsExpanded();
			// Refresh while folded: expanded reads bypass presenters. Keep Ctrl+O
			// and this command on one global flag, separate from local choices.
			if (!expand) ctx.ui.setToolsExpanded(false);
			opening = expand;
			try { ctx.ui.refreshTranscript([...(visibleCalls()?.keys() ?? [])]); }
			finally { opening = false; }
			if (expand) ctx.ui.setToolsExpanded(true);
		},
	});
}

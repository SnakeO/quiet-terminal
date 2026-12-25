import type {
	ExtensionAPI, ExtensionContext, MessageEndEvent, TranscriptBlock, TranscriptPresentation,
} from "@oh-my-pi/pi-coding-agent";
import type { Signal } from "@oh-my-pi/pi-tui/reactive";
import { attach, connect, type Controls, type Member, summary } from "./terminal";

const plurals = {
	Read: "reads", Search: "searches", Command: "commands", Eval: "evaluations", Plan: "plan updates", MCP: "MCP calls",
	Write: "writes", Task: "tasks", Wait: "waits", Open: "opens",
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
	why?: string;
	result?: string;
	localResult?: string;
	afterTool?: boolean;
	mcpRun?: { server: string; calls: Call[] };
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

function category(name: string, intent?: string): Category | undefined {
	switch (name) {
		case "read": return "Read";
		case "grep": case "glob": case "find": case "web_search": return "Search";
		case "bash": return "Command";
		case "eval": return "Eval";
		case "todo": return "Plan";
		// Preserve native cards on older sessions and calls without an explanation.
		case "write": return intent?.includes(": ") ? "Write" : undefined;
		case "task": return intent?.includes(": ") ? "Task" : undefined;
		case "wait": return intent?.includes(": ") ? "Wait" : undefined;
		case "open_in_omp": return intent?.includes(": ") ? "Open" : undefined;
		default: return name.startsWith("mcp__") ? "MCP" : undefined;
	}
}

const guidance = [
	"Quiet Terminal: In each tool's `i` (eval: `title`), write `Brief label: reason`. Start the 2–6-word label with a capitalized present participle. Say briefly in plain English why this action helps the user.",
	"On your very next response after tools, before more calls or an answer, start with one public plain-text line per call: `Result 1: …`, `Result 2: …` etc. Number from 1 in the previous batch's call order, not completion order. Separate these lines from other prose with a blank line.",
	"Give one short fact (up to 96 characters) directly supported by each output: what it showed, changed, or why it failed. Include failures and uncertainty; never assume success. No raw dumps, private data, secrets or hidden reasoning in labels, reasons or results.",
	"Otherwise skip routine narration. Keep questions, warnings and final answers complete. Respect exact user-requested output formats.",
].join(" ");
const resultsEntry = "quiet-terminal.results.v1";
const intentLimit = 96 + 2 + 96; // label, colon-space, reason
type Report = { id: string; text: string };

function short(text: unknown, limit = 96) {
	if (typeof text !== "string") return "";
	const line = Bun.stripANSI(text).replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
	if (line.length <= limit) return line;
	let end = 0;
	for (let i = 0; i < limit - 1 && end < line.length; i++) end += line.codePointAt(end)! > 0xffff ? 2 : 1;
	return end >= line.length ? line : line.slice(0, end) + "…";
}

// Only the presenter's display projection supplies paths and tool arguments.
function describe(call: Call, args: unknown) {
	const a = args as Record<string, unknown> | undefined;
	// Split only colon-space, not a URL or file:line. Bound each field independently.
	const source = (call.name === "eval" && short(a?.title, intentLimit)) || short(a?.i, intentLimit) || call.intent;
	const colon = source.indexOf(": ");
	call.why = colon > 0 ? short(source.slice(colon + 2)) : undefined;
	const intent = short(call.why ? source.slice(0, colon) : source);
	switch (call.name) {
		case "read": {
			const target = a?.path ?? a?.file_path;
			if (typeof target !== "string" || !target) return intent || "File";
			const path = target.replace(/^(https?:\/\/)(?:[^/]*@)?([^?#]*).*$/i, "$1$2");
			const parts = path.replace(/\/$/, "").split("/");
			const tail = parts.slice(-2).join("/");
			const file = short(tail.length > 88 ? parts.at(-1) : tail);
			return call.why && file && intent !== file ? `${intent} · ${file}` : file || intent || "File";
		}
		case "bash": {
			if (intent) return intent;
			const command = typeof a?.command === "string" && /^\s*([\w.-]+)(?:\s|$)/.exec(a.command);
			return command ? `Running ${short(command[1])}` : "Running shell command";
		}
		case "eval": return intent || (a?.language === "py" ? "Running Python" : "Running JavaScript");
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

function count(n: number, singular: string, plural = singular + "s") {
	return `${n} ${n === 1 ? singular : plural}`;
}

type DisplayResult = NonNullable<Extract<TranscriptBlock, { type: "toolCall" }>["result"]>;

// Preview projected text only, never raw cell output, code or shell arguments.
function preview(result: DisplayResult) {
	let text = "";
	for (const part of result.content ?? []) {
		if (!part || typeof part !== "object" || !("type" in part) || part.type !== "text" ||
			!("text" in part) || typeof part.text !== "string") continue;
		const body = Bun.stripANSI(part.text).replace(/^\s*\[took [\d.]+s\]\s*$/gm, "").trim();
		if (!body || body === "(no output)") continue;
		const clean = short(body, 160);
		if (/PRIVATE KEY|password|secret|bearer\s|token\b|api[_-]?key|authorization|cookie|:\/\/[^/\s]+@|[a-z0-9_+/=-]{32,}/i.test(clean))
			return "Sensitive output hidden";
		text += (text ? " · " : "") + clean;
		if (text.length >= 96) break;
	}
	return short(text);
}

function localResult(name: string, result: DisplayResult): string {
	const d = result.details as {
		outputIncomplete?: boolean; changes?: unknown[]; changesOmitted?: number;
		cells?: { status: string }[]; images?: unknown[];
		phases?: { tasks: { status: string }[] }[]; uncommitted?: string;
		totalLines?: number; fileSize?: number; isDirectory?: boolean;
		matchCount?: number; fileCount?: number; hits?: unknown[]; truncated?: boolean;
	} | undefined;
	switch (name) {
		case "bash": case "eval": {
			const cells = name === "eval" && Array.isArray(d?.cells) ? d.cells : undefined;
			if (cells?.some(cell => cell.status === "error")) return "Evaluation reported an error";
			let text = preview(result);
			const changed = (d?.changes?.length ?? 0) + (d?.changesOmitted ?? 0);
			if (Number.isSafeInteger(changed) && changed > 0) text += `${text ? " · " : ""}${count(changed, "file")} changed`;
			if (Array.isArray(d?.images) && d.images.length) text += `${text ? " · " : ""}${count(d.images.length, "image")}`;
			if (d?.outputIncomplete) return text ? `${short(text, 76)} · output incomplete` : "Output incomplete";
			return short(text) || "No output";
		}
		case "todo": {
			if (d?.uncommitted) return "Plan update not saved";
			if (!Array.isArray(d?.phases)) return "Plan returned";
			let done = 0, open = 0;
			for (const phase of d.phases) {
				for (const task of phase.tasks) {
					if (task.status === "completed") done++;
					else if (task.status !== "abandoned") open++;
				}
			}
			return `${done} done · ${open} open`;
		}
		case "read":
			if (d?.isDirectory) return "Listed directory";
			if (typeof d?.totalLines === "number") return `File has ${count(d.totalLines, "line")}`;
			if (typeof d?.fileSize === "number") return `File size: ${count(d.fileSize, "byte")}`;
			return "Read completed";
		case "grep": case "glob": case "find": {
			const matches = Array.isArray(d?.hits) ? d.hits.length : d?.matchCount;
			const text = typeof matches === "number" ? count(matches, "match", "matches") :
				typeof d?.fileCount === "number" ? count(d.fileCount, "file") : "Search completed";
			return d?.truncated ? text + " · truncated" : text;
		}
		default: return "Call completed";
	}
}

function eligible(call: Call) {
	return call.status === "pending" || call.status === "success" || (call.status === "error" && !!call.result);
}

function reportable(call?: Call): call is Call & { group: Group } {
	return !!call?.group && call.recorded && !call.result && (call.status === "success" || call.status === "error");
}

export default function quietTerminal(pi: ExtensionAPI, mount = attach): void {
	if (typeof pi.registerTranscriptPresenter !== "function") return;
	function interactive(ctx: ExtensionContext): boolean {
		return ctx.mode === "tui" && ctx.hasUI && ctx.agent.kind === "main";
	}

	type Message = MessageEndEvent["message"];
	let detach: (() => void) | undefined;
	let controls: Controls | undefined;
	let ui: ExtensionContext["ui"] | undefined;
	let composing = false;
	let opening = false;
	let tail: { count: number; groups: Map<Category, Group>; last?: Call } | undefined;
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
	const early = new Map<string, { name: string; status: Outcome; recorded: boolean }>();
	// Only live, prompted turns can consume a result prefix. Keep native/invalid
	// slots too: model ordinals refer to declarations, never completion order.
	let batch: (Call | undefined)[] | undefined;
	const dirty = new Set<Group>();
	const changed = new Set<string>();

	pi.on("before_agent_start", (event, ctx) => {
		if (!interactive(ctx) || event.reason !== "prompt") return;
		batch = [];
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
			if (group.kind !== "MCP" && group.first === first && group.count === count && group.all === all) continue;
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

	function applyReports(reports: Report[]) {
		for (const row of reports) {
			const call = calls.get(row?.id);
			if (!reportable(call) || !row.text || short(row.text) !== row.text) continue;
			call.result = row.text;
			changed.add(call.id);
			if (call.status === "error") dirty.add(call.group);
			// The heading may be unchanged, especially when already expanded.
			call.group.revision?.update(n => n + 1);
		}
	}

	pi.on("assistant_message", ({ message }, ctx) => {
		if (!interactive(ctx) || !batch?.length || !ui || ui.getToolsExpanded() || typeof pi.appendEntry !== "function") return;
		if (message.stopReason === "aborted" || message.stopReason === "error" || message.stopReason === "length") return;
		const { content } = message;
		const first = content.find(part => part.type === "text" || part.type === "toolCall" || part.type === "image");
		if (first?.type !== "text" || !first.text.startsWith("Result ")) return;

		// Require a dedicated leading paragraph. Never consume a whole answer,
		// quoted prose, or a result-like line later in a message.
		const separator = /\r?\n\r?\n/.exec(first.text);
		const head = first.text.slice(0, separator?.index);
		const rest = separator ? first.text.slice(separator.index + separator[0].length) : "";
		if (!rest.trim() && !content.some(part => part.type === "toolCall" ||
			(part !== first && part.type === "text" && part.text.trim()))) return;
		const reports: Report[] = [];
		const keep: string[] = [];
		const ordinals = new Set<number>();
		for (const line of head.trimEnd().split("\n")) {
			const match = /^Result ([1-9]\d*): ([^\r\n]+)\r?$/.exec(line);
			if (!match) return;
			const index = Number(match[1]) - 1;
			if (ordinals.has(index)) return;
			ordinals.add(index);
			const call = batch[index];
			const text = match[2];
			if (reportable(call) && short(text) === text) reports.push({ id: call.id, text });
			else keep.push(line);
		}
		if (!reports.length) return;
		const text = keep.length ? keep.join("\n") + first.text.slice(head.length) : rest;
		// Persist only the public rows, outside model history, before removing
		// them. An append failure leaves the original message with the host.
		pi.appendEntry(resultsEntry, reports);
		applyReports(reports);
		flush();
		return { content: content.map(part => part === first ? { ...part, text } : part) };
	});

	function settle(id: string, name: string, status: Outcome, recorded: boolean) {
		if (!id) return;
		running.delete(id);
		const call = calls.get(id);
		if (!call) {
			const previous = early.get(id);
			if (!previous?.recorded && (previous?.status !== status || recorded)) {
				early.set(id, { name, status, recorded });
				changed.add(id);
			}
			return;
		}
		if (call.name !== name || call.recorded || call.status === "ambiguous") return;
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
		const kind = category(name, intent);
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
		const previousResult = early.get(id);
		const result = previousResult?.name === name ? previousResult : undefined;
		early.delete(id);
		const call: Call = {
			id, name, group, intent: short(intent, intentLimit), open: group?.follow ?? false,
			status: result?.status ?? "pending", recorded: result?.recorded ?? false,
		};
		calls.set(id, call);
		if (!result) pending.add(call);
		if (group && tail) {
			call.afterTool = !!tail.last;
			if (group.kind === "MCP") {
				const server = short(name.split("__", 2)[1]);
				const previous = tail.last?.mcpRun;
				call.mcpRun = previous?.server === server ? previous : { server, calls: [] };
				call.mcpRun.calls.push(call);
			}
			tail.last = call;
			group.members.push(call);
			dirty.add(group);
		}
		return call;
	}

	function reduce(message: Message) {
		if (message.role === "toolResult") {
			settle(message.toolCallId, message.toolName, outcome(message.toolName, message.isError, message.details), true);
		} else if (message.role === "assistant") {
			composing = false;
			if (seen.has(message)) return;
			seen.add(message);
			if (batch) batch.length = 0;
			for (const part of message.content) {
				if (part.type === "toolCall") {
					const call = append(part.id, part.name, part.intent || short(part.arguments?.i, intentLimit));
					batch?.push(call);
				} else if (part.type === "image" || (part.type === "text" && part.text.trim())) tail = undefined;
			}
		} else {
			if (message.role === "user" && batch) batch.length = 0;
			tail = undefined;
		}
	}

	function finish() {
		batch = undefined;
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
		settle(event.toolCallId, event.toolName, outcome(event.toolName, event.isError, result?.details), false);
		flush();
	});
	pi.on("agent_end", (_event, ctx) => {
		if (!interactive(ctx)) return;
		finish();
		flush();
	});

	function reset() {
		batch = undefined;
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
		const resume = event.type === "session_compact" && batch !== undefined;
		const old = calls;
		calls = new Map();
		reset();
		ui = ctx.ui;
		for (const entry of ctx.sessionManager.getBranch()) {
			switch (entry.type) {
				case "message": reduce(entry.message); break;
				case "custom":
					if (entry.customType === resultsEntry && Array.isArray(entry.data)) applyReports(entry.data);
					break;
				case "custom_message": case "branch_summary": case "reset_boundary": case "compaction":
					tail = undefined;
			}
		}
		finish();
		if (resume) batch = [];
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
		const run = call.mcpRun;
		// Collapse only consecutive successes from one server. A failure, a
		// pending call or a local disclosure leaves each action addressable.
		const folded = run && run.calls.every(item => item.status === "success" && !item.open);
		return {
			call, open: call.open, kind: group.kind, description: call.description, read: call.read,
			afterTool: call.afterTool, failed: call.status === "error",
			mcp: run && { server: run.server, count: folded ? run.calls.length : 1, absorbed: !!folded && run.calls[0] !== call },
			why: call.why, result: call.result ?? call.localResult,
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
	function childCall(session: string, id: string, name: string, args: unknown): Call | undefined {
		const kind = category(name, short((args as { i?: unknown } | undefined)?.i, intentLimit));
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
		const call = session === undefined ? calls.get(id) : childCall(session, id, toolName, block.args);
		const status = session !== undefined || actual !== "success" ? actual : call?.status ?? early.get(id)?.status;
		if (session !== undefined && call) {
			call.status = actual;
			if (actual !== "success") call.read = undefined;
		}
		if (status === "Not run" || status === "Interrupted") return { compact: { label: status + " · " + short(toolName) } };
		const failed = status === "error" && call?.status === "error" && !!call.result;
		if (!id?.trim() || (status && status !== "success" && status !== "pending" && !failed)) return;
		if (!call) {
			if (composing && !status && block.isPartial && !block.result && !running.has(id) && category(toolName)) return "hidden";
			return;
		}
		if (!call.group || call.name !== toolName) return;
		call.description = (failed ? "Failed · " : "") + describe(call, block.args);
		const label = call.group.kind.padEnd(9) + call.description;
		// Use only final, projected results. Never mark a streaming frame as done
		// or let the fallback take the slot reserved for the next public report.
		call.localResult = !call.result && status === "success" && block.result && !block.isPartial
			? localResult(toolName, block.result) : undefined;
		if (!controls?.enabled()) {
			const result = call.result ?? call.localResult;
			if (!call.why && !result) return { compact: { label } };
			const rows: string[] = [];
			if (call.why) rows.push(`Why: ${call.why}`);
			if (result) rows.push(`Result: ${result}`);
			return { compact: { label, rows } };
		}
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

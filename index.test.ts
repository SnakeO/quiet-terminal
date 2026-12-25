import { expect, test } from "bun:test";
import type { ExtensionAPI, TranscriptBlock, TranscriptPresentation } from "@oh-my-pi/pi-coding-agent";
import quietTerminal from "./index";
import type { attach, Controls } from "./terminal";
import type { UiNode } from "@oh-my-pi/pi-tui/node";
import type { Painter, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import type { Widget, WidgetContext } from "@oh-my-pi/pi-tui/term/widgets";

type Tool = { type: "toolCall"; id: string; name: string; intent?: string; arguments: object };
function call(id: string, name = "read", intent?: string, args: object = { path: `${id}.ts` }): Tool {
	return Object.freeze({ type: "toolCall", id, name, intent, arguments: Object.freeze(args) });
}
function assistant(...content: unknown[]) {
	return Object.freeze({ role: "assistant", content: Object.freeze(content) });
}
function result(tool: Tool, details: unknown = {}, isError = false, text = "PRIVATE") {
	return Object.freeze({ role: "toolResult", toolCallId: tool.id, toolName: tool.name, isError, details,
		content: Object.freeze([{ type: "text", text }]) });
}
function branch(...messages: unknown[]) {
	return messages.map(message => ({ type: "message", message }));
}

function driver(mode = "tui", kind = "main", hasUI = true, mount: typeof attach = async () => undefined) {
	let expanded = false;
	let history: unknown[] = [];
	const entries: { type: "custom"; customType: string; data: unknown }[] = [];
	const frames: { ids: string[]; expanded: boolean }[] = [];
	const ctx = { mode, hasUI, agent: { kind }, sessionManager: { getBranch: () => history }, ui: {
		getToolsExpanded: () => expanded,
		setToolsExpanded: (value: boolean) => { expanded = value; },
		refreshTranscript: (ids: string[]) => frames.push({ ids, expanded }),
	} };
	type EventHandler = (event: object, context: typeof ctx) => unknown;
	const hooks = new Map<string, EventHandler>();
	let present!: (block: TranscriptBlock, session?: string) => TranscriptPresentation;
	let focused: string | undefined;
	let toggle!: (args: string, context: typeof ctx) => Promise<void>;
	quietTerminal({
		on(name: string, handle: EventHandler) { hooks.set(name, handle); },
		appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
		registerTranscriptPresenter(fn: typeof present, options?: { focusedSubagents?: boolean }) {
			present = options?.focusedSubagents ? fn : block => fn(block);
		},
		registerCommand(name: string, command: { handler: typeof toggle }) {
			if (name === "quiet-details") toggle = command.handler;
		},
	} as unknown as ExtensionAPI, mount);
	function emit(type: string, event: object = {}) {
		return hooks.get(type)?.(Object.freeze({ type, ...event }), ctx);
	}
	function rebuild(entries: unknown[], type = "session_switch") {
		history = entries;
		emit(type);
	}
	function send(message: unknown) { emit("message_end", { message }); }
	function execution(tool: Tool, details: unknown = {}, isError = false) {
		emit("tool_execution_end", { toolCallId: tool.id, toolName: tool.name, isError, result: { details } });
	}
	function presentation(tool: Tool, frame: object = {}) {
		return present(Object.freeze({ type: "toolCall" as const, toolName: tool.name, id: tool.id,
			args: tool.arguments, isError: false, isPartial: false, ...frame }), focused);
	}
	function row(tool: Tool, frame: object = {}) {
		const answer = presentation(tool, frame);
		if (typeof answer !== "object") return answer ?? "native:" + tool.id;
		const label = answer.compact.label;
		return typeof label === "string" ? label : label?.map(span => span.t).join("");
	}
	function rows(tools: Tool[]) { return tools.map(t => row(t)).filter(text => text !== "hidden"); }
	emit("session_start");
	function focus(session?: string) {
		focused = session;
		emit("agent_view_changed", { agentId: session, sessionId: session ?? "main" });
	}
	function prompt() { emit("before_agent_start", { reason: "prompt", systemPrompt: [] }); }
	function rewrite(message: unknown) {
		return (emit("assistant_message", { message }) as { content: unknown[] } | undefined)?.content;
	}
	function details(tool: Tool) {
		const answer = presentation(tool);
		return typeof answer === "object" ? answer.compact.rows : undefined;
	}
	return { emit, send, execution, rebuild, row, rows, frames, present, presentation, focus, ui: ctx.ui, toggle: () => toggle("", ctx),
		prompt, rewrite, details, entries };
}

test("one row per declaration in order, not completion order or message count", () => {
	const d = driver();
	const tools = [
		call("a", "read", "Inspecting source", { path: "/tmp/private/ui/index.ts:3-5" }),
		call("b", "bash", "Running tests"), call("c", "read", undefined, { file_path: "index.test.ts" }),
		call("d", "eval", "Running JavaScript", { title: "Checking labels", code: "SECRET" }),
		call("e", "bash", undefined, { i: "Checking status", command: "git status" }),
		call("f", "eval", undefined, { language: "py", code: "SECRET" }),
	];
	const first = assistant(...tools.slice(0, 3));
	d.send(first);
	d.send(first);
	d.send(assistant({ type: "thinking", thinking: "hidden" }, ...tools.slice(3)));
	const labels = ["Read     ui/index.ts:3-5", "Command  Running tests", "Read     index.test.ts",
		"Eval     Checking labels", "Command  Checking status", "Eval     Running Python"];
	expect(d.rows(tools)).toEqual(labels);
	for (const i of [4, 2, 0, 1, 5, 3]) {
		d.execution(tools[i]);
		d.send(result(tools[i]));
		const frames = d.frames.length;
		d.execution(tools[i], { exitCode: 1 }, true);
		d.send(result(tools[i]));
		expect(d.frames.length).toBe(frames);
		expect(d.rows(tools)).toEqual(labels);
	}
	d.rebuild(branch(first, assistant(...tools.slice(3)), ...tools.map(t => result(t))));
	expect(d.rows(tools)).toEqual(labels);
});

test("use projected paths and safe one-line intent, never code or shell arguments", () => {
	const d = driver();
	const a = call("a"), b = call("b", "bash", "  Checking \u0000 \n\u001b[31mfiles\u001b[0m ");
	const c = call("c", "bash", undefined, { command: "git -c token=SECRET" });
	const e = call("e", "eval", "Inspecting cells", { code: "SECRET" });
	d.send(assistant(a,b,c,e));
	expect(d.row(a, { args: { path: "https://user:secret@example.org/f.txt?token=SECRET" } })).toBe("Read     example.org/f.txt");
	expect(d.row(a, { args: { path: "src/REDACTED.ts" } })).toBe("Read     src/REDACTED.ts");
	expect(d.rows([b,c,e])).toEqual(["Command  Checking files", "Command  Running git", "Eval     Inspecting cells"]);
	expect(d.row(b, { args: { i: "x".repeat(200) } })).toBe("Command  " + "x".repeat(95) + "…");
	const g = call("g", "grep", "Finding users"), p = call("p","todo"), m = call("m","mcp__tools__list");
	d.send(assistant(g,p,m));
	expect(d.rows([g,p,m])).toEqual(["Search   Finding users", "Plan     Updating plan", "MCP      tools · list"]);
});

test("reasons use projected intent or eval title and keep file selectors out of the split", () => {
	const d = driver();
	const read = call("r", "read", "Reading config: Find who chooses the port.", { path: "/tmp/src/settings.ts:10" });
	const ev = call("e", "eval", "Not used", { title: "Counting ports: Check for duplicate bindings.", code: "PRIVATE" });
	const sh = call("s", "bash", undefined, { i: "Checking port: See whether another server is listening." });
	const ref = call("u", "grep", "Finding https://host:42");
	d.send(assistant(read, ev, sh, ref));
	expect(d.rows([read, ev, sh, ref])).toEqual(["Read     Reading config · src/settings.ts:10", "Eval     Counting ports",
		"Command  Checking port", "Search   Finding https://host:42"]);
	expect(d.details(read)).toEqual(["Why: Find who chooses the port."]);
	expect(d.details(ev)).toEqual(["Why: Check for duplicate bindings."]);
	expect(d.details(sh)).toEqual(["Why: See whether another server is listening."]);
	expect(d.details(ref)).toBeUndefined();
});

test("next public results follow declarations, preserve native rows and replay after compaction", () => {
	const d = driver();
	const a = call("a", "bash", "Checking build: Find the failing step."), b = call("b", "edit"), c = call("c");
	const prior = [assistant(a, b, c), result(c), result(b), result(a, { exitCode: 1 })];
	d.prompt();
	for (const message of prior) d.send(message);
	const thinking = { type: "thinking", thinking: "PRIVATE" };
	const next = call("next");
	const lines = { type: "text", text: "Result 1: Missing compiler.\nResult 2: Updated config.\nResult 3: Found the port." };
	const updated = d.rewrite(assistant(thinking, lines, next))!;
	expect(updated).toEqual([thinking, { type: "text", text: "Result 2: Updated config." }, next]);
	expect(updated[0]).toBe(thinking);
	expect(updated[2]).toBe(next);
	expect(d.row(a)).toBe("Command  Failed · Checking build");
	expect(d.details(a)).toEqual(["Why: Find the failing step.", "Result: Missing compiler."]);
	expect(d.details(c)).toEqual(["Result: Found the port."]);
	expect(JSON.stringify(d.entries)).not.toMatch(/PRIVATE|Updated config/);
	d.rebuild([...branch(...prior), ...d.entries, ...branch(assistant(...updated))], "session_compact");
	expect(d.details(a)?.at(-1)).toBe("Result: Missing compiler.");
	expect(d.details(c)).toEqual(["Result: Found the port."]);
	expect(d.row(b)).toBe("native:b");
});

test("only a completed, immediate batch consumes a dedicated prefix, never a standalone answer", () => {
	const d = driver();
	const a = call("a");
	const text = (text: string) => assistant({ type: "text", text });
	const answer = "The port is 8080.\n\nResult 1: Keep this example.";
	const message = text("Result 1: Found port 8080.\n\n" + answer);
	d.prompt();
	d.send(assistant(a));
	d.execution(a);
	expect(d.rewrite(message)).toBeUndefined();
	d.send(result(a));
	for (const other of [answer, "Result 1: The only answer.", "Result 1: One\nResult 1: Two\n\nAnswer",
		"Result 2: No such call\n\nAnswer", "Result 1: Code\nnot a result\n\nAnswer"]) {
		expect(d.rewrite(text(other))).toBeUndefined();
	}
	expect(d.entries).toEqual([]);
	expect(d.rewrite(message)).toEqual([{ type: "text", text: answer }]);
	d.send(text(answer));
	const b = call("b");
	d.send(assistant(b));
	d.send(result(b));
	d.send(assistant(call("c")));
	expect(d.rewrite(message)).toBeUndefined();
	expect(d.details(b)).toBeUndefined();
	d.rebuild(branch(assistant(a), result(a)));
	expect(d.rewrite(message)).toBeUndefined();
	expect(d.details(a)).toBeUndefined();
});

test("errors and background work stay native, skips remain visible, canonical outcomes win", () => {
	const d = driver();
	const cases = [
		{ exitCode: 7 }, { executed: false, source: "interrupt_skipped" }, { __interrupted: true },
		{ source: "interrupt_skipped" }, { async: { state: "running" } }, { backgroundJobs: ["job"] }, { timedOut: true }, {},
	];
	const failed = cases.map((_, i) => call(String(i), "bash"));
	d.send(assistant(...failed));
	for (const [i, details] of cases.entries()) {
		const isError = i === 7;
		d.execution(failed[i]);
		const shown = d.row(failed[i], { isError, result: { details } });
		d.send(result(failed[i], details, isError));
		d.execution(failed[i]);
		expect(d.row(failed[i])).toBe(shown);
	}
	const separate = ["native:0", "Not run · bash", "Interrupted · bash", "Interrupted · bash", "native:4", "native:5", "native:6", "native:7"];
	expect(d.rows(failed)).toEqual(separate);
	d.rebuild(branch(assistant(...failed), ...failed.map((t, i) => result(t, cases[i], i === 7))));
	expect(d.rows(failed)).toEqual(separate);
});

test("partial, early, repeated, absent and abandoned IDs never borrow a different row", () => {
	const d = driver();
	const old = call("transient"), a = call("a"), b = call("b"), c = call("c");
	const partial = { isPartial: true };
	expect(d.row(old, partial)).toBe("native:transient");
	d.emit("message_start", { message: assistant() });
	expect(d.row(old, partial)).toBe("hidden");
	expect(d.row(old, { ...partial, isError: true })).toBe("native:transient");
	expect(d.row(old, { ...partial, result: { content: [] } })).toBe("native:transient");
	expect(d.row(call(""), partial)).toBe("native:");
	expect(d.row(call("q", "ask"), partial)).toBe("full");
	d.emit("tool_execution_start", { toolCallId: a.id });
	expect(d.row(a, partial)).toBe("native:a");
	d.send(result(b));
	d.execution(b, {}, true);
	d.send(assistant(a, b, c));
	expect(d.row(old, partial)).toBe("native:transient");
	d.send(result(a));
	d.emit("agent_end");
	expect(d.rows([a,b,c])).toEqual(["Read     a.ts", "Read     b.ts", "native:c"]);
	d.send(assistant(call("a"), call("")));
	expect(d.rows([a,b,c])).toEqual(["native:a", "Read     b.ts", "native:c"]);
	for (const name of ["write", "task", "wait", "unknown"]) expect(d.row(call(name, name))).toBe("native:" + name);
	for (const type of ["message", "event", "future"]) {
		expect(d.present({ type, id: "b", message: { customType: "lsp-late-diagnostic" } } as unknown as TranscriptBlock)).toBeUndefined();
	}
});

test("global toggles share one state including new calls and in-flight results", async () => {
	const d = driver();
	const tools = [call("a"), call("b"), call("e", "edit")];
	d.send(assistant(...tools));
	d.send(result(tools[0]));
	for (let i = 0; i < 2; i++) {
		await d.toggle();
		expect(d.frames.at(-1)).toEqual({ ids: ["a", "b", "e"], expanded: false });
		expect(d.ui.getToolsExpanded()).toBe(true);
		if (!i) d.send(result(tools[1]));
		expect(d.rows(tools)).toEqual(["full","full","full"]);
		if (i) d.ui.setToolsExpanded(false);
		else await d.toggle();
		expect(d.ui.getToolsExpanded()).toBe(false);
		expect(d.rows(tools)).toEqual(["Read     a.ts","Read     b.ts","native:e"]);
	}
	d.ui.setToolsExpanded(true);
	await d.toggle();
	expect(d.ui.getToolsExpanded()).toBe(false);
	d.emit("session_shutdown");
	expect(d.row(call("q", "ask"))).toBe("native:q");
});

function terminal(themeName = "titanium") {
	let enabled = true, previews = true;
	let paint!: Painter, mouse!: NonNullable<Widget["mouse"]>;
	const paints: Array<[string, string]> = [];
	const controls = {
		enabled: () => enabled,
		grouped: () => true,
		signal(value: number) {
			return Object.assign(() => value, { update: (fn: (n: number) => number) => { value = fn(value); } });
		},
	} as Controls;
	const d = driver("tui", "main", true, async (_ctx, bind) => {
		({ paint, mouse } = bind({ visibleWidth: Bun.stringWidth, truncate: (s, w, _ellipsis, pad) => pad ? s.slice(0, w).padEnd(w) : s.slice(0, w) },
			controls, () => previews, node => {
				const props = node.props() as { name: string; collapsed: boolean; term: { cellsExpanded?: boolean; expanded?: boolean; previews?: { text: string }[] } };
				const expanded = props.name === "eval" ? props.term.cellsExpanded : props.term.expanded;
				return { rows: [props.term.previews?.[0]?.text ?? (expanded && !props.collapsed ? "all lines" : "native")] };
			}));
		return undefined;
	});
	function card(tool: Tool, frame = {}, width = 80, answer = d.presentation(tool, frame)) {
		const name = tool.name;
		const label = typeof answer === "object" ? answer.compact.label : undefined;
		const term = name === "read" ? { look: "read-group", presented: { label, path: "file.txt", status: "success" } } :
			{ compact: answer === "full" ? undefined : "label" };
		const node = { key: () => "c" + tool.id, props: () => ({ name, target: label, key: name === "read" ? undefined : tool.id, term }) } as unknown as UiNode;
		const color = (style: string, s: string) => { paints.push([style, s]); return s; };
		const cx = { width, theme: { name: themeName, fg: color, bg: color, style: color } } as unknown as PaintContext;
		const block = paint(node, cx);
		function press(event: Partial<Parameters<typeof mouse>[1]> = {}, index = 0) {
			const hit = block.hits![index];
			return mouse(node, { row: 0, col: hit.col, action: "press", button: "left", mods: [], ...event },
				{ row: 0, col: hit.col }, {} as WidgetContext, hit);
		}
		return { ...block, press };
	}
	return { ...d, card, paints, disable: () => { enabled = false; }, hideReads: () => { previews = false; } };
}

test("Hearth keeps shell arguments private and aligns the disclosure with the shortened Bash title", () => {
	const d = terminal("hearth");
	const sh = call("sh", "bash", "Checking file: Confirm the write.", { command: "echo PRIVATE" });
	const done = result(sh, {}, false, "(no output)");
	d.send(assistant(sh));
	d.send(done);
	const card = d.card(sh, { result: done });
	expect(card.rows).toEqual(["● Bash(Checking file)", "  └  (No output)"]);
	expect(card.hits![1]).toMatchObject({ col: 2, width: 4, row: 0 });
	expect(card.press({}, 1)).toBe(true);
	expect(d.card(sh).rows).toContain("  └  Confirm the write.");
	expect(d.card(sh).rows).toContain("all lines");
});

test("Hearth folds only adjacent completed calls to one server and unfolds them in place", () => {
	const d = terminal("hearth");
	const a = call("a", "mcp__vme__state"), b = call("b", "mcp__vme__hosts"), c = call("c", "mcp__other__list");
	const sh = call("sh", "bash", "Waiting");
	const e = call("e", "mcp__vme__hosts");
	d.send(assistant(a, b, c, sh, e));
	for (const t of [a, b, c, sh, e]) d.send(result(t));
	const head = d.card(a);
	expect(head.rows).toEqual(["  Called vme 2 times (ctrl+o to expand)"]);
	expect(d.card(b).rows).toEqual([]);
	expect(d.card(c).rows.at(-1)).toBe("  Called other (ctrl+o to expand)");
	expect(d.card(e).rows.at(-1)).toBe("  Called vme (ctrl+o to expand)");
	expect(head.press({}, 1)).toBe(true);
	expect(d.card(a).rows).toContain("all lines");
	expect(d.card(b).rows.at(-1)).toBe("  Called vme (ctrl+o to expand)");
	expect(d.card(b, {}, 8).rows.every(s => Bun.stringWidth(s) <= 8)).toBe(true);
});

test("completed commands, evals and plans show facts before the next reply and after replay", () => {
	const d = terminal();
	const sh = call("sh", "bash", undefined, { i: "Running checks: Verify the build." });
	const ev = call("ev", "eval", undefined, { title: "Drawing chart: Compare runs." });
	const plan = call("p", "todo", "Updating plan: Record progress.");
	const shell = result(sh, { wallTimeMs: 1250, changes: [{ path: "PRIVATE" }] }, false, "22 pass\n0 fail\n[took 1.25s]");
	const evaluation = result(ev, { cells: [{ status: "complete", durationMs: 37, output: "PRIVATE" }], images: [{}] }, false, "42");
	const tasks = ["completed", "abandoned", "in_progress", "pending"].map(status => ({ status, content: "PRIVATE" }));
	const update = result(plan, { phases: [{ tasks: tasks.slice(0, 2) }, { tasks: tasks.slice(2) }] });
	const messages = [assistant(sh, ev, plan), update, shell, evaluation];
	d.prompt();
	for (const message of messages) d.send(message);
	function checkRows() {
		expect(d.card(sh, { result: shell }).rows.slice(1)).toEqual(["    Why    Verify the build.", "    Result 22 pass 0 fail · 1 file changed"]);
		expect(d.card(ev, { result: evaluation }).rows.slice(1)).toEqual(["    Why    Compare runs.", "    Result 42 · 1 image"]);
		expect(d.card(plan, { result: update }).rows.slice(1)).toEqual(["    Why    Record progress.", "    Result 1 done · 2 open"]);
	}
	checkRows();
	expect(d.entries).toEqual([]);
	d.rebuild(branch(...messages));
	checkRows();
	d.focus("child");
	expect(d.card(plan, { result: update }).rows.at(-1)).toBe("    Result 1 done · 2 open");
	d.disable();
	expect(d.presentation(sh, { result: shell })).toMatchObject({ compact: {
		rows: ["Why: Verify the build.", "Result: 22 pass 0 fail · 1 file changed"],
	} });
});

test("public summaries replace local facts without duplication, including expanded calls", () => {
	const d = terminal();
	const t = call("test", "bash", "Testing parser: Check the suite.");
	const completed = result(t, { wallTimeMs: 50 }, false, "22 pass");
	d.prompt();
	d.send(assistant(t));
	d.send(completed);
	const frame = { result: completed };
	const card = d.card(t, frame);
	expect(card.rows.at(-1)).toBe("    Result 22 pass");
	expect(card.press()).toBe(true);
	expect(d.rewrite(assistant({ type: "text", text: "Result 1: All 22 tests passed.\n\nReady." })))
		.toEqual([{ type: "text", text: "Ready." }]);
	expect(d.card(t, frame).rows.slice(1)).toEqual(["    Why    Check the suite.", "    Result All 22 tests passed.", "all lines"]);
	expect(d.entries[0].data).toEqual([{ id: t.id, text: "All 22 tests passed." }]);
});

test("folded output removes formatting and timing and suppresses credentials", () => {
	const d = terminal();
	const t = call("preview", "bash");
	d.send(assistant(t));
	d.send(result(t));
	const line = (text: string) => d.card(t, { result: result(t, {}, false, text) }).rows.at(-1);
	expect(line("\u001b[31m42\u001b[0m\n\n[took 1.20s]")).toBe("    Result 42");
	expect(line("[took 2.00s]")).toBe("    Result No output");
	expect(line("API_KEY=not-public")).toBe("    Result Sensitive output hidden");
});

test("never claim final success on partial, failed, background or unsaved results", () => {
	const d = terminal();
	const t = call("test", "bash", "Checking output: Verify the command.");
	const plan = call("todo", "todo", "Updating plan: Save changes.");
	d.send(assistant(t, plan));
	const frame = { result: result(t, { wallTimeMs: 10 }) };
	expect(d.card(t, frame).rows).toHaveLength(2);
	d.send(frame.result);
	expect(d.card(t, { ...frame, isPartial: true }).rows).toHaveLength(2);
	expect(d.card(t, { ...frame, isError: true }).rows).toEqual(["native"]);
	expect(d.card(t, { result: result(t, { async: { state: "running" } }) }).rows).toEqual(["native"]);
	const stale = result(plan, { uncommitted: "stale", phases: [] });
	d.send(stale);
	expect(d.card(plan, { result: stale }).rows.at(-1)).toBe("    Result Plan update not saved");
});

test("expanded read previews follow the why and outcome, with metadata scoped to the right call", () => {
	const d = terminal();
	const read = call("a", "read", undefined, { path: "prefs.yml", i: "Reading settings: Identify the default." });
	const write = call("b", "write", undefined, { i: "Saving settings: Keep the selected color.", content: "PRIVATE" });
	d.prompt();
	d.send(assistant(read, write));
	d.send(result(write));
	d.send(result(read));
	d.rewrite(assistant({ type: "text", text: "Result 1: Default blue.\nResult 2: Saved green.\n\nReady." }));
	const frame = { result: { details: { displayContent: { text: "color: blue" } } } };
	const collapsed = d.card(read, frame);
	expect(collapsed.rows).toEqual(["▸ Read     Reading settings · prefs.yml", "    Why    Identify the default.", "    Result Default blue."]);
	expect(collapsed.press()).toBe(true);
	expect(d.card(read, frame).rows.slice(1)).toEqual(["    Why    Identify the default.", "    Result Default blue.", "color: blue"]);
	expect(d.card(write).rows).toEqual(["▸ Write    Saving settings", "    Why    Keep the selected color.", "    Result Saved green."]);
	expect(d.card(write, {}, 18).rows.every(s => Bun.stringWidth(s) <= 18)).toBe(true);
});

test("a reported failure stays marked and opens the native output in place", () => {
	const d = terminal();
	const tool = call("build", "bash", "Checking build: Find the failing step.");
	const next = call("next");
	d.prompt();
	d.send(assistant(tool));
	d.send(result(tool, { exitCode: 1 }, true));
	expect(d.row(tool)).toBe("native:build");
	expect(d.rewrite(assistant({ type: "text", text: "Result 1: Compiler not found." }, next)))
		.toEqual([{ type: "text", text: "" }, next]);
	const card = d.card(tool, { isError: true });
	expect(card.rows[0]).toContain("Failed");
	expect(card.rows.join("\n")).toContain("Find the failing step.");
	expect(card.rows.join("\n")).toContain("Compiler not found.");
	expect(card.press()).toBe(true);
	expect(d.card(tool, { isError: true }).rows).toContain("all lines");
});

test("focused children isolate repeated IDs and ignore stale hits when switching views", () => {
	const d = terminal();
	for (const [name, label] of [["bash","Command"], ["todo","Plan"], ["eval","Eval"], ["read","Read"], ["grep","Search"], ["mcp__test","MCP"]]) {
		const t = call(name, name);
		d.focus();
		d.send(assistant(t));
		d.send(result(t));
		d.focus("first");
		const card = d.card(t);
		expect(card.rows[0]).toStartWith("▸ " + label);
		// A background repaint of the parked main transcript must not retarget the click.
		d.present({ type: "toolCall", toolName: name, id: t.id, args: t.arguments, isError: false, isPartial: false });
		expect(card.press({}, 1)).toBe(true);
		const opened = d.card(t);
		expect(opened.rows[0]).toStartWith("▾ ");
		d.focus("second");
		expect(d.card(t).rows[0]).toStartWith("▸ ");
		expect(opened.press()).toBe(false);
		expect(d.card(t, { isError: true }).hits).toBeUndefined();
		d.focus();
		expect(d.card(t).rows[0]).toStartWith("▸ ");
		d.focus("first");
		expect(d.card(t).press()).toBe(true);
		expect(d.card(t).rows[0]).toStartWith("▸ ");
	}
});

test("action arrow or action name toggles only its row; bulk arrow toggles its category", () => {
	const d = terminal();
	const [a,b,c,e] = ["a","b","c","e"].map(id => call(id, "bash", "Same intent"));
	d.send(assistant(a,b, { type: "text", text: "next" }, c,e));
	for (const t of [a,b,c,e]) d.send(result(t));
	d.paints.length = 0;
	const target = d.card(a);
	expect(d.paints).toContainEqual(["accent", "Command  "]);
	expect(d.paints).not.toContainEqual(["toolTitle", "Command  "]);
	expect(target.hits).toMatchObject([
		{ col: 0, width: 1, row: 0, height: 1 },
		{ col: 2, width: 7, row: 0, height: 1 },
		{ col: 64, width: 1, row: 0, height: 1 },
	]);
	expect(target.rows[0][0]).toBe("▸");
	expect(target.rows[0].slice(2, 9)).toBe("Command");
	for (let i = 0; i < target.hits!.length; i++) {
		for (const event of [{ action: "release" }, { action: "drag" }, { mods: ["ctrl"] }, { button: "wheel-up" }, { button: "right" }] as const)
			expect(target.press(event, i)).toBe(false);
	}
	expect(d.card(a, {}, 1).hits).toBeUndefined();
	expect(d.card(a, {}, 5).hits).toMatchObject([{ col: 0, width: 1 }, { col: 2, width: 3 }]);
	expect(d.card(a, {}, 5).rows[0]).toBe("▸ Com");
	expect(d.card(a, {}, 20).hits).toHaveLength(2);
	expect(d.card(b).hits).toHaveLength(2);
	expect(target.press()).toBe(true);
	expect(target.press()).toBe(false);
	expect(target.press({},1)).toBe(false);
	expect(d.frames.at(-1)?.ids).toEqual(["a"]);
	expect(d.card(a).rows[1]).toBe("all lines");
	expect(d.card(b).rows).toEqual(["▸ Command  Same intent"]);
	const opened = d.card(a);
	expect(opened.press({},1)).toBe(true);
	expect(d.card(a).rows).toHaveLength(1);
	expect(d.card(b).rows).toHaveLength(1);
	expect(d.card(a).press({},2)).toBe(true);
	expect(d.card(b).rows[1]).toBe("all lines");
	expect(d.card(a).press({},2)).toBe(true);
	expect(d.card(a).rows).toHaveLength(1);
	expect(d.card(b).rows).toHaveLength(1);
	expect(d.card(c).press({},1)).toBe(true);
	expect(d.card(c).rows[1]).toBe("all lines");
	expect(d.card(e).rows).toHaveLength(1);
	expect(d.card(e).press({},1)).toBe(true);
	expect(d.card(c).rows[1]).toBe("all lines");
	expect(d.card(e).rows[1]).toBe("all lines");
	expect(d.card(c).press()).toBe(true);
	expect(d.card(c).rows).toHaveLength(1);
	expect(d.card(e).rows[1]).toBe("all lines");
	d.disable();
	expect(d.card(b).hits).toBeUndefined();
	expect(d.card(b).rows).toEqual(["native"]);
});

test("an unrelated presenter never gets a disclosure for a matching ID and label", () => {
	for (const name of ["read", "bash"]) {
		const d = terminal();
		const a = call("a", name), b = call("b", name);
		d.send(assistant(a, b));
		d.send(result(a));
		d.send(result(b));
		const other = d.card(b, {}, 80, { compact: { label: [{ t: d.row(b)! }] } });
		expect(other.rows).toEqual(["native"]);
		expect(other.hits).toBeUndefined();
		expect(d.card(b).press()).toBe(true);
	}
});

test("interleaved categories expand in place, respect projected reads and survive global details", async () => {
	const d = terminal();
	const a = call("a"), b = call("b", "eval", "Counting"), c = call("c"), e = call("e", "eval", "Testing");
	const tools = [a,b,c,e];
	d.send(assistant(...tools));
	for (const t of tools) d.send(result(t));
	const projected = { result: { details: { displayContent: { text: "redacted" } }, content: [{ type: "text", text: "private" }] } };
	const second = { result: { content: [{ type: "text", text: "second" }] } };
	expect(d.card(a).press({},2)).toBe(true);
	expect(d.frames.at(-1)?.ids).toEqual(["a","c"]);
	expect(d.card(a, projected).rows.at(-1)).toBe("redacted");
	expect(d.card(c, second).rows).toEqual(["▾ Read     c.ts", "    Result Read completed", "second"]);
	expect(d.card(b).rows).toHaveLength(1);
	expect(d.card(b).press()).toBe(true);
	expect(d.card(b).rows[1]).toBe("all lines");
	expect(d.card(e).rows).toHaveLength(1);
	expect(d.card(c, second).press()).toBe(true);
	await d.toggle();
	expect(d.rows(tools)).toEqual(["full","full","full","full"]);
	expect(d.card(a).hits).toBeUndefined();
	await d.toggle();
	expect(d.card(a, projected).rows.at(-1)).toBe("redacted");
	expect(d.card(c, second).rows).toEqual(["▸ Read     c.ts", "    Result Read completed"]);
	expect(d.card(b).rows[1]).toBe("all lines");
	d.hideReads();
	expect(d.card(a, projected).rows.at(-1)).toBe("native");
});

test("category follows new members, moves off a failure and rejects stale hits", () => {
	const d = terminal();
	const [a,b,c,e] = ["a","b","c","e"].map(id => call(id,"bash",id));
	d.send(assistant(a,b));
	const two = d.card(a);
	expect(two.press({},2)).toBe(true);
	d.send(assistant(c));
	expect(d.card(c).rows[1]).toBe("all lines");
	expect(d.card(a).rows[0]).toContain("▾ all 3 commands");
	expect(two.press({},2)).toBe(false);
	const old = d.card(a);
	d.send(result(a, { exitCode: 1 }, true));
	expect(old.press()).toBe(false);
	expect(d.row(a)).toBe("native:a");
	expect(d.card(b).rows[0]).toContain("▾ all 2 commands");
	expect(d.card(c).press()).toBe(true);
	d.send(assistant(e));
	expect(d.card(e).rows).toHaveLength(1);
	expect(d.card(b).rows[1]).toBe("all lines");
});

test("restored timeline respects breaks, compaction and session identity", () => {
	const d = terminal();
	const [a,b,c,e,f,g,h,orphan] = Array.from({ length: 8 }, (_, i) => call(String(i)));
	const saved = [...branch(assistant(a), result(a)), { type: "model_change" }, ...branch(assistant(b), result(b)),
		{ type: "custom_message" }, ...branch(assistant(c), result(c)), { type: "branch_summary" },
		...branch(assistant(e), result(e)), { type: "compaction" }, ...branch(assistant(f), result(f)),
		{ type: "reset_boundary" }, ...branch(assistant(g, { type: "image" }, h,orphan), result(g), result(h))];
	d.rebuild(saved);
	expect(d.card(a).hits).toHaveLength(3);
	for (const t of [b,c,e,f,g,h]) expect(d.card(t).hits).toHaveLength(2);
	expect(d.row(orphan)).toBe("native:7");
	const old = d.card(b);
	expect(old.press()).toBe(true);
	d.rebuild(saved, "session_compact");
	expect(d.card(b).rows[0]).toMatch(/^▾/);
	for (const event of ["session_branch","session_tree","session_switch"]) {
		d.rebuild(saved, event);
		expect(old.press()).toBe(false);
		expect(d.card(b).rows[0]).toMatch(/^▸/);
		expect(d.card(b).press()).toBe(true);
	}
	d.rebuild([], "session_clear");
	expect(d.rows([a,b])).toEqual(["native:0","native:1"]);
});

test("runs are bounded without dropping any actions", () => {
	const d = terminal();
	const tools = Array.from({ length: 65 }, (_, i) => call(String(i)));
	d.send(assistant(...tools));
	expect(d.card(tools[0]).rows[0]).toContain("all 64 reads");
	expect(d.card(tools[64]).rows).toEqual(["▸ Read     64.ts"]);
	expect(d.card(tools[0]).press({},2)).toBe(true);
	expect(d.card(tools[63]).rows[0]).toMatch(/^▾/);
	expect(d.card(tools[64]).rows[0]).toMatch(/^▸/);
});

test("guidance is prompt-only, idempotent and isolated from unsupported hosts and modes", async () => {
	const systemPrompt = Object.freeze(["original"]);
	const prompt = { reason: "prompt", systemPrompt };
	const d = driver();
	const updated = d.emit("before_agent_start", prompt) as { systemPrompt: string[] };
	expect(updated.systemPrompt).toEqual(["original", expect.stringContaining("Brief label: reason")]);
	expect(updated.systemPrompt[1]).toContain("Result 1:");
	expect(d.emit("before_agent_start", { ...prompt, ...updated })).toBeUndefined();
	expect(d.emit("before_agent_start", { ...prompt, reason: "revive" })).toBeUndefined();
	for (const other of [driver("tui", "child"), driver("tui", "main", false), driver("rpc"), driver("json"), driver("print")]) {
		expect(other.emit("before_agent_start", prompt)).toBeUndefined();
		other.send(assistant(call("a"), call("b")));
		await other.toggle();
		expect(other.row(call("a"))).toBe("native:a");
		expect(other.frames).toEqual([]);
	}
	const registered: string[] = [];
	quietTerminal({ on: (name: string) => registered.push(name), registerCommand: (name: string) => registered.push(name) } as unknown as ExtensionAPI);
	expect(registered).toEqual([]);
});

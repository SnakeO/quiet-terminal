import type { ExtensionContext, InteractiveMode, TranscriptBlock } from "@oh-my-pi/pi-coding-agent";
import type { UiNode } from "@oh-my-pi/pi-tui/node";
import type { Block, Hit, Painter } from "@oh-my-pi/pi-tui/term/paint";
import type { Widget } from "@oh-my-pi/pi-tui/term/widgets";
import type { Signal, signal } from "@oh-my-pi/pi-tui/reactive";
import type * as Width from "@oh-my-pi/pi-tui/text/width";
import { decorate, heading } from "./hearth";

// These are optional, host-owned modules. Never load a private copy of the TUI.
async function modules() {
	return Promise.all([
		import("@oh-my-pi/pi-tui/term/paint"), import("@oh-my-pi/pi-tui/term/widgets"),
		import("@oh-my-pi/pi-tui/reactive"), import("@oh-my-pi/pi-tui/text/width"),
		import("@oh-my-pi/pi-coding-agent/config/settings"), import("@oh-my-pi/pi-coding-agent/config/registry"),
		import("@oh-my-pi/pi-coding-agent/session/transcript/read-tool-group"),
		import("@oh-my-pi/pi-coding-agent/modes/interactive-mode"), import("@oh-my-pi/pi-utils"),
	]);
}

// omp 19.7.1 writes a per-ID input signal from inside the read layout computation.
// If the write leaves the layout unchanged, it stays dirty and stops notifying its
// parent about later IDs or Ctrl+O. Sync changed inputs before the layout pulls them.
function syncReadInputs(ctx: ExtensionContext, mode: InteractiveMode, reactive: typeof import("@oh-my-pi/pi-tui/reactive")) {
	const { createRoot, structuralEffect, untrack } = reactive;
	const original = mode.presentReadGroup;
	const watched = new WeakSet<object>();
	const stops = new Set<() => void>();
	const present: InteractiveMode["presentReadGroup"] = function (this: InteractiveMode, options) {
		const pending = original.call(this, options);
		const { group, block } = pending;
		if (!group || this.session.sessionManager !== ctx.sessionManager || this.collabGuest || watched.has(group)) return pending;
		watched.add(group);
		createRoot(dispose => {
			stops.add(dispose);
			block.node.onDispose(() => {
				stops.delete(dispose);
				dispose();
			});
			let previous: ReturnType<typeof group.entries> = [];
			structuralEffect(() => {
				const entries = group.entries();
				untrack(() => {
					for (let i = 0; i < entries.length; i++) {
						const entry = entries[i]!;
						if (entry !== previous[i] && !entry.expanded) group.presentation(entry);
					}
				});
				previous = entries;
			});
		});
		return pending;
	};
	mode.presentReadGroup = present;
	return () => {
		if (mode.presentReadGroup === present) mode.presentReadGroup = original;
		for (const stop of stops) stop();
		stops.clear();
	};
}

type Delegate = { paint: Painter; mouse: NonNullable<Widget["mouse"]>; detach(): void };
const installed = Symbol.for("quiet-terminal.disclosure");
type Registration = { active: Signal<Delegate | undefined>; native: Painter };
type Decorated = Painter & { [installed]?: Registration };

export interface Controls {
	enabled(): boolean;
	signal: typeof signal;
	grouped(args: unknown): boolean;
}

export async function attach(ctx: ExtensionContext, bind: (width: Pick<typeof Width, "visibleWidth" | "truncate">,
	controls: Controls, preview: () => boolean, native: Painter) => Omit<Delegate, "detach">) {
	const host = await modules().catch(() => undefined);
	if (!host) return;
	const [paint, widgets, reactive, width, config, registry, { readArgsCollapseIntoGroup: grouped }, interactive, utils] = host;
	const { signal } = reactive;
	const mode = interactive.InteractiveMode?.prototype;
	if (utils.VERSION === "19.7.1" && (!mode?.presentReadGroup || !reactive.createRoot ||
		!reactive.structuralEffect || !reactive.untrack)) return;
	const settings = config.findScopedSettings?.(ctx.cwd);
	const screen = registry.lookup?.("tui.screen");
	const mouse = registry.lookup?.("tui.fullscreenMouse");
	const presenters = registry.lookup?.("extensionRenderers.transcriptPresenters");
	const reads = registry.lookup?.("read.toolResultPreview");
	if (!settings?.onEffectiveChange || !screen || !mouse || !presenters || !reads || !signal || !grouped ||
		!width.visibleWidth || !width.truncate || !widgets.defineRoleWidget || !widgets.widgetFor ||
		!paint.defineRolePainter || !paint.painterFor || !paint.rolePainterRegistrations?.().has("tool|omp.tool.*")) return;

	const probe = { kind: "tool", props: () => ({ role: "omp.tool.quiet-terminal" }) } as Parameters<Painter>[0];
	const current = paint.painterFor(probe) as Decorated | undefined;
	if (!current) return;
	let slot = current[installed];
	if (!slot) {
		const original = widgets.widgetFor(probe);
		const active = signal<Delegate | undefined>(undefined);
		const painter: Decorated = (node, cx) => (active()?.paint ?? current)(node, cx);
		painter[installed] = { active, native: current };
		paint.defineRolePainter("tool", "omp.tool", painter, { prefix: true });
		widgets.defineRoleWidget("tool", "omp.tool", {
			...original,
			mouse(...args) {
				return active.peek()?.mouse(...args) || original?.mouse?.(...args) || false;
			},
		}, { prefix: true });
		slot = painter[installed];
	}
	const { active, native } = slot;
	active.peek()?.detach();
	const restoreTheme = decorate(paint);
	const enabled = signal(false), preview = signal(false);
	const update = () => {
		preview.set(reads.get(settings) === true);
		enabled.set(screen.get(settings) === "fullscreen" && mouse.get(settings) === true && presenters.get(settings) === true);
	};
	update();
	const unwatch = settings.onEffectiveChange([screen, mouse, presenters, reads], update);
	const restore = utils.VERSION === "19.7.1" ? syncReadInputs(ctx, mode, reactive) : undefined;
	const delegate: Delegate = {
		...bind(width, { enabled, signal, grouped }, preview, native),
		detach() {
			if (active.peek() !== delegate) return;
			unwatch();
			restoreTheme();
			restore?.();
			active.set(undefined);
		},
	};
	active.set(delegate);
	return delegate.detach;
}

interface Tool {
	name: string;
	key?: string;
	target?: unknown;
	hidden?: boolean;
	status?: string;
	term?: {
		expanded?: boolean;
		compact?: string;
		startedAt?: number;
		look?: string;
		presented?: { path: string; status: string; activityLine?: unknown; label?: unknown };
	};
}

export interface Member {
	call: object;
	open: boolean;
	kind: string;
	description: string;
	afterTool?: boolean;
	failed?: boolean;
	mcp?: { server: string; count: number; absorbed: boolean };
	why?: string;
	result?: string;
	bulk?: { label: string; open: boolean };
	read?: Extract<TranscriptBlock, { type: "toolCall" }>;
}

// Keep one c<id> slot per read. A "full" presentation would merge siblings and
// discard their keys. Supply the native look with its single-read display facts,
// using only the host's projected result, never the underlying message.
function expandedTool(node: UiNode, props: Tool, member: Member, preview: boolean): UiNode {
	const shown = props.term?.presented;
	let term: object = { ...props.term, expanded: true, ...(props.name === "eval" && { cellsExpanded: true }) };
	if (shown) {
		const { path, status } = shown;
		const head = { path, status, url: /^https?:\/\//i.test(path), selectors: "", usage: [] };
		const result = preview ? member.read?.result : undefined;
		const details = result?.details as { contentType?: string; displayContent?: {
			text: string; startLine?: number; lineNumbers?: readonly (number | null)[];
		} } | undefined;
		const display = details?.displayContent;
		const text = display?.text ?? result?.content.find((part): part is { type: "text"; text: string } =>
			!!part && typeof part === "object" && "type" in part && part.type === "text" &&
			"text" in part && typeof part.text === "string")?.text;
		const args = member.read?.args;
		const raw = args && typeof args === "object" && "raw" in args && args.raw;
		const markdown = details?.contentType === "text/markdown" && !raw && !/:raw(?=:|$)/i.test(path);
		term = { look: "read-group", count: 1, ...(text === undefined ? { single: head } : {
			previews: [{ head, path, status, text, markdown, expanded: true,
				startLine: display?.startLine, lineNumbers: display?.lineNumbers }],
		}) };
	}
	const expanded = { ...props, collapsed: false, term };
	return Object.create(node, { props: { value: () => expanded } });
}

// omp copies presenter spans, including symbols. A competing presenter can
// own the same tool ID; only our own compact span gets a disclosure.
export const summary = Symbol("quiet-terminal.summary");
const disclosure = Symbol("quiet-terminal.arrow");
type Arrow = Hit & { [disclosure]: { call: object; open: boolean; bulk?: string } };

export function connect(mount: typeof attach, ctx: ExtensionContext, resolve: (id: string, name: string) => Member | undefined,
	toggle: (id: string, bulk: boolean) => void, ready: (controls: Controls) => void) {
	return mount(ctx, ({ visibleWidth, truncate }, controls, preview, native) => {
		ready(controls);
		const { enabled } = controls;
		function locate(node: UiNode, props: Tool) {
			const term = props.term;
			if (!term || props.hidden || term.expanded || !enabled() || ctx.ui.getToolsExpanded()) return;
			const read = term.look === "read-group";
			const key = read ? node.key() : props.key;
			if (!key || (read && (!key.startsWith("c") || !term.presented || term.presented.activityLine))) return;
			const id = read ? key.slice(1) : key;
			const member = resolve(id, props.name);
			if (!member) return;
			if ((read || !member.open) && (!Array.isArray(props.target) || props.target[0]?.[summary] !== id)) return;
			if (read ? member.open !== !!member.read : term.compact !== (member.open ? undefined : "label")) return;
			return { id, member };
		}
		return {
			paint(node, cx) {
				const props = node.props() as Tool;
				const slot = locate(node, props);
				if (!slot) return native(node, cx);
				if (cx.height === 0) return { rows: [] };
				const { call, kind, description, why, result, open, bulk } = slot.member;
				const theme = cx.theme;
				const status = props.term?.presented?.status ?? props.status;
				const pending = status === "pending" || status === "running";
				const limit = cx.height ?? Infinity;
				const hits: Hit[] = [];
				const target = (col: number, row: number, width: number, group?: string) => {
					if (width <= 0) return;
					const hit: Arrow = { node, col, row, width, height: 1, [disclosure]: { call, open, bulk: group } };
					hits.push(hit);
				};
				let rows: string[];
				if (theme.name === "hearth") {
					if (slot.member.mcp?.absorbed && !pending && status !== "warning") return { rows: [] };
					const head = heading(slot.member, cx, pending, status === "warning", props.term?.startedAt, truncate);
					rows = head.rows;
					target(0, head.top, 1);
					target(2, head.top, Math.min(head.nameWidth, cx.width - 2));
					if (head.bulkCol !== undefined) target(head.bulkCol, head.top, cx.width - head.bulkCol, bulk?.label);
				} else {
					const arrow = open ? "▾" : "▸";
					const width = visibleWidth(arrow);
					if (cx.width <= width + 1) return native(node, cx);
					target(0, 0, width);
					const kindCol = width + 1;
					target(kindCol, 0, Math.min(visibleWidth(kind), cx.width - kindCol));
					const note = pending ? theme.fg("muted", " · pending") :
						status === "warning" ? theme.fg("warning", " · warning") : "";
					const labelWidth = 9;
					const prefix = theme.fg("accent", arrow) + " " + theme.fg("accent", kind.padEnd(labelWidth));
					let line = prefix + description + note;
					if (bulk) {
						const icon = bulk.open ? "▾" : "▸";
						const cells = visibleWidth(icon);
						const available = cx.width - cells - 1;
						const text = available >= bulk.label.length + 25 ? bulk.label : bulk.label.split(" ", 2).join(" ");
						const col = Math.min(72, available - text.length);
						if (col >= 18) {
							line = truncate(line, col - 2, "…", true) + "  " + theme.fg("accent", icon) + " " + theme.fg("muted", text);
							target(col, 0, cells, bulk.label);
						}
					}
					rows = [truncate(line, cx.width)];
					if ((why || result) && limit > 1 && cx.width > kindCol + labelWidth) {
						const indent = " ".repeat(kindCol);
						if (why) rows.push(truncate(indent + theme.fg("muted", "  Why".padEnd(labelWidth)) + why, cx.width));
						if (result && rows.length < limit)
							rows.push(truncate(indent + theme.fg("muted", "  Result".padEnd(labelWidth)) + result, cx.width));
					}
				}
				const offset = rows.length;
				if (!open || offset >= limit) return { rows, hits };
				const tool = expandedTool(node, props, slot.member, preview());
				const body = native(tool, cx.height === undefined ? cx :
					Object.create(cx, { height: { value: cx.height - offset } }));
				for (const row of body.rows) rows.push(row);
				for (const hit of body.hits ?? []) hits.push({ ...hit, row: hit.row + offset });
				const block: Block = {
					...body, rows, hits,
					...(body.cursor && { cursor: { ...body.cursor, row: body.cursor.row + offset } }),
					heading: offset + (body.heading ?? 0),
				};
				return block;
			},
			mouse(node, mouse, _at, _cx, hit) {
				const painted = disclosure in hit ? hit[disclosure] as Arrow[typeof disclosure] : undefined;
				if (!painted || mouse.action !== "press" || mouse.button !== "left" || mouse.mods.length) return false;
				const slot = locate(node, node.props() as Tool);
				if (!slot || painted.call !== slot.member.call) return false;
				const bulk = slot.member.bulk;
				if (painted.bulk ? painted.bulk !== bulk?.label || painted.open !== bulk.open : painted.open !== slot.member.open) return false;
				toggle(slot.id, !!painted.bulk);
				return true;
			},
		};
	});
}

import type { UiNode } from "@oh-my-pi/pi-tui/node";
import type { Painter } from "@oh-my-pi/pi-tui/term/paint";
import type * as Paint from "@oh-my-pi/pi-tui/term/paint";
import type * as Width from "@oh-my-pi/pi-tui/text/width";
import type { Member } from "./terminal";

// Keep Markdown, links, figures and history in the native painter. The extra
// cell belongs to the gutter, not the Markdown source or the copied message.
const assistant = (native: Painter): Painter => (node, cx) => {
	if (cx.width < 6 || !node.children().some(child => child.kind === "md")) return native(node, cx);
	const block = native(node, Object.create(cx, { width: { value: cx.width - 1 } }));
	if (!block.rows.length) return block;
	const bullet = cx.theme.fg("text", "●");
	return {
		...block,
		rows: block.rows.map((line, i) => line ? (i === 0 ? bullet : " ") + line : line),
		hits: block.hits?.map(hit => ({ ...hit, col: hit.col + 1 })),
		cursor: block.cursor && { ...block.cursor, col: block.cursor.col + 1 },
	};
};

const working = (native: Painter): Painter => (node, cx) => {
	const { term } = node.props() as { term?: { look: string; key?: string; message(now: number, label: (s: string) => string): string; trailer?(): string } };
	if (term?.look !== "working" || cx.width < 10) return native(node, cx);
	const { theme } = cx;
	const now = cx.now();
	const frames = theme.symbols.spinnerFrames;
	const star = frames[cx.reduceMotion || !cx.spinnerInterval ? 0 : Math.floor(now / 150) % frames.length] ?? "✻";
	const label = term.message(now, key => key);
	const trailer = [term.trailer?.(), term.key && `${term.key} to interrupt`].filter(Boolean).join(" · ");
	const text = theme.fg("accent", `${star} ${label}`);
	const row = trailer ? `${text}  ${theme.fg("muted", trailer)}` : text;
	if (Bun.stringWidth(row) > cx.width) return native(node, cx);
	return { rows: ["", row] };
};

// OMP keeps the registry across extension reloads. Restore only our own entries.
export function decorate(paint: typeof Paint) {
	const restore: (() => void)[] = [];
	for (const [kind, role, make] of [
		["col", "omp.assistant", assistant], ["col", "omp.assistant.rewound", assistant], ["row", "omp.working", working],
	] as const) {
		if (!paint.rolePainterRegistrations().has(`${kind}|${role}`)) continue;
		const probe = { kind, props: () => ({ role }) } as UiNode;
		const native = paint.painterFor(probe)!;
		const draw = make(native);
		const themed: Painter = (node, cx) => (cx.theme.name === "hearth" ? draw : native)(node, cx);
		paint.defineRolePainter(kind, role, themed);
		restore.push(() => {
			if (paint.painterFor(probe) === themed) paint.defineRolePainter(kind, role, native);
		});
	}
	return () => { for (const remove of restore) remove(); };
}

export function heading(member: Member, cx: Parameters<Painter>[1], pending: boolean, warning: boolean,
	startedAt: number | undefined, truncate: typeof Width.truncate) {
	const { theme, width } = cx;
	const limit = cx.height ?? Infinity;
	const { description, result, open, bulk, mcp, failed } = member;
	const name = member.kind === "Command" ? "Bash" : member.kind;
	const dot = theme.fg(pending ? "muted" : failed ? "error" : warning ? "warning" : "success", "●");
	const rows: string[] = [];
	if (member.afterTool && limit > 2) rows.push(theme.bg("toolSuccessBg", " "));
	const top = rows.length;
	const folded = mcp && !open && !failed && !warning;
	let line: string;
	if (folded) {
		const times = mcp.count > 1 ? ` ${theme.style("strong", String(mcp.count))} times` : "";
		const verb = pending ? `${dot} ${theme.fg("text", `Calling ${mcp.server}…`)}` : `  Called ${mcp.server}${times}`;
		line = theme.fg("muted", `${verb} (ctrl+o to expand)`);
	} else {
		const label = theme.style("toolTitle strong", name);
		const body = truncate(description, Math.max(1, width - name.length - 4));
		line = `${dot} ${label}${theme.fg("text", `(${body})`)}`;
	}
	let bulkCol: number | undefined;
	if (bulk && !folded) {
		const hint = `${bulk.open ? "▾" : "▸"} ${bulk.label}`;
		const col = width - Bun.stringWidth(hint);
		if (col >= name.length + 18) {
			line = truncate(line, col - 2, "…", true) + "  " + theme.fg("muted", hint);
			bulkCol = col;
		}
	}
	rows.push(truncate(line, width));
	const detail = (text: string, color: string) => {
		if (rows.length >= limit || width < 6) return;
		rows.push(truncate(theme.fg("muted", "  └  ") + theme.fg(color, text), width));
	};
	if (open && member.why) detail(member.why, "muted");
	if (pending) {
		const time = startedAt === undefined ? "" : ` (${Math.max(0, Math.floor((cx.now() - startedAt) / 1000))}s)`;
		detail(`Running…${time}`, "muted");
	} else if (!folded && result) {
		const empty = result === "No output";
		detail(empty ? "(No output)" : result, failed ? "error" : empty ? "muted" : "toolOutput");
	}
	return { rows, top, bulkCol, nameWidth: folded ? Math.max(0, Bun.stringWidth(line) - 2) : name.length };
}

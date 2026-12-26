import {
	sliceByColumn,
	stripTerminalSequences,
	TuiAltScreen,
	visibleWidth,
} from "@earendil-works/pi-tui";

export interface EditorFrameGeometry {
	width: number;
	bottomIdx: number;
	inset: number;
}

interface SelectionPoint {
	row: number;
	col: number;
	scrollView?: object;
	boundary?: boolean;
}

interface SelectionRange {
	start: SelectionPoint;
	end: SelectionPoint;
}

interface LayoutBox {
	component?: unknown;
	rect?: { x: number; y: number; width: number; height: number };
	children?: readonly LayoutBox[];
	lineOffset?: number;
}

interface AltScreenHost {
	currentLayout?: { root?: LayoutBox };
	previousScreen?: readonly string[];
	getSelectionBounds?: () => SelectionRange | undefined;
	getSelectionSourceLine?: (point: { row: number; col: number }) => string;
	getSelectionColumns: (
		line: string,
		row: number,
		selection: SelectionRange,
		minColumn?: number,
		maxColumn?: number,
	) => { start: number; end: number };
	getActiveSelectionText: () => string | undefined;
}

type FrameRole = "outside" | "top" | "body" | "bottom";

const FRAMES = new Map<unknown, EditorFrameGeometry>();
const HOOK_KEY = Symbol.for("pi-open-tui.editor-selection");
let hookUsers = 0;
let restoreHooks: (() => void) | undefined;

export function setEditorFrame(editor: unknown, frame: EditorFrameGeometry | undefined): void {
	if (frame) FRAMES.set(editor, frame);
	else FRAMES.delete(editor);
}

function findFrameBox(host: AltScreenHost): { box: LayoutBox; geometry: EditorFrameGeometry } | undefined {
	const root = host.currentLayout?.root;
	if (!root || FRAMES.size === 0) return undefined;
	const pending: LayoutBox[] = [root];
	while (pending.length > 0) {
		const box = pending.pop()!;
		const geometry = box.component && typeof box.component === "object" ? FRAMES.get(box.component) : undefined;
		if (geometry && box.rect) return { box, geometry };
		if (box.children) for (const child of box.children) pending.push(child);
	}
	return undefined;
}

function frameRole(box: LayoutBox, geometry: EditorFrameGeometry, row: number): FrameRole {
	const rect = box.rect!;
	if (row < rect.y || row >= rect.y + rect.height) return "outside";
	const offset = typeof box.lineOffset === "number" ? box.lineOffset : 0;
	const index = row - rect.y + offset;
	if (index === 0) return "top";
	if (index === geometry.bottomIdx) return "bottom";
	if (index > 0 && index < geometry.bottomIdx) return "body";
	return "outside";
}

function clampBody(
	columns: { start: number; end: number },
	box: LayoutBox,
	geometry: EditorFrameGeometry,
	minColumn: number,
	maxColumn: number,
): { start: number; end: number } {
	const rect = box.rect!;
	const start = Math.max(columns.start, rect.x + geometry.inset);
	const end = Math.min(columns.end, rect.x + rect.width - geometry.inset);
	const clampedStart = Math.max(minColumn, start);
	const clampedEnd = Math.min(maxColumn, end);
	return clampedEnd <= clampedStart ? { start: 0, end: 0 } : { start: clampedStart, end: clampedEnd };
}

function selectionSourceLine(host: AltScreenHost, row: number): string {
	if (typeof host.getSelectionSourceLine === "function") return host.getSelectionSourceLine({ row, col: 0 });
	return host.previousScreen?.[row] ?? "";
}

function installWrappers(): () => void {
	// SAFETY: Pi's private fullscreen selection methods are runtime-checked below.
	const proto = TuiAltScreen?.prototype as unknown as (AltScreenHost & { [HOOK_KEY]?: boolean }) | undefined;
	if (!proto || typeof proto.getSelectionColumns !== "function" || typeof proto.getActiveSelectionText !== "function") {
		return () => {};
	}
	if (proto[HOOK_KEY]) return () => {};
	const originalColumns = proto.getSelectionColumns;
	const originalText = proto.getActiveSelectionText;

	const getSelectionColumns: AltScreenHost["getSelectionColumns"] = function (
		this: AltScreenHost,
		line,
		row,
		selection,
		minColumn = 0,
		maxColumn = visibleWidth(line),
	) {
		const base = originalColumns.call(this, line, row, selection, minColumn, maxColumn);
		if (!selection || selection.start?.scrollView) return base;
		const match = findFrameBox(this);
		if (!match) return base;
		const role = frameRole(match.box, match.geometry, row);
		if (role === "top" || role === "bottom") return { start: 0, end: 0 };
		if (role !== "body") return base;
		return clampBody(base, match.box, match.geometry, minColumn, maxColumn);
	};

	const getActiveSelectionText: AltScreenHost["getActiveSelectionText"] = function (this: AltScreenHost) {
		const selection = this.getSelectionBounds?.();
		if (!selection || selection.start?.scrollView) return originalText.call(this);
		const match = findFrameBox(this);
		if (!match) return originalText.call(this);
		let touches = false;
		for (let row = selection.start.row; row <= selection.end.row; row++) {
			if (frameRole(match.box, match.geometry, row) !== "outside") {
				touches = true;
				break;
			}
		}
		if (!touches) return originalText.call(this);
		const lines: string[] = [];
		for (let row = selection.start.row; row <= selection.end.row; row++) {
			const role = frameRole(match.box, match.geometry, row);
			if (role === "top" || role === "bottom") continue;
			const line = selectionSourceLine(this, row);
			const columns = this.getSelectionColumns(line, row, selection);
			lines.push(stripTerminalSequences(sliceByColumn(line, columns.start, Math.max(0, columns.end - columns.start), true)).trimEnd());
		}
		const text = lines.join("\n");
		return text.length === 0 ? undefined : text;
	};

	proto.getSelectionColumns = getSelectionColumns;
	proto.getActiveSelectionText = getActiveSelectionText;
	proto[HOOK_KEY] = true;
	return () => {
		if (!proto[HOOK_KEY]) return;
		delete proto[HOOK_KEY];
		if (proto.getSelectionColumns === getSelectionColumns) proto.getSelectionColumns = originalColumns;
		if (proto.getActiveSelectionText === getActiveSelectionText) proto.getActiveSelectionText = originalText;
	};
}

export function installEditorSelectionHooks(): () => void {
	hookUsers++;
	if (hookUsers === 1) restoreHooks = installWrappers();
	let released = false;
	return () => {
		if (released) return;
		released = true;
		hookUsers--;
		if (hookUsers === 0) {
			restoreHooks?.();
			restoreHooks = undefined;
		}
	};
}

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
	lines: readonly string[];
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

interface FrameLocation {
	top: number;
	left: number;
}

interface AltScreenHost {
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

function locateFrame(
	host: AltScreenHost,
	geometry: EditorFrameGeometry,
	selection?: SelectionRange,
): FrameLocation | undefined {
	const screen = host.previousScreen;
	if (!screen || geometry.lines.length === 0) return undefined;
	const first = geometry.lines[0]!;
	if (!first) return undefined;
	let fallback: FrameLocation | undefined;
	for (let top = 0; top + geometry.lines.length <= screen.length; top++) {
		const plain = stripTerminalSequences(screen[top] ?? "");
		for (let left = plain.indexOf(first); left >= 0; left = plain.indexOf(first, left + 1)) {
			let matches = true;
			for (let index = 1; index < geometry.lines.length; index++) {
				const rowPlain = stripTerminalSequences(screen[top + index] ?? "");
				if (!rowPlain.startsWith(geometry.lines[index]!, left)) {
					matches = false;
					break;
				}
			}
			if (!matches) continue;
			const location = { top, left };
			if (!selection) return location;
			if (top <= selection.end.row && top + geometry.lines.length - 1 >= selection.start.row) return location;
			fallback ??= location;
		}
	}
	return fallback;
}

function frameRole(location: FrameLocation, geometry: EditorFrameGeometry, row: number): FrameRole {
	const index = row - location.top;
	if (index < 0 || index >= geometry.lines.length) return "outside";
	if (index === 0) return "top";
	if (index === geometry.bottomIdx) return "bottom";
	if (index > 0 && index < geometry.bottomIdx) return "body";
	return "outside";
}

function findFrameRow(
	host: AltScreenHost,
	selection: SelectionRange,
	row: number,
): { location: FrameLocation; geometry: EditorFrameGeometry } | undefined {
	for (const geometry of FRAMES.values()) {
		const location = locateFrame(host, geometry, selection);
		if (location && frameRole(location, geometry, row) !== "outside") return { location, geometry };
	}
	return undefined;
}

function clampBody(
	columns: { start: number; end: number },
	location: FrameLocation,
	geometry: EditorFrameGeometry,
	minColumn: number,
	maxColumn: number,
): { start: number; end: number } {
	const start = Math.max(columns.start, location.left + geometry.inset);
	const end = Math.min(columns.end, location.left + geometry.width - geometry.inset);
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
		const match = findFrameRow(this, selection, row);
		if (!match) return base;
		const role = frameRole(match.location, match.geometry, row);
		if (role === "top" || role === "bottom") return { start: 0, end: 0 };
		if (role !== "body") return base;
		return clampBody(base, match.location, match.geometry, minColumn, maxColumn);
	};

	const getActiveSelectionText: AltScreenHost["getActiveSelectionText"] = function (this: AltScreenHost) {
		const selection = this.getSelectionBounds?.();
		if (!selection || selection.start?.scrollView) return originalText.call(this);
		let match: { location: FrameLocation; geometry: EditorFrameGeometry } | undefined;
		for (const geometry of FRAMES.values()) {
			const location = locateFrame(this, geometry, selection);
			if (!location) continue;
			let touches = false;
			for (let row = selection.start.row; row <= selection.end.row; row++) {
				if (frameRole(location, geometry, row) !== "outside") {
					touches = true;
					break;
				}
			}
			if (touches) {
				match = { location, geometry };
				break;
			}
		}
		if (!match) return originalText.call(this);
		const lines: string[] = [];
		for (let row = selection.start.row; row <= selection.end.row; row++) {
			const role = frameRole(match.location, match.geometry, row);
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

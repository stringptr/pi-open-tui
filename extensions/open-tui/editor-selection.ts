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

interface VisualLine {
	logicalLine: number;
	startCol: number;
	length: number;
}

interface GraphemeSegment {
	segment: string;
	index: number;
}

interface ScrollableEditor {
	state?: { lines?: string[]; cursorLine?: number; cursorCol?: number };
	scrollOffset?: number;
	lastWidth?: number;
	tui?: { terminal?: { rows?: number } };
	buildVisualLineMap?: (width: number) => VisualLine[];
	segment?: (text: string, mode: string) => Iterable<GraphemeSegment>;
}

interface MouseReport {
	button: number;
	x: number;
	y: number;
	release: boolean;
}

interface AltScreenHost {
	previousScreen?: readonly string[];
	selectionAnchor?: SelectionPoint;
	selectionFocus?: SelectionPoint;
	requestRender?: () => void;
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

type SelectionProto = AltScreenHost & {
	[HOOK_KEY]?: boolean;
	handleSelectionMouseEvent?: (event: MouseReport) => void;
	clearTextSelection?: () => void;
};

type FrameRole = "outside" | "top" | "body" | "bottom";
type ScrollDirection = -1 | 0 | 1;

interface DocCell {
	line: number;
	start: number;
	end: number;
}

interface DocSelection {
	anchor: DocCell;
	focus: DocCell;
}

interface ScrollLock {
	descriptor: PropertyDescriptor | undefined;
	offset: number;
}

interface EditorSelectionState {
	host: AltScreenHost;
	editor: ScrollableEditor;
	geometry: EditorFrameGeometry;
	location: FrameLocation;
	doc?: DocSelection;
	direction: ScrollDirection;
	pointerX: number;
	timer?: ReturnType<typeof setInterval>;
	scrollLock?: ScrollLock;
}

const FRAMES = new Map<unknown, EditorFrameGeometry>();
const SELECTIONS = new Map<object, EditorSelectionState>();
const HOOK_KEY = Symbol.for("pi-open-tui.editor-selection");
const SCROLL_INTERVAL_MS = 50;
let hookUsers = 0;
let restoreHooks: (() => void) | undefined;

export function setEditorFrame(
	editor: unknown,
	frame: EditorFrameGeometry | undefined,
	cancelSelection = true,
): void {
	if (frame) {
		FRAMES.set(editor, frame);
		return;
	}
	FRAMES.delete(editor);
	if (!cancelSelection) return;
	for (const state of [...SELECTIONS.values()]) {
		if (state.editor === editor) cancelEditorSelection(state);
	}
}

function stopTimer(state: EditorSelectionState): void {
	if (state.timer === undefined) return;
	clearInterval(state.timer);
	state.timer = undefined;
}

function unlockScroll(state: EditorSelectionState): void {
	const lock = state.scrollLock;
	if (!lock) return;
	state.scrollLock = undefined;
	const editor = state.editor;
	try {
		if (lock.descriptor) {
			if ("value" in lock.descriptor) {
				Object.defineProperty(editor, "scrollOffset", { ...lock.descriptor, value: lock.offset });
			} else {
				Object.defineProperty(editor, "scrollOffset", lock.descriptor);
			}
		} else {
			Object.defineProperty(editor, "scrollOffset", {
				configurable: true,
				enumerable: true,
				writable: true,
				value: lock.offset,
			});
		}
	} catch {
		// Restoring the viewport lock is best-effort.
	}
}

function cancelEditorSelection(state: EditorSelectionState): void {
	stopTimer(state);
	unlockScroll(state);
	if (SELECTIONS.get(state.host) === state) SELECTIONS.delete(state.host);
}

function lockScroll(state: EditorSelectionState): boolean {
	if (state.scrollLock) return true;
	const editor = state.editor;
	const descriptor = Object.getOwnPropertyDescriptor(editor, "scrollOffset");
	const offset = typeof editor.scrollOffset === "number" && Number.isFinite(editor.scrollOffset)
		? editor.scrollOffset
		: 0;
	const lock: ScrollLock = { descriptor, offset };
	try {
		Object.defineProperty(editor, "scrollOffset", {
			configurable: true,
			enumerable: true,
			get: () => lock.offset,
			set: () => {},
		});
	} catch {
		return false;
	}
	state.scrollLock = lock;
	return true;
}

function editorLines(editor: ScrollableEditor): string[] | undefined {
	const lines = editor.state?.lines;
	return Array.isArray(lines) ? lines : undefined;
}

function visualLines(editor: ScrollableEditor): VisualLine[] | undefined {
	if (typeof editor.buildVisualLineMap !== "function" || typeof editor.lastWidth !== "number") return undefined;
	try {
		const lines = editor.buildVisualLineMap(editor.lastWidth);
		return Array.isArray(lines) ? lines : undefined;
	} catch {
		return undefined;
	}
}

function currentScroll(state: EditorSelectionState): number {
	if (state.scrollLock) return state.scrollLock.offset;
	const value = state.editor.scrollOffset;
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function maxVisibleLines(editor: ScrollableEditor, geometry: EditorFrameGeometry): number {
	const rows = editor.tui?.terminal?.rows;
	if (typeof rows === "number" && Number.isFinite(rows)) return Math.max(5, Math.floor(rows * 0.3));
	return Math.max(5, Math.max(1, geometry.bottomIdx - 1));
}

function segmentGraphemes(editor: ScrollableEditor, text: string): Iterable<GraphemeSegment> {
	if (typeof editor.segment === "function") {
		try {
			const segmented = editor.segment(text, "grapheme");
			if (segmented && typeof (segmented as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function") {
				return segmented;
			}
		} catch {
			// Fall back to code-point segmentation.
		}
	}
	const fallback: GraphemeSegment[] = [];
	let index = 0;
	for (const grapheme of Array.from(text)) {
		fallback.push({ segment: grapheme, index });
		index += grapheme.length;
	}
	return fallback;
}

function cellAtVisualLine(
	editor: ScrollableEditor,
	geometry: EditorFrameGeometry,
	location: FrameLocation,
	line: VisualLine,
	x: number,
): DocCell | undefined {
	const lines = editorLines(editor);
	if (!lines) return undefined;
	const logical = lines[line.logicalLine] ?? "";
	const chunk = logical.slice(line.startCol, line.startCol + line.length);
	const targetColumn = Math.max(0, x - (location.left + geometry.inset));
	let start = chunk.length;
	let end = chunk.length;
	let visibleColumn = 0;
	for (const grapheme of segmentGraphemes(editor, chunk)) {
		const nextColumn = visibleColumn + visibleWidth(grapheme.segment);
		if (targetColumn < nextColumn) {
			start = grapheme.index;
			end = grapheme.index + grapheme.segment.length;
			break;
		}
		visibleColumn = nextColumn;
	}
	return { line: line.logicalLine, start: line.startCol + start, end: line.startCol + end };
}

function cellAtScreen(
	state: EditorSelectionState,
	geometry: EditorFrameGeometry,
	location: FrameLocation,
	x: number,
	y: number,
): DocCell | undefined {
	const lines = visualLines(state.editor);
	if (!lines) return undefined;
	const bodyCount = Math.max(0, geometry.bottomIdx - 1);
	if (bodyCount <= 0) return undefined;
	const scroll = currentScroll(state);
	const visible = Math.max(0, Math.min(bodyCount, lines.length - scroll));
	if (visible <= 0) return undefined;
	let bodyIndex = y - location.top - 1;
	if (y <= location.top) bodyIndex = 0;
	else if (y >= location.top + geometry.bottomIdx) bodyIndex = visible - 1;
	bodyIndex = Math.max(0, Math.min(visible - 1, bodyIndex));
	const line = lines[scroll + bodyIndex];
	if (!line) return undefined;
	return cellAtVisualLine(state.editor, geometry, location, line, x);
}

function edgeCell(
	state: EditorSelectionState,
	geometry: EditorFrameGeometry,
	location: FrameLocation,
	direction: ScrollDirection,
): DocCell | undefined {
	const lines = visualLines(state.editor);
	if (!lines || direction === 0) return undefined;
	const bodyCount = Math.max(0, geometry.bottomIdx - 1);
	if (bodyCount <= 0) return undefined;
	const scroll = currentScroll(state);
	const visible = Math.max(0, Math.min(bodyCount, lines.length - scroll));
	if (visible <= 0) return undefined;
	const bodyIndex = direction < 0 ? 0 : visible - 1;
	const line = lines[scroll + bodyIndex];
	if (!line) return undefined;
	return cellAtVisualLine(state.editor, geometry, location, line, state.pointerX);
}

function orderedRange(doc: DocSelection): { startLine: number; startCol: number; endLine: number; endCol: number } {
	const { anchor, focus } = doc;
	const anchorFirst = anchor.line < focus.line
		|| (anchor.line === focus.line && anchor.start <= focus.start);
	const start = anchorFirst ? anchor : focus;
	const end = anchorFirst ? focus : anchor;
	return { startLine: start.line, startCol: start.start, endLine: end.line, endCol: end.end };
}

function docSelectionText(editor: ScrollableEditor, doc: DocSelection): string | undefined {
	const lines = editorLines(editor);
	if (!lines) return undefined;
	const range = orderedRange(doc);
	if (range.startLine < 0 || range.endLine >= lines.length || range.startLine > range.endLine) return undefined;
	const startText = lines[range.startLine] ?? "";
	const endText = lines[range.endLine] ?? "";
	const startCol = Math.max(0, Math.min(startText.length, range.startCol));
	const endCol = Math.max(0, Math.min(endText.length, range.endCol));
	if (range.startLine === range.endLine) {
		const text = startText.slice(startCol, endCol);
		return text.length > 0 ? text : undefined;
	}
	const out = [startText.slice(startCol)];
	for (let line = range.startLine + 1; line < range.endLine; line++) out.push(lines[line] ?? "");
	out.push(endText.slice(0, endCol));
	const text = out.join("\n");
	return text.length > 0 ? text : undefined;
}

function docHighlightColumns(
	state: EditorSelectionState,
	geometry: EditorFrameGeometry,
	location: FrameLocation,
	bodyIndex: number,
	minColumn: number,
	maxColumn: number,
): { start: number; end: number } {
	const doc = state.doc;
	if (!doc) return { start: 0, end: 0 };
	const lines = visualLines(state.editor);
	const textLines = editorLines(state.editor);
	if (!lines || !textLines) return { start: 0, end: 0 };
	const scroll = currentScroll(state);
	const line = lines[scroll + bodyIndex];
	if (!line) return { start: 0, end: 0 };
	const logical = textLines[line.logicalLine] ?? "";
	const chunkStart = line.startCol;
	const chunkEnd = line.startCol + line.length;
	const range = orderedRange(doc);
	if (line.logicalLine < range.startLine || line.logicalLine > range.endLine) return { start: 0, end: 0 };
	let lo: number;
	let hi: number;
	if (range.startLine === range.endLine) {
		lo = Math.max(chunkStart, range.startCol);
		hi = Math.min(chunkEnd, range.endCol);
	} else if (line.logicalLine === range.startLine) {
		lo = Math.max(chunkStart, range.startCol);
		hi = chunkEnd;
	} else if (line.logicalLine === range.endLine) {
		lo = chunkStart;
		hi = Math.min(chunkEnd, range.endCol);
	} else {
		lo = chunkStart;
		hi = chunkEnd;
	}
	if (hi <= lo) return { start: 0, end: 0 };
	const chunkText = logical.slice(chunkStart, chunkEnd);
	const start = location.left + geometry.inset + visibleWidth(chunkText.slice(0, lo - chunkStart));
	const end = location.left + geometry.inset + visibleWidth(chunkText.slice(0, hi - chunkStart));
	const clampedStart = Math.max(minColumn, start);
	const clampedEnd = Math.min(maxColumn, end);
	return clampedEnd <= clampedStart ? { start: 0, end: 0 } : { start: clampedStart, end: clampedEnd };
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

function findFrameAt(
	host: AltScreenHost,
	x: number,
	y: number,
): { editor: ScrollableEditor; geometry: EditorFrameGeometry; location: FrameLocation } | undefined {
	for (const [editor, geometry] of FRAMES) {
		const location = locateFrame(host, geometry);
		if (!location) continue;
		if (y > location.top && y < location.top + geometry.bottomIdx
			&& x >= location.left && x < location.left + geometry.width) {
			// SAFETY: FRAMES is keyed by the decorated editor instance.
			return { editor: editor as ScrollableEditor, geometry, location };
		}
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

function currentGeometry(state: EditorSelectionState): EditorFrameGeometry | undefined {
	const geometry = FRAMES.get(state.editor);
	if (!geometry) cancelEditorSelection(state);
	return geometry;
}

function pointerDirection(state: EditorSelectionState, geometry: EditorFrameGeometry, y: number): ScrollDirection {
	if (y < state.location.top) return -1;
	if (y > state.location.top + geometry.bottomIdx) return 1;
	return 0;
}

function ensureDocSelection(state: EditorSelectionState, host: AltScreenHost): boolean {
	if (state.doc) return true;
	const geometry = currentGeometry(state);
	if (!geometry) return false;
	const anchorPoint = host.selectionAnchor;
	const focusPoint = host.selectionFocus;
	if (!anchorPoint || !focusPoint || anchorPoint.scrollView || focusPoint.scrollView) return false;
	const anchorCell = cellAtScreen(state, geometry, state.location, anchorPoint.col, anchorPoint.row);
	const focusCell = cellAtScreen(state, geometry, state.location, focusPoint.col, focusPoint.row);
	if (!anchorCell || !focusCell) return false;
	if (!lockScroll(state)) return false;
	state.doc = { anchor: anchorCell, focus: focusCell };
	return true;
}

function tickEditorScroll(state: EditorSelectionState, scroll: boolean): boolean {
	const geometry = currentGeometry(state);
	if (!geometry) return false;
	state.geometry = geometry;
	const lines = visualLines(state.editor);
	if (!lines || !editorLines(state.editor)) {
		stopTimer(state);
		return false;
	}
	let moved = false;
	if (scroll && state.scrollLock && state.direction !== 0) {
		const max = Math.max(0, lines.length - maxVisibleLines(state.editor, geometry));
		const current = state.scrollLock.offset;
		const next = Math.max(0, Math.min(max, current + state.direction));
		if (next !== current) {
			state.scrollLock.offset = next;
			moved = true;
		}
	}
	const cell = edgeCell(state, geometry, state.location, state.direction);
	if (cell && state.doc) state.doc.focus = cell;
	if (scroll && !moved) stopTimer(state);
	return moved;
}

function startTimer(state: EditorSelectionState): void {
	if (state.timer !== undefined) return;
	const timer = setInterval(() => {
		tickEditorScroll(state, true);
		state.host.requestRender?.();
	}, SCROLL_INTERVAL_MS);
	timer.unref?.();
	state.timer = timer;
}

function installWrappers(): () => void {
	// SAFETY: Pi's private fullscreen selection methods are runtime-checked below.
	const proto = TuiAltScreen?.prototype as unknown as SelectionProto | undefined;
	if (!proto || typeof proto.getSelectionColumns !== "function" || typeof proto.getActiveSelectionText !== "function") {
		return () => {};
	}
	if (proto[HOOK_KEY]) return () => {};
	const originalColumns = proto.getSelectionColumns;
	const originalText = proto.getActiveSelectionText;
	const originalBounds = typeof proto.getSelectionBounds === "function" ? proto.getSelectionBounds : undefined;
	const originalMouse = typeof proto.handleSelectionMouseEvent === "function" ? proto.handleSelectionMouseEvent : undefined;
	const originalClear = typeof proto.clearTextSelection === "function" ? proto.clearTextSelection : undefined;

	const getSelectionColumns: AltScreenHost["getSelectionColumns"] = function (
		this: AltScreenHost,
		line,
		row,
		selection,
		minColumn = 0,
		maxColumn = visibleWidth(line),
	) {
		const state = SELECTIONS.get(this);
		if (state?.doc) {
			const geometry = currentGeometry(state);
			if (!geometry) return { start: 0, end: 0 };
			const bodyIndex = row - state.location.top - 1;
			if (bodyIndex < 0 || bodyIndex >= geometry.bottomIdx - 1) return { start: 0, end: 0 };
			return docHighlightColumns(state, geometry, state.location, bodyIndex, minColumn, maxColumn);
		}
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
		const state = SELECTIONS.get(this);
		if (state?.doc) return docSelectionText(state.editor, state.doc);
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

	const getSelectionBounds: NonNullable<AltScreenHost["getSelectionBounds"]> = function (this: AltScreenHost) {
		const state = SELECTIONS.get(this);
		if (state?.doc) {
			const geometry = currentGeometry(state);
			if (!geometry || geometry.bottomIdx <= 1) return undefined;
			return {
				start: { row: state.location.top + 1, col: state.location.left + geometry.inset },
				end: {
					row: state.location.top + geometry.bottomIdx - 1,
					col: state.location.left + geometry.width - geometry.inset,
				},
			};
		}
		return originalBounds?.call(this);
	};

	const handleSelectionMouseEvent = function (this: AltScreenHost, raw: MouseReport) {
		if (!originalMouse) return;
		const button = raw.button & 3;
		const motion = (raw.button & 32) !== 0;
		const press = !raw.release && !motion && button === 0;
		if (press) {
			const existing = SELECTIONS.get(this);
			if (existing) cancelEditorSelection(existing);
			originalMouse.call(this, raw);
			const hit = findFrameAt(this, raw.x, raw.y);
			if (hit) {
				SELECTIONS.set(this, {
					host: this,
					editor: hit.editor,
					geometry: hit.geometry,
					location: hit.location,
					direction: 0,
					pointerX: raw.x,
				});
			}
			return;
		}
		const state = SELECTIONS.get(this);
		if (!state) {
			originalMouse.call(this, raw);
			return;
		}
		if (motion) {
			const geometry = currentGeometry(state);
			if (!geometry) {
				originalMouse.call(this, raw);
				return;
			}
			state.geometry = geometry;
			const direction = pointerDirection(state, geometry, raw.y);
			if (direction !== 0) {
				if (!ensureDocSelection(state, this)) {
					originalMouse.call(this, raw);
					return;
				}
				originalMouse.call(this, raw);
				state.pointerX = raw.x;
				const directionChanged = state.direction !== direction;
				state.direction = direction;
				if (directionChanged || state.timer === undefined) {
					const moved = tickEditorScroll(state, true);
					if (moved) startTimer(state);
				} else {
					const cell = edgeCell(state, geometry, state.location, direction);
					if (cell && state.doc) state.doc.focus = cell;
				}
				this.requestRender?.();
				return;
			}
			if (state.doc) {
				stopTimer(state);
				originalMouse.call(this, raw);
				state.direction = 0;
				state.pointerX = raw.x;
				const cell = cellAtScreen(state, geometry, state.location, raw.x, raw.y);
				if (cell) state.doc.focus = cell;
				this.requestRender?.();
				return;
			}
			originalMouse.call(this, raw);
			return;
		}
		if (raw.release) {
			if (state.doc) {
				originalMouse.call(this, raw);
				stopTimer(state);
				state.direction = 0;
				unlockScroll(state);
				this.requestRender?.();
				return;
			}
			cancelEditorSelection(state);
			originalMouse.call(this, raw);
			return;
		}
		originalMouse.call(this, raw);
	};

	const clearTextSelection = function (this: AltScreenHost) {
		const state = SELECTIONS.get(this);
		if (state) cancelEditorSelection(state);
		return originalClear?.call(this);
	};

	proto.getSelectionColumns = getSelectionColumns;
	proto.getActiveSelectionText = getActiveSelectionText;
	if (originalBounds) proto.getSelectionBounds = getSelectionBounds;
	if (originalMouse) proto.handleSelectionMouseEvent = handleSelectionMouseEvent;
	if (originalClear) proto.clearTextSelection = clearTextSelection;
	proto[HOOK_KEY] = true;
	return () => {
		if (!proto[HOOK_KEY]) return;
		delete proto[HOOK_KEY];
		if (proto.getSelectionColumns === getSelectionColumns) proto.getSelectionColumns = originalColumns;
		if (proto.getActiveSelectionText === getActiveSelectionText) proto.getActiveSelectionText = originalText;
		if (originalBounds && proto.getSelectionBounds === getSelectionBounds) proto.getSelectionBounds = originalBounds;
		if (originalMouse && proto.handleSelectionMouseEvent === handleSelectionMouseEvent) {
			proto.handleSelectionMouseEvent = originalMouse;
		}
		if (originalClear && proto.clearTextSelection === clearTextSelection) proto.clearTextSelection = originalClear;
		for (const state of [...SELECTIONS.values()]) cancelEditorSelection(state);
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

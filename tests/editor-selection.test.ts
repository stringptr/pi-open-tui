import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	type EditorComponent,
	type EditorTheme,
	HStack,
	Spacer,
	TuiAltScreen,
	type Terminal,
	VStack,
} from "@earendil-works/pi-tui";
import { installEditor } from "../extensions/open-tui/editor.ts";
import { installEditorSelectionHooks, setEditorFrame } from "../extensions/open-tui/editor-selection.ts";
import { stripAnsi } from "../extensions/open-tui/utils.ts";

const identity = (text: string) => text;
const editorTheme = {
	borderColor: identity,
	selectList: {
		selectedPrefix: identity,
		selectedText: identity,
		description: identity,
		scrollInfo: identity,
		noMatch: identity,
	},
} as EditorTheme;
const keybindings = { matches: () => false } as unknown as KeybindingsManager;

type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;

interface AltScreenInternals {
	stopped: boolean;
	altScreenActive: boolean;
	handleMouseEvent(event: { button: number; x: number; y: number; release: boolean }): void;
	getActiveSelectionText(): string | undefined;
}

interface HostOptions {
	columns?: number;
	rows?: number;
	text?: string;
	offset?: number;
}

interface EditorInternals {
	state: { lines: string[]; cursorLine: number; cursorCol: number };
	scrollOffset: number;
}

function editorInternals(editor: EditorComponent): EditorInternals {
	// SAFETY: Pi's CustomEditor exposes these fields at runtime for viewport tests.
	return editor as unknown as EditorInternals;
}

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function createFramedHost(t: TestContext, options: HostOptions = {}) {
	const terminal = { columns: options.columns ?? 40, rows: options.rows ?? 12, write() {} } as unknown as Terminal;
	const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	tui.requestRender = () => {};
	const internals = tui as unknown as AltScreenInternals;
	internals.stopped = false;
	internals.altScreenActive = true;
	let factory: EditorFactory | undefined;
	let editor: EditorComponent | undefined;
	const ctx = {
		ui: {
			getEditorComponent: () => factory,
			setEditorComponent(next: EditorFactory | undefined) {
				factory = next;
				const created = next?.(tui, editorTheme, keybindings) ?? new CustomEditor(tui, editorTheme, keybindings);
				editor = created;
				created.setPaddingX?.(2);
			},
		},
	} as unknown as ExtensionContext;
	const handle = installEditor({} as ExtensionAPI, ctx);
	t.after(() => handle.cleanup());
	assert.ok(editor);
	editor.setText(options.text ?? "hello\nworld");
	const editorContainer = new Container();
	editorContainer.addChild(editor);
	const outside: Component = { render: () => ["outside text"], invalidate() {} };
	const offset = options.offset;
	const root: Component = offset === undefined
		? new VStack([new Spacer(1), outside, new Spacer(1), editorContainer])
		: new HStack([
			{ component: { render: (width: number) => Array(4).fill("L".repeat(Math.max(0, width))), invalidate() {} }, basis: offset, minSize: offset },
			editorContainer,
		]);
	tui.setLayoutRoot(root);
	tui.renderNow();
	return { tui, internals, editor, handle };
}

function drag(internals: AltScreenInternals, from: readonly [number, number], to: readonly [number, number]): void {
	internals.handleMouseEvent({ button: 0, x: from[0], y: from[1], release: false });
	internals.handleMouseEvent({ button: 32, x: to[0], y: to[1], release: false });
	internals.handleMouseEvent({ button: 0, x: to[0], y: to[1], release: true });
}

function tripleClick(internals: AltScreenInternals, x: number, y: number): void {
	for (let click = 0; click < 3; click++) {
		internals.handleMouseEvent({ button: 0, x, y, release: false });
		internals.handleMouseEvent({ button: 0, x, y, release: true });
	}
}

test("restores selection hooks and preserves later wrappers", () => {
	const proto = TuiAltScreen.prototype as unknown as Record<string, unknown>;
	const originalColumns = proto.getSelectionColumns;
	const originalText = proto.getActiveSelectionText;
	const release = installEditorSelectionHooks();
	assert.notEqual(proto.getActiveSelectionText, originalText);
	const wrappedText = proto.getActiveSelectionText as (...args: unknown[]) => unknown;
	const later = function (this: unknown, ...args: unknown[]) {
		return wrappedText.apply(this, args);
	};
	proto.getActiveSelectionText = later;
	release();
	assert.equal(proto.getActiveSelectionText, later, "keep a later wrapper");
	assert.equal(proto.getSelectionColumns, originalColumns, "restore the unshadowed method");
	proto.getActiveSelectionText = originalText;
});

test("excludes the editor frame from multi-line selection and copy", (t) => {
	const { tui, internals } = createFramedHost(t);
	drag(internals, [2, 4], [6, 5]);
	assert.equal(internals.getActiveSelectionText(), "hello\nworld");
	tui.renderNow();
	const selected = tui.getScreenLines()[4]!.match(/\x1b\[7m([^\x1b]*)\x1b\[27m/);
	assert.ok(selected, "selection highlight is painted");
	assert.ok(!selected[1]!.includes("│"), "highlight excludes the rails");
	assert.ok(selected[1]!.includes("hello"));
});

test("excludes the editor frame from triple-click line selection", (t) => {
	const { internals } = createFramedHost(t);
	tripleClick(internals, 2, 4);
	assert.equal(internals.getActiveSelectionText(), "hello");
});

test("keeps single-line selection inside editor content unchanged", (t) => {
	const { internals } = createFramedHost(t);
	drag(internals, [2, 4], [6, 4]);
	assert.equal(internals.getActiveSelectionText(), "hello");
});

test("leaves selections outside the editor untouched and skips border rows when spanning", (t) => {
	const { internals } = createFramedHost(t);
	drag(internals, [0, 1], [6, 1]);
	assert.equal(internals.getActiveSelectionText(), "outside");

	drag(internals, [0, 1], [6, 5]);
	assert.equal(internals.getActiveSelectionText(), "outside text\n\nhello\nworld");
});

test("clamps selection columns to an offset editor box", (t) => {
	const { tui, internals } = createFramedHost(t, { offset: 3 });
	assert.match(stripAnsi(tui.getScreenLines()[0]!), /^LLL╭/);
	drag(internals, [5, 1], [9, 2]);
	assert.equal(internals.getActiveSelectionText(), "hello\nworld");
});

test("passes selection through when the frame geometry is cleared", (t) => {
	const { editor, internals } = createFramedHost(t);
	setEditorFrame(editor, undefined);
	drag(internals, [2, 4], [6, 5]);
	assert.match(internals.getActiveSelectionText() ?? "", /│/);
});

test("auto-scrolls up while dragging above the editor and stops inside", async (t) => {
	const text = Array.from({ length: 12 }, (_, index) => `line${index}`).join("\n");
	const { editor, internals } = createFramedHost(t, { rows: 12, text });
	const state = editorInternals(editor);
	assert.equal(state.scrollOffset, 7, "cursor at the end starts at the bottom viewport");

	internals.handleMouseEvent({ button: 0, x: 2, y: 4, release: false });
	internals.handleMouseEvent({ button: 32, x: 2, y: 1, release: false });
	assert.equal(state.scrollOffset, 6, "scrolling starts immediately above the frame");
	await wait(130);
	const afterWait = state.scrollOffset;
	assert.ok(afterWait < 6, "continues scrolling while the pointer stays above");
	const selected = internals.getActiveSelectionText() ?? "";
	assert.match(selected, /line6/);
	assert.ok(!selected.includes("│"));

	internals.handleMouseEvent({ button: 32, x: 2, y: 5, release: false });
	const stoppedAt = state.scrollOffset;
	await wait(120);
	assert.equal(state.scrollOffset, stoppedAt, "stops scrolling when the pointer returns inside");

	internals.handleMouseEvent({ button: 0, x: 2, y: 5, release: true });
	await wait(80);
	assert.equal(state.scrollOffset, stoppedAt, "release leaves scrolling stopped");
});

test("keeps drag state across editor renders during auto-scroll", async (t) => {
	const text = Array.from({ length: 12 }, (_, index) => `line${index}`).join("\n");
	const { tui, editor, internals } = createFramedHost(t, { rows: 12, text });
	const state = editorInternals(editor);
	state.state.cursorLine = 0;
	state.state.cursorCol = 0;
	tui.renderNow();

	internals.handleMouseEvent({ button: 0, x: 2, y: 4, release: false });
	tui.renderNow();
	internals.handleMouseEvent({ button: 32, x: 2, y: 10, release: false });
	assert.equal(state.scrollOffset, 1, "press render does not cancel the drag state");
	tui.renderNow();
	await wait(130);
	const afterWait = state.scrollOffset;
	assert.ok(afterWait > 1, "scroll render does not cancel the auto-scroll timer");
	tui.renderNow();
	assert.equal(state.scrollOffset, afterWait, "rendering keeps the viewport lock");
	assert.match(internals.getActiveSelectionText() ?? "", /line1/);

	internals.handleMouseEvent({ button: 0, x: 2, y: 10, release: true });
	assert.equal(Object.getOwnPropertyDescriptor(editor, "scrollOffset")?.get, undefined);
});

test("auto-scrolls down while dragging below the editor and releases the viewport lock", async (t) => {
	const text = Array.from({ length: 12 }, (_, index) => `line${index}`).join("\n");
	const { tui, editor, internals } = createFramedHost(t, { rows: 12, text });
	const state = editorInternals(editor);
	state.state.cursorLine = 0;
	state.state.cursorCol = 0;
	tui.renderNow();
	assert.equal(state.scrollOffset, 0);

	internals.handleMouseEvent({ button: 0, x: 2, y: 4, release: false });
	internals.handleMouseEvent({ button: 32, x: 2, y: 10, release: false });
	assert.equal(state.scrollOffset, 1, "scrolling starts immediately below the frame");
	await wait(130);
	const afterWait = state.scrollOffset;
	assert.ok(afterWait > 1, "continues scrolling while the pointer stays below");
	const selected = internals.getActiveSelectionText() ?? "";
	assert.match(selected, /line1/);
	assert.ok(!selected.includes("│"));

	internals.handleMouseEvent({ button: 0, x: 2, y: 10, release: true });
	const stoppedAt = state.scrollOffset;
	assert.equal(Object.getOwnPropertyDescriptor(editor, "scrollOffset")?.get, undefined, "release restores the editor viewport");
	await wait(120);
	assert.equal(state.scrollOffset, stoppedAt, "release stops auto-scrolling outside the editor");
});

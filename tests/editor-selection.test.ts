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

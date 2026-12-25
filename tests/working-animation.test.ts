import assert from "node:assert/strict";
import test from "node:test";
import {
	cylonFrame,
	helixFrame,
	snakeFrame,
	waveFrame,
	workingAnimationFrame,
} from "../extensions/open-tui/working-animation.ts";

const BLOCK_ONLY = /^[▁▂▃▄▅▆▇█]{7}$/;

test("wave frame is deterministic, seven block columns, and periodic", () => {
	for (let tick = 0; tick < 1000; tick++) {
		const frame = waveFrame(tick);
		assert.equal(frame, waveFrame(tick));
		assert.match(frame, BLOCK_ONLY, `tick ${tick}`);
		assert.ok(!/[\x00-\x1f\x7f]/.test(frame), `tick ${tick}: no control chars`);
	}
	for (let tick = 0; tick < 8; tick++) {
		assert.equal(waveFrame(tick), waveFrame(tick + 8));
		assert.notEqual(waveFrame(tick), waveFrame(tick + 1));
	}
	assert.equal(waveFrame(Number.NaN), waveFrame(0));
	assert.equal(waveFrame(-3), waveFrame(0));
	assert.equal(waveFrame(2.9), waveFrame(2));
});

test("helix frame is deterministic, seven columns, and periodic", () => {
	for (let tick = 0; tick < 8; tick++) {
		const frame = helixFrame(tick);
		assert.equal([...frame].length, 7, `tick ${tick}`);
		assert.ok(!/[\x00-\x1f\x7f]/.test(frame), `tick ${tick}: no control chars`);
		assert.equal(frame, helixFrame(tick + 8));
	}
	assert.equal(helixFrame(Number.NaN), helixFrame(0));
});

test("snake frame respects its width bounds and period", () => {
	for (const columns of [1, 3, 12, 24, 40]) {
		const expected = Math.max(3, Math.min(24, columns));
		for (let tick = 0; tick < 20; tick++) {
			assert.equal(snakeFrame(tick, columns).length, expected, `tick ${tick} width ${columns}`);
		}
	}
	assert.equal(snakeFrame(1, Number.NaN).length, 24);
	assert.equal(snakeFrame(Number.NaN), snakeFrame(0));
	for (let tick = 0; tick < 1056; tick += 97) {
		assert.equal(snakeFrame(tick), snakeFrame(tick + 1056));
	}
});

test("cylon frame respects its width bounds and period", () => {
	for (const columns of [1, 4, 8, 12, 20]) {
		const expected = Math.max(4, Math.min(12, columns));
		for (let tick = 0; tick < 20; tick++) {
			const frame = cylonFrame(tick, columns);
			assert.equal(frame.length, expected, `tick ${tick} width ${columns}`);
			assert.ok(frame.startsWith("[") && frame.endsWith("]"));
		}
	}
	assert.equal(cylonFrame(Number.NaN), cylonFrame(0));
	for (let tick = 0; tick < 16; tick++) {
		assert.equal(cylonFrame(tick), cylonFrame(tick + 16));
	}
});

test("animation frame dispatches on the selected style", () => {
	assert.equal(workingAnimationFrame("waves", 3), waveFrame(3));
	assert.equal(workingAnimationFrame("dna-helix", 3), helixFrame(3));
	assert.equal(workingAnimationFrame("snake", 3, 12), snakeFrame(3, 12));
	assert.equal(workingAnimationFrame("cylon-scanner", 3, 8), cylonFrame(3, 8));
	assert.equal(workingAnimationFrame("default", 3), "");
});

// Ported from pi-slate (MIT) — extensions/pi-slate/working-{wave,helix,snake,cylon}.ts.

export const WORKING_ANIMATIONS = ["default", "waves", "dna-helix", "snake", "cylon-scanner"] as const;
export type WorkingAnimation = (typeof WORKING_ANIMATIONS)[number];

export const WORKING_ANIMATION_INTERVAL_MS = 120;

const BLOCKS = "▁▂▃▄▅▆▇█";
const WAVE_COLUMNS = 7;
const WAVE_PERIOD = 8;

const HELIX_COLUMNS = 7;
const HELIX_PITCH = 6;
const HELIX_K = (2 * Math.PI) / HELIX_PITCH;
const HELIX_GROOVE = 0.64 * Math.PI;
const HELIX_CROSS = 0.75;
const HELIX_CREST = 0.45;
const HELIX_PERIOD = 8;

const SNAKE_SCALE = ["-", "~", "*", "'", "*", "~", "-", ".", ",", "_", ","];
const SNAKE_COLUMNS = 24;
const SNAKE_HOLD = 2;
const SNAKE_PERIOD = 1056;

const CYLON_COLUMNS = 12;

function safeTick(tick: number): number {
	return Number.isFinite(tick) ? Math.max(0, Math.floor(tick)) : 0;
}

export function waveFrame(tick: number): string {
	const step = safeTick(tick) % WAVE_PERIOD;
	let frame = "";
	for (let x = 0; x < WAVE_COLUMNS; x++) {
		frame += BLOCKS[Math.round(3.5 + 3.5 * Math.sin(((x - step) * Math.PI) / 4))];
	}
	return frame;
}

export function helixFrame(tick: number): string {
	const a = (safeTick(tick) % HELIX_PERIOD) * ((2 * Math.PI) / HELIX_PERIOD);
	let frame = "";
	for (let col = 0; col < HELIX_COLUMNS; col++) {
		const lead = HELIX_K * (col + 0.5) - a;
		const trail = lead - HELIX_GROOVE;
		const leadHeight = Math.cos(lead);
		const leadDepth = -Math.sin(lead);
		const trailHeight = Math.cos(trail);
		const trailDepth = -Math.sin(trail);
		if (Math.abs(leadHeight - trailHeight) < HELIX_CROSS) {
			frame += "╳";
			continue;
		}
		const height = leadDepth >= trailDepth ? leadHeight : trailHeight;
		if (height > HELIX_CREST) frame += "▔";
		else if (height < -HELIX_CREST) frame += "▁";
		else frame += "\\";
	}
	return frame;
}

export function snakeFrame(tick: number, columns = SNAKE_COLUMNS): string {
	const width = Math.max(3, Math.min(SNAKE_COLUMNS, Math.floor(columns) || SNAKE_COLUMNS));
	const step = Math.floor((safeTick(tick) % SNAKE_PERIOD) / SNAKE_HOLD);
	const headCol = Math.floor(step / 2) % width;
	const shift = step % SNAKE_SCALE.length;
	const len = Math.max(2, width - 5);
	let frame = "";
	for (let col = 0; col < width; col++) {
		const d = (((headCol - col) % width) + width) % width;
		if (d > len) frame += " ";
		else if (d === 0) frame += ">";
		else if (d === 1) frame += "@";
		else frame += SNAKE_SCALE[(d - 2 + shift) % SNAKE_SCALE.length];
	}
	return frame;
}

export function cylonFrame(tick: number, columns = CYLON_COLUMNS): string {
	const width = Math.max(4, Math.min(CYLON_COLUMNS, Math.floor(columns) || CYLON_COLUMNS));
	const inner = width - 2;
	const period = 2 * (inner - 2);
	const step = safeTick(tick) % period;
	const at = step <= inner - 2 ? step : period - step;
	return `[${" ".repeat(at)}==${" ".repeat(inner - 2 - at)}]`;
}

export function workingAnimationFrame(style: WorkingAnimation, tick: number, columns?: number): string {
	if (style === "waves") return waveFrame(tick);
	if (style === "dna-helix") return helixFrame(tick);
	if (style === "snake") return snakeFrame(tick, columns);
	if (style === "cylon-scanner") return cylonFrame(tick, columns);
	return "";
}

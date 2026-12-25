import type { Paper, Stroke } from "./types";

export interface Bounds {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
}

export const HIGHLIGHTER_ALPHA = 0.38;
export const PATTERN_STEP = 32;
const DOT_RADIUS = 1.3;

export function paperFill(paper: Paper | undefined): string {
	return paper?.color === "white" ? "#ffffff" : "#1a1a1a";
}

export function patternColor(paper: Paper | undefined): string {
	return paper?.color === "white" ? "#cfd8e3" : "#363b42";
}

export function dotColor(paper: Paper | undefined): string {
	return paper?.color === "white" ? "#a9b4c2" : "#565d66";
}

function luminance(hex: string): number {
	const m = /^#([0-9a-f]{6})/i.exec(hex);
	if (!m) return 0.5;
	const n = parseInt(m[1], 16);
	const f = (v: number) => {
		const c = v / 255;
		return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
	};
	return 0.2126 * f((n >> 16) & 255) + 0.7152 * f((n >> 8) & 255) + 0.0722 * f(n & 255);
}

/**
 * The color a stroke is shown in. White ink on white paper (and black ink on dark
 * paper) would vanish, so those swap. Boards without a chosen paper look as before.
 */
export function inkColor(hex: string, paper: Paper | undefined): string {
	if (!paper) return hex;
	const l = luminance(hex);
	if (paper.color === "white" && l > 0.85) return "#222222";
	if (paper.color === "dark" && l < 0.03) return "#f1f1f1";
	return hex;
}

export function strokeBounds(stroke: Stroke): Bounds {
	let minX = Infinity,
		minY = Infinity,
		maxX = -Infinity,
		maxY = -Infinity;
	const pad = stroke.size;
	for (const p of stroke.points) {
		if (p.x < minX) minX = p.x;
		if (p.y < minY) minY = p.y;
		if (p.x > maxX) maxX = p.x;
		if (p.y > maxY) maxY = p.y;
	}
	return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
}

export function boundsOf(strokes: Stroke[]): Bounds | null {
	let out: Bounds | null = null;
	for (const s of strokes) {
		if (s.points.length === 0) continue;
		const b = strokeBounds(s);
		out = out
			? {
					minX: Math.min(out.minX, b.minX),
					minY: Math.min(out.minY, b.minY),
					maxX: Math.max(out.maxX, b.maxX),
					maxY: Math.max(out.maxY, b.maxY),
				}
			: b;
	}
	return out;
}

export function overlaps(a: Bounds, b: Bounds): boolean {
	return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
	const dx = bx - ax;
	const dy = by - ay;
	const len2 = dx * dx + dy * dy;
	const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
	return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function strokeHit(stroke: Stroke, x: number, y: number, radius: number): boolean {
	const r = radius + (stroke.kind === "highlighter" ? stroke.size / 2 : stroke.size);
	const b = strokeBounds(stroke);
	if (x < b.minX - r || x > b.maxX + r || y < b.minY - r || y > b.maxY + r) return false;
	const pts = stroke.points;
	if (pts.length === 1) return Math.hypot(pts[0].x - x, pts[0].y - y) <= r;
	for (let i = 1; i < pts.length; i++) {
		if (distToSegment(x, y, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= r) return true;
	}
	return false;
}

/** Highlighter goes under the ink. */
export function paintOrder(strokes: Stroke[]): Stroke[] {
	const marks = strokes.filter((s) => s.kind === "highlighter");
	return marks.length ? [...marks, ...strokes.filter((s) => s.kind !== "highlighter")] : strokes;
}

/** Width of the segment between two points. */
export function segmentWidth(size: number, pa: number | undefined, pb: number | undefined): number {
	return Math.max(0.5, size * ((pa ?? 0.5) + (pb ?? 0.5)));
}

export function dotRadius(stroke: Stroke): number {
	return Math.max(0.5, stroke.size * (stroke.points[0].p ?? 0.5));
}

export function drawPaper(ctx: CanvasRenderingContext2D, paper: Paper | undefined, area: Bounds, scale: number): void {
	ctx.fillStyle = paperFill(paper);
	ctx.fillRect(area.minX, area.minY, area.maxX - area.minX, area.maxY - area.minY);
	if (!paper || paper.pattern === "plain") return;
	// Zoomed far out, the pattern would be a gray haze.
	let step = PATTERN_STEP;
	while (step * scale < 9) step *= 4;
	const x0 = Math.ceil(area.minX / step) * step;
	const y0 = Math.ceil(area.minY / step) * step;
	ctx.beginPath();
	if (paper.pattern === "dots") {
		const r = Math.max(DOT_RADIUS, 0.7 / scale);
		ctx.fillStyle = dotColor(paper);
		for (let y = y0; y <= area.maxY; y += step) {
			for (let x = x0; x <= area.maxX; x += step) {
				ctx.moveTo(x + r, y);
				ctx.arc(x, y, r, 0, Math.PI * 2);
			}
		}
		ctx.fill();
		return;
	}
	ctx.strokeStyle = patternColor(paper);
	ctx.lineWidth = Math.max(1, 0.8 / scale);
	for (let y = y0; y <= area.maxY; y += step) {
		ctx.moveTo(area.minX, y);
		ctx.lineTo(area.maxX, y);
	}
	if (paper.pattern === "grid") {
		for (let x = x0; x <= area.maxX; x += step) {
			ctx.moveTo(x, area.minY);
			ctx.lineTo(x, area.maxY);
		}
	}
	ctx.stroke();
}

export function drawStroke(ctx: CanvasRenderingContext2D, stroke: Stroke, paper: Paper | undefined): void {
	const pts = stroke.points;
	if (pts.length === 0) return;
	const color = inkColor(stroke.color, paper);
	ctx.strokeStyle = color;
	ctx.fillStyle = color;
	ctx.lineCap = "round";
	ctx.lineJoin = "round";

	if (stroke.kind === "highlighter") {
		ctx.save();
		ctx.globalAlpha = HIGHLIGHTER_ALPHA;
		if (pts.length === 1) {
			ctx.beginPath();
			ctx.arc(pts[0].x, pts[0].y, dotRadius(stroke), 0, Math.PI * 2);
			ctx.fill();
		} else {
			// One path, so that the stroke does not darken where its own parts meet.
			ctx.lineWidth = stroke.size;
			ctx.beginPath();
			ctx.moveTo(pts[0].x, pts[0].y);
			for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
			ctx.stroke();
		}
		ctx.restore();
		return;
	}

	if (pts.length === 1) {
		ctx.beginPath();
		ctx.arc(pts[0].x, pts[0].y, dotRadius(stroke), 0, Math.PI * 2);
		ctx.fill();
		return;
	}
	// Neighbors of the same width share one path.
	let width = segmentWidth(stroke.size, pts[0].p, pts[1].p);
	ctx.lineWidth = width;
	ctx.beginPath();
	ctx.moveTo(pts[0].x, pts[0].y);
	for (let i = 1; i < pts.length; i++) {
		const w = segmentWidth(stroke.size, pts[i - 1].p, pts[i].p);
		if (w !== width) {
			ctx.stroke();
			width = w;
			ctx.lineWidth = w;
			ctx.beginPath();
			ctx.moveTo(pts[i - 1].x, pts[i - 1].y);
		}
		ctx.lineTo(pts[i].x, pts[i].y);
	}
	ctx.stroke();
}

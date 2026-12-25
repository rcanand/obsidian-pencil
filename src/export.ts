import {
	Bounds,
	HIGHLIGHTER_ALPHA,
	PATTERN_STEP,
	boundsOf,
	dotColor,
	dotRadius,
	drawPaper,
	drawStroke,
	inkColor,
	overlaps,
	paintOrder,
	paperFill,
	patternColor,
	segmentWidth,
	strokeBounds,
} from "./draw";
import type { Paper, Stroke, WhiteboardData } from "./types";

export type PageSize = "fit" | "a4" | "letter";

const MARGIN = 24;
const PAGE_PT = { a4: [595.28, 841.89], letter: [612, 792] } as const;
const PAGE_MARGIN_PT = 28;
/** 96 canvas units to the inch, 72 PDF points to the inch. */
const PT = 0.75;
const MAX_PDF_PT = 14400;

const n = (v: number): string => {
	const s = v.toFixed(2).replace(/\.?0+$/, "");
	return s === "-0" ? "0" : s;
};

function contentArea(data: WhiteboardData, margin = MARGIN): Bounds {
	const b = boundsOf(data.strokes);
	if (!b) throw new Error("This drawing is empty.");
	return { minX: b.minX - margin, minY: b.minY - margin, maxX: b.maxX + margin, maxY: b.maxY + margin };
}

/** Runs of neighboring segments that have the same width. */
function runs(stroke: Stroke): { width: number; from: number; to: number }[] {
	const pts = stroke.points;
	if (stroke.kind === "highlighter") return [{ width: stroke.size, from: 0, to: pts.length - 1 }];
	const out: { width: number; from: number; to: number }[] = [];
	for (let i = 1; i < pts.length; i++) {
		// Tenths are enough: the eye cannot see less, and the file gets much smaller.
		const w = Math.max(0.5, Math.round(segmentWidth(stroke.size, pts[i - 1].p, pts[i].p) * 10) / 10);
		const last = out[out.length - 1];
		if (last && last.width === w) last.to = i;
		else out.push({ width: w, from: i - 1, to: i });
	}
	return out;
}

// ---------- SVG ----------

export function toSvg(data: WhiteboardData): string {
	const a = contentArea(data);
	const w = a.maxX - a.minX;
	const h = a.maxY - a.minY;
	const paper = data.paper;
	const out: string[] = [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${n(w)}" height="${n(h)}" viewBox="${n(a.minX)} ${n(a.minY)} ${n(w)} ${n(h)}">`,
	];
	const rect = (fill: string) => `<rect x="${n(a.minX)}" y="${n(a.minY)}" width="${n(w)}" height="${n(h)}" fill="${fill}"/>`;
	out.push(rect(paperFill(paper)));
	if (paper && paper.pattern !== "plain") {
		const s = PATTERN_STEP;
		const mark =
			paper.pattern === "dots"
				? `<circle cx="${s / 2}" cy="${s / 2}" r="1.3" fill="${dotColor(paper)}"/>`
				: `<path d="M0 ${s / 2}H${s}${paper.pattern === "grid" ? `M${s / 2} 0V${s}` : ""}" stroke="${patternColor(paper)}"/>`;
		out.push(`<defs><pattern id="paper" x="${s / 2}" y="${s / 2}" width="${s}" height="${s}" patternUnits="userSpaceOnUse">${mark}</pattern></defs>`);
		out.push(rect("url(#paper)"));
	}
	for (const st of paintOrder(data.strokes)) {
		if (!st.points.length) continue;
		const color = inkColor(st.color, paper).replace(/[^#0-9a-z(),.% ]/gi, "");
		const alpha = st.kind === "highlighter" ? ` opacity="${HIGHLIGHTER_ALPHA}"` : "";
		if (st.points.length === 1) {
			out.push(`<circle cx="${n(st.points[0].x)}" cy="${n(st.points[0].y)}" r="${n(dotRadius(st))}" fill="${color}"${alpha}/>`);
			continue;
		}
		out.push(`<g fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round"${alpha}>`);
		for (const r of runs(st)) {
			const d = st.points.slice(r.from, r.to + 1).map((p, i) => `${i ? "L" : "M"}${n(p.x)} ${n(p.y)}`);
			out.push(`<path stroke-width="${n(r.width)}" d="${d.join("")}"/>`);
		}
		out.push("</g>");
	}
	out.push("</svg>");
	return out.join("\n");
}

// ---------- PDF ----------

interface Page {
	/** Page size in points. */
	w: number;
	h: number;
	/** The part of the board on this page. */
	area: Bounds;
	/** Points for each canvas unit, and where the area starts on the page. */
	scale: number;
	left: number;
	top: number;
}

export function layoutPages(data: WhiteboardData, size: PageSize): Page[] {
	if (size === "fit") {
		const area = contentArea(data);
		const w = area.maxX - area.minX;
		const h = area.maxY - area.minY;
		const scale = Math.min(PT, MAX_PDF_PT / w, MAX_PDF_PT / h);
		return [{ w: w * scale, h: h * scale, area, scale, left: 0, top: 0 }];
	}
	const area = contentArea(data, 4);
	const w = area.maxX - area.minX;
	const h = area.maxY - area.minY;
	const [short, long] = PAGE_PT[size];
	const [pw, ph] = w > h * 1.15 ? [long, short] : [short, long];
	const innerW = pw - PAGE_MARGIN_PT * 2;
	const innerH = ph - PAGE_MARGIN_PT * 2;
	let scale = Math.min(PT, innerW / w);
	// A drawing that is a little too tall shrinks to one page. A long one goes on over several pages.
	if (h * scale > innerH && (h * scale) / innerH <= 1.35) scale = innerH / h;
	const step = innerH / scale;
	const count = Math.max(1, Math.ceil(h / step - 1e-6));
	const pages: Page[] = [];
	for (let i = 0; i < count; i++) {
		const minY = area.minY + i * step;
		pages.push({
			w: pw,
			h: ph,
			area: { minX: area.minX, maxX: area.maxX, minY, maxY: Math.min(area.maxY, minY + step) },
			scale,
			left: (pw - w * scale) / 2,
			top: PAGE_MARGIN_PT,
		});
	}
	return pages;
}

function rgb(hex: string): string {
	const m = /^#([0-9a-f]{6})/i.exec(hex);
	const v = m ? parseInt(m[1], 16) : 0x808080;
	return [(v >> 16) & 255, (v >> 8) & 255, v & 255].map((c) => (c / 255).toFixed(3)).join(" ");
}

function circle(x: number, y: number, r: number): string {
	const k = r * 0.5523;
	return (
		`${n(x + r)} ${n(y)} m ` +
		`${n(x + r)} ${n(y + k)} ${n(x + k)} ${n(y + r)} ${n(x)} ${n(y + r)} c ` +
		`${n(x - k)} ${n(y + r)} ${n(x - r)} ${n(y + k)} ${n(x - r)} ${n(y)} c ` +
		`${n(x - r)} ${n(y - k)} ${n(x - k)} ${n(y - r)} ${n(x)} ${n(y - r)} c ` +
		`${n(x + k)} ${n(y - r)} ${n(x + r)} ${n(y - k)} ${n(x + r)} ${n(y)} c h`
	);
}

function pageContent(data: WhiteboardData, page: Page): string {
	const { paper } = data;
	const out: string[] = [`q ${rgb(paperFill(paper))} rg 0 0 ${n(page.w)} ${n(page.h)} re f`];
	// From here on, coordinates are those of the board.
	const s = page.scale;
	const tx = page.left - page.area.minX * s;
	const ty = page.h - page.top + page.area.minY * s;
	out.push(`${s.toFixed(5)} 0 0 ${(-s).toFixed(5)} ${n(tx)} ${n(ty)} cm 1 J 1 j`);
	const full: Bounds = { minX: -tx / s, maxX: (page.w - tx) / s, minY: (ty - page.h) / s, maxY: ty / s };
	if (paper && paper.pattern !== "plain") {
		const step = PATTERN_STEP;
		const x0 = Math.ceil(full.minX / step) * step;
		const y0 = Math.ceil(full.minY / step) * step;
		if (paper.pattern === "dots") {
			out.push(`${rgb(dotColor(paper))} RG 2.6 w`);
			for (let y = y0; y <= full.maxY; y += step) {
				for (let x = x0; x <= full.maxX; x += step) out.push(`${n(x)} ${n(y)} m ${n(x)} ${n(y)} l`);
			}
			out.push("S");
		} else {
			out.push(`${rgb(patternColor(paper))} RG 1 w`);
			for (let y = y0; y <= full.maxY; y += step) out.push(`${n(full.minX)} ${n(y)} m ${n(full.maxX)} ${n(y)} l`);
			if (paper.pattern === "grid") {
				for (let x = x0; x <= full.maxX; x += step) out.push(`${n(x)} ${n(full.minY)} m ${n(x)} ${n(full.maxY)} l`);
			}
			out.push("S");
		}
	}
	const a = page.area;
	out.push(`${n(a.minX)} ${n(a.minY)} ${n(a.maxX - a.minX)} ${n(a.maxY - a.minY)} re W n`);
	for (const st of paintOrder(data.strokes)) {
		if (!st.points.length || !overlaps(strokeBounds(st), a)) continue;
		const color = rgb(inkColor(st.color, paper));
		out.push(`q ${color} RG ${color} rg${st.kind === "highlighter" ? " /H gs" : ""}`);
		if (st.points.length === 1) {
			out.push(`${circle(st.points[0].x, st.points[0].y, dotRadius(st))} f`);
		} else {
			for (const r of runs(st)) {
				const d = st.points.slice(r.from, r.to + 1).map((p, i) => `${n(p.x)} ${n(p.y)} ${i ? "l" : "m"}`);
				out.push(`${n(r.width)} w ${d.join(" ")} S`);
			}
		}
		out.push("Q");
	}
	out.push("Q");
	return out.join("\n");
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array | null> {
	try {
		const Stream = (globalThis as unknown as { CompressionStream?: new (f: string) => ReadableWritablePair }).CompressionStream;
		if (!Stream) return null;
		const stream = new Blob([bytes]).stream().pipeThrough(new Stream("deflate"));
		return new Uint8Array(await new Response(stream as ReadableStream).arrayBuffer());
	} catch {
		return null;
	}
}

export async function toPdf(data: WhiteboardData, size: PageSize): Promise<Uint8Array> {
	const pages = layoutPages(data, size);
	const enc = new TextEncoder();
	const parts: Uint8Array[] = [];
	const offsets: number[] = [];
	let at = 0;
	const put = (v: string | Uint8Array) => {
		const b = typeof v === "string" ? enc.encode(v) : v;
		parts.push(b);
		at += b.length;
	};
	const object = (id: number, body: () => void) => {
		offsets[id] = at;
		put(`${id} 0 obj\n`);
		body();
		put("\nendobj\n");
	};
	put("%PDF-1.4\n");
	put(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
	const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ");
	object(1, () => put("<< /Type /Catalog /Pages 2 0 R >>"));
	object(2, () => put(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`));
	object(3, () => put(`<< /Type /ExtGState /CA ${HIGHLIGHTER_ALPHA} /ca ${HIGHLIGHTER_ALPHA} >>`));
	for (let i = 0; i < pages.length; i++) {
		const page = pages[i];
		const id = 4 + i * 2;
		object(id, () =>
			put(
				`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(page.w)} ${n(page.h)}] ` +
					`/Resources << /ExtGState << /H 3 0 R >> >> /Contents ${id + 1} 0 R >>`,
			),
		);
		const raw = enc.encode(pageContent(data, page));
		const packed = await deflate(raw);
		const body = packed ?? raw;
		object(id + 1, () => {
			put(`<< /Length ${body.length}${packed ? " /Filter /FlateDecode" : ""} >>\nstream\n`);
			put(body);
			put("\nendstream");
		});
	}
	const count = 4 + pages.length * 2;
	const xref = at;
	put(`xref\n0 ${count}\n0000000000 65535 f \n`);
	for (let id = 1; id < count; id++) put(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
	put(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
	const out = new Uint8Array(at);
	let pos = 0;
	for (const p of parts) {
		out.set(p, pos);
		pos += p.length;
	}
	return out;
}

// ---------- PNG ----------

/** Pixels for each canvas unit: sharp, but within what an iPad can hold. */
export function pngScale(w: number, h: number): number {
	return Math.min(3, 8000 / w, 8000 / h, Math.sqrt(16_000_000 / (w * h)));
}

export async function toPng(data: WhiteboardData): Promise<Uint8Array> {
	const a = contentArea(data);
	const w = a.maxX - a.minX;
	const h = a.maxY - a.minY;
	const scale = pngScale(w, h);
	const canvas = document.createElement("canvas");
	canvas.width = Math.max(1, Math.round(w * scale));
	canvas.height = Math.max(1, Math.round(h * scale));
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("The picture could not be made.");
	ctx.scale(scale, scale);
	ctx.translate(-a.minX, -a.minY);
	drawPaper(ctx, data.paper, a, scale);
	for (const s of paintOrder(data.strokes)) drawStroke(ctx, s, data.paper);
	const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
	if (!blob) throw new Error("The picture could not be made.");
	return new Uint8Array(await blob.arrayBuffer());
}

/** The drawing on white paper, for printing. */
export function onWhite(data: WhiteboardData): WhiteboardData {
	return { ...data, paper: { color: "white", pattern: data.paper?.pattern ?? "plain" } };
}

export type { Paper };

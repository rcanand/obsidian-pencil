import assert from "node:assert/strict";
import { test } from "node:test";
import { boundsOf, inkColor, paintOrder, strokeHit } from "../src/draw";
import { layoutPages, onWhite, pngScale, toPdf, toSvg } from "../src/export";
import { Stroke, WhiteboardData, emptyData, parseData, serializeData } from "../src/types";

const line = (id: string, x0: number, y0: number, x1: number, y1: number, extra: Partial<Stroke> = {}): Stroke => ({
	id,
	color: "#ffffff",
	size: 3,
	points: [
		{ x: x0, y: y0, p: 0.5 },
		{ x: (x0 + x1) / 2, y: (y0 + y1) / 2, p: 0.8 },
		{ x: x1, y: y1, p: 0.3 },
	],
	...extra,
});
const board = (strokes: Stroke[], extra: Partial<WhiteboardData> = {}): WhiteboardData => ({ version: 1, strokes, ...extra });

// ---------- files ----------

test("boards made by 1.0.6 open unchanged", () => {
	const old = '{\n  "version": 1,\n  "strokes": [{"id":"a","color":"#fff","size":3,"points":[{"x":1,"y":2,"p":0.5}]}],\n  "view": {"x":1,"y":2,"scale":0.5}\n}';
	const d = parseData(old);
	assert.ok(d);
	assert.equal(d.paper, undefined);
	assert.deepEqual(JSON.parse(serializeData(d)), JSON.parse(old));
});

test("damaged files are reported, not opened as empty boards", () => {
	for (const bad of ["{", "[]", "null", "42", '{"strokes":"x"}', '{"strokes":[{"id":"a"}]}', '{"version":1,"strokes":[{"id":"a","col']) {
		assert.equal(parseData(bad), null, bad);
	}
	assert.deepEqual(parseData("  \n"), emptyData());
});

test("empty boards do not share their strokes", () => {
	parseData("")!.strokes.push(line("a", 0, 0, 1, 1));
	assert.equal(parseData("")!.strokes.length, 0);
});

test("unknown paper falls back to plain", () => {
	assert.deepEqual(parseData('{"strokes":[],"paper":{"color":"pink","pattern":"stars"}}')!.paper, { color: "dark", pattern: "plain" });
});

// ---------- drawing ----------

test("ink never vanishes into the paper, and old boards look the same", () => {
	assert.equal(inkColor("#ffffff", { color: "white", pattern: "plain" }), "#222222");
	assert.equal(inkColor("#222222", { color: "dark", pattern: "plain" }), "#f1f1f1");
	assert.equal(inkColor("#ef476f", { color: "white", pattern: "plain" }), "#ef476f");
	assert.equal(inkColor("#222222", undefined), "#222222");
});

test("highlighter is painted under the ink, order kept", () => {
	const s = [line("a", 0, 0, 1, 1), line("h", 0, 0, 1, 1, { kind: "highlighter" }), line("b", 0, 0, 1, 1)];
	assert.deepEqual(paintOrder(s).map((x) => x.id), ["h", "a", "b"]);
});

test("hit test and bounds", () => {
	const s = line("a", 0, 0, 100, 0);
	assert.ok(strokeHit(s, 50, 4, 2));
	assert.ok(!strokeHit(s, 50, 40, 2));
	assert.equal(boundsOf([]), null);
	assert.deepEqual(boundsOf([s]), { minX: -3, minY: -3, maxX: 103, maxY: 3 });
});

// ---------- export ----------

test("empty drawings cannot be exported", async () => {
	assert.throws(() => toSvg(board([])), /empty/);
	await assert.rejects(toPdf(board([]), "a4"), /empty/);
});

test("svg holds every stroke and no foreign markup", () => {
	const svg = toSvg(board([line("a", 0, 0, 100, 50), line("b", 5, 5, 6, 6, { color: '"><script>' }), { id: "c", color: "#06d6a0", size: 6, points: [{ x: 1, y: 1 }] }]));
	assert.equal((svg.match(/<g /g) ?? []).length, 2);
	assert.ok(svg.includes("<circle"));
	assert.ok(!svg.includes("<script"));
});

test("pdf cross references point at their objects", async () => {
	for (const size of ["fit", "a4", "letter"] as const) {
		const pdf = Buffer.from(await toPdf(board([line("a", 0, 0, 500, 4000)], { paper: { color: "white", pattern: "dots" } }), size));
		const text = pdf.toString("latin1");
		const xref = Number(/startxref\n(\d+)/.exec(text)![1]);
		assert.equal(text.slice(xref, xref + 4), "xref");
		const rows = text.slice(xref).split("\n").slice(3).filter((r) => / 00000 n/.test(r));
		rows.forEach((r, i) => assert.ok(text.startsWith(`${i + 1} 0 obj`, Number(r.slice(0, 10))), `object ${i + 1}`));
	}
});

test("pages: long drawings go on, wide ones turn, small ones stay small", () => {
	const long = layoutPages(board([line("a", 0, 0, 700, 5000)]), "a4");
	assert.ok(long.length > 3);
	assert.equal(long[0].area.maxY, long[1].area.minY);
	const b = boundsOf([line("a", 0, 0, 700, 5000)])!;
	assert.ok(long[0].area.minY <= b.minY && long[long.length - 1].area.maxY >= b.maxY);
	const wide = layoutPages(board([line("a", 0, 0, 2000, 300)]), "letter");
	assert.equal(wide.length, 1);
	assert.ok(wide[0].w > wide[0].h);
	assert.equal(layoutPages(board([line("a", 0, 0, 100, 100)]), "a4")[0].scale, 0.75);
	const huge = layoutPages(board([line("a", 0, 0, 90000, 90000)]), "fit")[0];
	assert.ok(huge.w <= 14401 && huge.h <= 14401);
});

test("png size stays within what an iPad can hold", () => {
	for (const [w, h] of [[100, 100], [20000, 200], [9000, 9000], [300, 50000]]) {
		const s = pngScale(w, h);
		assert.ok(s <= 3 && w * s <= 8000.1 && h * s <= 8000.1 && w * h * s * s <= 16_000_001);
	}
});

test("white paper for printing keeps the pattern and the original", () => {
	const d = board([], { paper: { color: "dark", pattern: "grid" } });
	assert.deepEqual(onWhite(d).paper, { color: "white", pattern: "grid" });
	assert.equal(d.paper!.color, "dark");
});

export { board, line };

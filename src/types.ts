export interface Point {
	x: number;
	y: number;
	/** Pressure 0..1. Undefined for non-pressure devices (treated as 0.5). */
	p?: number;
}

export interface Stroke {
	id: string;
	/** Hex color string like "#ffffff". */
	color: string;
	/** Base stroke thickness in canvas units. */
	size: number;
	points: Point[];
	/** Missing for normal ink. */
	kind?: "highlighter";
}

export type PaperColor = "dark" | "white";
export type PaperPattern = "plain" | "lines" | "grid" | "dots";

export interface Paper {
	color: PaperColor;
	pattern: PaperPattern;
}

export interface WhiteboardData {
	version: 1;
	/** Initial view transform (optional). */
	view?: { x: number; y: number; scale: number };
	/** Missing on boards made before paper could be chosen: plain dark. */
	paper?: Paper;
	strokes: Stroke[];
}

export function emptyData(paper?: Paper): WhiteboardData {
	return paper ? { version: 1, paper: { ...paper }, strokes: [] } : { version: 1, strokes: [] };
}

function validStroke(s: unknown): s is Stroke {
	const st = s as Stroke | null;
	return !!st && typeof st === "object" && Array.isArray(st.points) && typeof st.color === "string" && Number.isFinite(st.size);
}

/** Null when the text is not a readable whiteboard, so that nobody saves an empty board over it. */
export function parseData(text: string): WhiteboardData | null {
	const trimmed = text.trim();
	if (!trimmed) return emptyData();
	try {
		const data = JSON.parse(trimmed) as WhiteboardData;
		if (!data || typeof data !== "object" || Array.isArray(data)) return null;
		if (data.strokes === undefined) data.strokes = [];
		if (!Array.isArray(data.strokes) || !data.strokes.every(validStroke)) return null;
		const p = data.paper;
		if (p !== undefined) {
			data.paper = {
				color: p?.color === "white" ? "white" : "dark",
				pattern: p?.pattern === "lines" || p?.pattern === "grid" || p?.pattern === "dots" ? p.pattern : "plain",
			};
		}
		data.version = 1;
		return data;
	} catch {
		return null;
	}
}

export function serializeData(data: WhiteboardData): string {
	return JSON.stringify(data, null, 2);
}

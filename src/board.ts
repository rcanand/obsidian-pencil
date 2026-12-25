import { App, KeymapEventHandler, Menu, Scope, setIcon } from "obsidian";
import { ConfirmModal } from "./confirm";
import { Bounds, boundsOf, drawPaper, drawStroke, inkColor, overlaps, paintOrder, strokeBounds, strokeHit } from "./draw";
import { ICON } from "./icons";
import type PencilPlugin from "./main";
import { Paper, PaperColor, PaperPattern, Point, Stroke, WhiteboardData, emptyData } from "./types";

type Tool = "pencil" | "highlighter" | "eraser" | "select" | "pan";
type Role = "draw" | "erase" | "select" | "pan" | "pinch" | "ignore";

interface ViewTransform {
	x: number;
	y: number;
	scale: number;
}

interface ActivePointer {
	id: number;
	type: string;
	role: Role;
	clientX: number;
	clientY: number;
	stroke?: Stroke;
}

interface Snapshot {
	strokes: Stroke[];
	paper?: Paper;
}

interface Drag {
	pointerId: number;
	kind: "move" | "resize";
	startX: number;
	startY: number;
	box: Bounds;
	originals: Map<string, Stroke>;
	moved: boolean;
}

export interface BoardOptions {
	/** The drawing changed and wants to be saved. */
	onChange: () => void;
	onExport: () => void;
	/** Set for a drawing inside a note: adds a Done button, and keys work only while the drawing has focus. */
	onDone?: () => void;
	/** Whether single-key shortcuts belong to this board now. */
	hasKeys: () => boolean;
}

const BUILTIN_COLORS = ["#ffffff", "#f1f1f1", "#ffd166", "#ef476f", "#06d6a0", "#118ab2", "#c77dff", "#222222"];
const SIZES = [1.5, 3, 6, 12];
const HIGHLIGHTER_WIDTH = 6;
const MIN_SCALE = 0.05;
const MAX_SCALE = 20;
const ERASE_RADIUS = 8;
const HOLD_MS = 300;
const HANDLE = 7;

const TOOL_KEYS: Record<string, Tool> = { p: "pencil", e: "eraser", v: "select", h: "pan" };

function uid(): string {
	return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

/**
 * The canvas and its toolbar. A stroke never changes once it is in the drawing:
 * moving, resizing and recoloring put a new one in its place, so undo can keep
 * plain lists of strokes instead of copies of the whole drawing.
 */
export class Board {
	private data: WhiteboardData = emptyData();
	private view: ViewTransform = { x: 0, y: 0, scale: 1 };

	private readonly toolbar: HTMLDivElement;
	private readonly container: HTMLDivElement;
	private readonly canvas: HTMLCanvasElement;
	private readonly overlay: HTMLCanvasElement;
	private readonly statusEl: HTMLDivElement;
	private readonly app: App;

	private tool: Tool = "pencil";
	private color = BUILTIN_COLORS[0];
	private markColor = BUILTIN_COLORS[2];
	private size = SIZES[1];
	private heldKey: { key: string; since: number; back: Tool } | null = null;

	private pointers = new Map<number, ActivePointer>();
	/** Once a pen has been used, finger touches pan instead of draw. */
	private penSeen = false;
	private eraseSnapshot: Snapshot | null = null;
	private pinch: null | { ids: [number, number]; startDist: number; startScale: number; world: { x: number; y: number } } = null;
	private panStart: null | { pointerId: number; viewX: number; viewY: number; clientX: number; clientY: number } = null;
	private selectionBox: null | { pointerId: number; x0: number; y0: number; x1: number; y1: number } = null;
	private selected = new Set<string>();
	private drag: Drag | null = null;

	private undoStack: Snapshot[] = [];
	private redoStack: Snapshot[] = [];

	private readonly resizeObserver: ResizeObserver;
	private frame: number | null = null;
	private baseDirty = false;
	private dpr = 1;
	private fitWhenSized = false;

	private pressureBtn: HTMLButtonElement | null = null;
	private activeChecks = new WeakMap<HTMLElement, () => boolean>();
	private readonly keyDown = (e: KeyboardEvent) => this.onKeyDown(e);
	private readonly keyUp = (e: KeyboardEvent) => this.onKeyUp(e);

	constructor(
		root: HTMLElement,
		private readonly plugin: PencilPlugin,
		private readonly opts: BoardOptions,
	) {
		this.app = plugin.app;
		this.toolbar = root.createDiv({ cls: "pencil-toolbar" });
		this.container = root.createDiv({ cls: "pencil-canvas-wrap" });
		this.canvas = this.container.createEl("canvas", { cls: "pencil-canvas" });
		this.overlay = this.container.createEl("canvas", { cls: "pencil-canvas pencil-overlay" });
		this.statusEl = root.createDiv({ cls: "pencil-status" });
		this.buildToolbar();
		this.attachHandlers();
		window.addEventListener("keydown", this.keyDown);
		window.addEventListener("keyup", this.keyUp);
		this.resizeObserver = new ResizeObserver(() => this.resize());
		this.resizeObserver.observe(this.container);
		this.resize();
	}

	destroy(): void {
		window.removeEventListener("keydown", this.keyDown);
		window.removeEventListener("keyup", this.keyUp);
		this.resizeObserver.disconnect();
		if (this.frame !== null) window.cancelAnimationFrame(this.frame);
		this.frame = null;
	}

	/** Show a drawing. With `fit`, all of it is brought into view instead of the saved position. */
	setData(data: WhiteboardData, fit = false): void {
		this.data = data;
		this.undoStack = [];
		this.redoStack = [];
		this.selected.clear();
		this.selectionBox = null;
		this.drag = null;
		this.eraseSnapshot = null;
		this.view = data.view ? { ...data.view } : { x: 0, y: 0, scale: 1 };
		if (fit) this.fit(1);
		this.keepInkVisible();
		this.buildToolbar();
		this.requestRender();
	}

	getData(): WhiteboardData {
		return this.data;
	}

	/** Remember where the user was looking. */
	storeView(): void {
		this.data.view = { ...this.view };
	}

	// ---------- toolbar ----------

	private makeButton(label: string, short: string, icon: string, onClick: (e: MouseEvent) => void, isActive?: () => boolean): HTMLButtonElement {
		const btn = this.toolbar.createEl("button", { cls: "pencil-btn", attr: { "aria-label": label, title: label, type: "button" } });
		setIcon(btn, icon);
		const svg = btn.querySelector("svg");
		// WebKit collapses an inline <svg> that is a flex child to zero unless it has
		// width and height attributes. See flexbugs#184.
		if (svg) {
			svg.setAttribute("width", "18");
			svg.setAttribute("height", "18");
		}
		// On some older mobile builds icons come up blank: use a short text label.
		if (!svg || svg.innerHTML.trim().length === 0) {
			btn.empty();
			btn.addClass("pencil-btn-text");
			btn.setText(short);
		}
		btn.addEventListener("click", (e) => {
			e.preventDefault();
			onClick(e);
			this.refreshToolbar();
		});
		if (isActive) this.activeChecks.set(btn, isActive);
		return btn;
	}

	private separator(): void {
		this.toolbar.createDiv({ cls: "pencil-sep" });
	}

	private palette(): string[] {
		return [...BUILTIN_COLORS, ...this.plugin.settings.customColors];
	}

	private buildToolbar(): void {
		const tb = this.toolbar;
		tb.empty();

		if (this.opts.onDone) {
			const done = tb.createEl("button", { cls: "pencil-done mod-cta", text: "Done", attr: { type: "button" } });
			done.addEventListener("click", () => this.opts.onDone?.());
			this.separator();
		}

		this.makeButton("Pencil (P)", "Pen", ICON.pencil, () => this.setTool("pencil"), () => this.tool === "pencil");
		this.makeButton(
			"Highlighter",
			"Mark",
			ICON.highlighter,
			() => this.setTool("highlighter"),
			() => this.tool === "highlighter",
		);
		this.makeButton("Eraser (E, hold for a quick erase)", "Erase", ICON.eraser, () => this.setTool("eraser"), () => this.tool === "eraser");
		this.makeButton("Select (V)", "Select", ICON.select, () => this.setTool("select"), () => this.tool === "select");
		this.makeButton("Pan (H)", "Pan", ICON.hand, () => this.setTool("pan"), () => this.tool === "pan");
		this.separator();

		const shown = new Set<string>();
		this.palette().forEach((c, i) => {
			const custom = i >= BUILTIN_COLORS.length;
			// On white paper, white ink is black: one black is enough.
			const ink = this.ink(c);
			if (!custom && shown.has(ink)) return;
			shown.add(ink);
			const sw = tb.createDiv({
				cls: custom ? "pencil-swatch pencil-swatch-custom" : "pencil-swatch",
				attr: { "aria-label": `Color ${c}`, title: custom ? `${c} (long-press to remove)` : c },
			});
			sw.style.backgroundColor = ink;
			sw.addEventListener("click", (e) => {
				e.preventDefault();
				this.pickColor(c);
			});
			if (custom) this.attachLongPressRemove(sw, c);
			this.activeChecks.set(sw, () => this.ink(this.currentColor()) === ink);
		});

		const add = tb.createDiv({ cls: "pencil-swatch pencil-swatch-add", attr: { "aria-label": "Add color", title: "Add custom color" } });
		add.setText("+");
		// A see-through native color input over the "+": iOS opens the picker only
		// from a real touch on the input itself.
		const input = add.createEl("input", { type: "color" });
		input.addClass("pencil-color-input");
		input.value = this.currentColor();
		input.addEventListener("change", () => {
			if (input.value) void this.addCustomColor(input.value);
		});
		this.separator();

		for (const s of SIZES) {
			const sw = tb.createDiv({ cls: "pencil-size", attr: { "aria-label": `Size ${s}`, title: `Size ${s}` } });
			const dot = sw.createDiv({ cls: "pencil-size-dot" });
			const px = Math.max(2, Math.min(20, s * 2));
			dot.style.width = `${px}px`;
			dot.style.height = `${px}px`;
			sw.addEventListener("click", (e) => {
				e.preventDefault();
				this.size = s;
				this.refreshToolbar();
			});
			this.activeChecks.set(sw, () => this.size === s);
		}
		const inNote = !!this.opts.onDone;
		if (!inNote) this.pressureBtn = this.makeButton(
			"Pressure (pen thickness)",
			"Pressure",
			ICON.pressure,
			() => {
				this.plugin.settings.pressureEnabled = !this.plugin.settings.pressureEnabled;
				void this.plugin.saveSettings();
			},
			() => this.plugin.settings.pressureEnabled,
		);
		this.makeButton("Paper", "Paper", ICON.paper, (e) => this.openPaperMenu(e));
		this.separator();

		this.makeButton("Undo", "Undo", ICON.undo, () => this.undo());
		this.makeButton("Redo", "Redo", ICON.redo, () => this.redo());
		this.separator();

		// Inside a note there is less room, and pinch and scroll zoom as well.
		if (!inNote) {
			this.makeButton("Zoom in", "+", ICON.zoomIn, () => this.zoomAtCenter(1.2));
			this.makeButton("Zoom out", "−", ICON.zoomOut, () => this.zoomAtCenter(1 / 1.2));
		}
		this.makeButton("Fit", "Fit", ICON.fit, () => this.fit());
		if (!inNote) this.makeButton("Reset view", "Reset", ICON.reset, () => this.resetView());
		this.separator();

		const onSelection = (btn: HTMLElement) => btn.addClass("pencil-needs-selection");
		onSelection(this.makeButton("Duplicate selection", "Copy", ICON.duplicate, () => this.duplicateSelection()));
		onSelection(this.makeButton("Delete selection", "Del", ICON.trash, () => this.deleteSelection()));
		this.makeButton("Clear all", "Clear", ICON.clear, () => this.clearAllPrompt());
		this.separator();
		this.makeButton("Export", "Export", ICON.export, () => this.opts.onExport());

		this.refreshToolbar();
	}

	/** After a color, the paper, or a setting changed. */
	rebuildToolbar(): void {
		// Deferred: the color input lives inside the toolbar, and removing it inside its
		// own `change` event crashes iPhone's full-screen picker.
		window.setTimeout(() => this.buildToolbar(), 0);
	}

	private refreshToolbar(): void {
		this.toolbar.querySelectorAll<HTMLElement>("button, .pencil-swatch, .pencil-size").forEach((el) => {
			const check = this.activeChecks.get(el);
			if (check) el.toggleClass("is-active", check());
		});
		this.toolbar.toggleClass("has-selection", this.selected.size > 0);
		this.container.dataset.tool = this.tool;
		this.pressureBtn?.setAttribute(
			"title",
			this.plugin.settings.pressureEnabled
				? "Pressure thickness: on for pen input (tap to turn off)"
				: "Pressure thickness: off (tap to turn on for pen input)",
		);
	}

	private setTool(tool: Tool): void {
		this.tool = tool;
		this.refreshToolbar();
	}

	private ink(c: string): string {
		return inkColor(c, this.data.paper).toLowerCase();
	}

	private currentColor(): string {
		return this.tool === "highlighter" ? this.markColor : this.color;
	}

	private pickColor(c: string): void {
		if (this.tool === "highlighter") this.markColor = c;
		else this.color = c;
		if (this.tool === "select" && this.selected.size > 0) {
			this.pushUndo();
			this.data.strokes = this.data.strokes.map((s) => (this.selected.has(s.id) ? { ...s, color: c } : s));
			this.changed();
		}
		this.refreshToolbar();
	}

	private async addCustomColor(hex: string): Promise<void> {
		const c = hex.toLowerCase();
		if (!this.palette().some((x) => x.toLowerCase() === c)) {
			this.plugin.settings.customColors.push(c);
			await this.plugin.saveSettings();
		}
		if (this.tool === "highlighter") this.markColor = c;
		else this.color = c;
		this.rebuildToolbar();
	}

	private async removeCustomColor(hex: string): Promise<void> {
		const c = hex.toLowerCase();
		const list = this.plugin.settings.customColors;
		const i = list.findIndex((x) => x.toLowerCase() === c);
		if (i === -1) return;
		list.splice(i, 1);
		await this.plugin.saveSettings();
		if (this.color.toLowerCase() === c) this.color = BUILTIN_COLORS[0];
		if (this.markColor.toLowerCase() === c) this.markColor = BUILTIN_COLORS[2];
		this.rebuildToolbar();
	}

	private attachLongPressRemove(el: HTMLElement, hex: string): void {
		let timer: number | null = null;
		let fired = false;
		const clear = () => {
			if (timer !== null) window.clearTimeout(timer);
			timer = null;
		};
		const ask = () =>
			new ConfirmModal(this.app, `Remove color ${hex} from the palette?`, () => void this.removeCustomColor(hex), "Remove").open();
		el.addEventListener("pointerdown", (e) => {
			if (e.button !== 0) return;
			fired = false;
			clear();
			timer = window.setTimeout(() => {
				fired = true;
				timer = null;
				ask();
			}, 600);
		});
		for (const type of ["pointerup", "pointerleave", "pointercancel"]) el.addEventListener(type, clear);
		el.addEventListener("contextmenu", (e) => {
			e.preventDefault();
			clear();
			if (!fired) ask();
		});
		// The click that ends a long-press must not also pick the color.
		el.addEventListener(
			"click",
			(e) => {
				if (!fired) return;
				e.preventDefault();
				e.stopImmediatePropagation();
				fired = false;
			},
			true,
		);
	}

	private openPaperMenu(e: MouseEvent): void {
		const current: Paper = this.data.paper ?? { color: "dark", pattern: "plain" };
		const menu = new Menu();
		const color = (title: string, value: PaperColor) =>
			menu.addItem((i) => i.setTitle(title).setChecked(current.color === value).onClick(() => this.setPaper({ ...current, color: value })));
		const pattern = (title: string, value: PaperPattern) =>
			menu.addItem((i) =>
				i
					.setTitle(title)
					.setChecked(current.pattern === value)
					.onClick(() => this.setPaper({ ...current, pattern: value })),
			);
		color("Dark", "dark");
		color("White", "white");
		menu.addSeparator();
		pattern("Plain", "plain");
		pattern("Lines", "lines");
		pattern("Grid", "grid");
		pattern("Dots", "dots");
		const at = (e.currentTarget as HTMLElement | null)?.getBoundingClientRect();
		if (at) menu.showAtPosition({ x: at.left, y: at.bottom + 4 });
		else menu.showAtMouseEvent(e);
	}

	private setPaper(paper: Paper): void {
		this.pushUndo();
		this.data.paper = paper;
		this.keepInkVisible();
		this.changed();
		this.rebuildToolbar();
	}

	/** Near-black ink on dark paper: go to white, which shows on both papers. */
	private keepInkVisible(): void {
		if (!this.data.paper && this.color === "#222222") this.color = BUILTIN_COLORS[0];
	}

	// ---------- drawing on screen ----------

	private resize(): void {
		const rect = this.container.getBoundingClientRect();
		if (rect.width < 1 || rect.height < 1) return;
		this.dpr = window.devicePixelRatio || 1;
		const w = Math.max(1, Math.floor(rect.width * this.dpr));
		const h = Math.max(1, Math.floor(rect.height * this.dpr));
		for (const c of [this.canvas, this.overlay]) {
			if (c.width !== w) c.width = w;
			if (c.height !== h) c.height = h;
			c.style.width = `${rect.width}px`;
			c.style.height = `${rect.height}px`;
		}
		if (this.fitWhenSized) this.fit(1);
		this.requestRender();
	}

	/** `base` is false when only the stroke in progress or the selection box moved. */
	private requestRender(base = true): void {
		if (base) this.baseDirty = true;
		if (this.frame !== null) return;
		this.frame = window.requestAnimationFrame(() => {
			this.frame = null;
			if (this.baseDirty) this.renderBase();
			this.baseDirty = false;
			this.renderOverlay();
			this.updateStatus();
		});
	}

	private boardTransform(ctx: CanvasRenderingContext2D): void {
		const { x, y, scale } = this.view;
		ctx.setTransform(this.dpr * scale, 0, 0, this.dpr * scale, this.dpr * x, this.dpr * y);
	}

	private visibleArea(): Bounds {
		const { x, y, scale } = this.view;
		return {
			minX: -x / scale,
			minY: -y / scale,
			maxX: (this.canvas.width / this.dpr - x) / scale,
			maxY: (this.canvas.height / this.dpr - y) / scale,
		};
	}

	private renderBase(): void {
		const ctx = this.canvas.getContext("2d");
		if (!ctx) return;
		this.boardTransform(ctx);
		const area = this.visibleArea();
		drawPaper(ctx, this.data.paper, area, this.view.scale);
		for (const s of paintOrder(this.data.strokes)) {
			const b = strokeBounds(s);
			if (!overlaps(b, area)) continue;
			drawStroke(ctx, s, this.data.paper);
			if (this.selected.has(s.id)) this.dashed(ctx, b);
		}
	}

	private dashed(ctx: CanvasRenderingContext2D, b: Bounds): void {
		const px = 1 / this.view.scale;
		ctx.save();
		ctx.lineWidth = px;
		ctx.strokeStyle = "#5b9dff";
		ctx.setLineDash([4 * px, 4 * px]);
		ctx.strokeRect(b.minX, b.minY, b.maxX - b.minX, b.maxY - b.minY);
		ctx.restore();
	}

	private renderOverlay(): void {
		const ctx = this.overlay.getContext("2d");
		if (!ctx) return;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
		this.boardTransform(ctx);
		for (const p of this.pointers.values()) if (p.stroke) drawStroke(ctx, p.stroke, this.data.paper);
		const px = 1 / this.view.scale;
		const handle = this.handlePosition();
		if (handle) {
			ctx.fillStyle = "#5b9dff";
			ctx.strokeStyle = "#ffffff";
			ctx.lineWidth = 1.5 * px;
			ctx.beginPath();
			ctx.arc(handle.x, handle.y, HANDLE * px, 0, Math.PI * 2);
			ctx.fill();
			ctx.stroke();
		}
		if (this.selectionBox) {
			const { x0, y0, x1, y1 } = this.selectionBox;
			ctx.fillStyle = "rgba(91,157,255,0.12)";
			ctx.strokeStyle = "rgba(91,157,255,0.8)";
			ctx.lineWidth = px;
			ctx.setLineDash([4 * px, 4 * px]);
			ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
			ctx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
			ctx.setLineDash([]);
		}
	}

	private updateStatus(): void {
		const n = this.data.strokes.length;
		const parts = [`${n} ${n === 1 ? "stroke" : "strokes"}`, `${Math.round(this.view.scale * 100)}%`];
		if (this.selected.size > 0) parts.push(`${this.selected.size} selected`);
		const text = parts.join("  ·  ");
		if (this.statusEl.textContent !== text) this.statusEl.setText(text);
	}

	private toWorld(clientX: number, clientY: number): { x: number; y: number } {
		const rect = this.container.getBoundingClientRect();
		return { x: (clientX - rect.left - this.view.x) / this.view.scale, y: (clientY - rect.top - this.view.y) / this.view.scale };
	}

	// ---------- pointers ----------

	private attachHandlers(): void {
		const el = this.container;
		el.addEventListener("pointerdown", (e) => this.onPointerDown(e));
		el.addEventListener("pointermove", (e) => this.onPointerMove(e));
		for (const type of ["pointerup", "pointercancel", "pointerleave"] as const) {
			el.addEventListener(type, (e) => this.onPointerUp(e));
		}
		el.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
		el.addEventListener("contextmenu", (e) => e.preventDefault());
		// Without this, iPadOS takes quick pen strokes for Scribble, a double tap or a
		// long press, and the next stroke starts late or not at all.
		const own = (e: TouchEvent) => {
			if (e.cancelable) e.preventDefault();
			const stylus = Array.from(e.changedTouches).some((t) => (t as Touch & { touchType?: string }).touchType === "stylus");
			if (stylus || this.opts.onDone) e.stopPropagation();
		};
		for (const type of ["touchstart", "touchmove", "touchend"] as const) el.addEventListener(type, own, { passive: false });
		for (const type of ["selectstart", "dragstart"]) el.addEventListener(type, (e) => e.preventDefault());
	}

	private roleFor(e: PointerEvent): Role {
		if (e.pointerType === "touch") {
			const others = [...this.pointers.values()];
			// Rest your hand: while a pen draws, fingers do nothing.
			if (others.some((p) => p.type === "pen")) return "ignore";
			if (others.some((p) => p.type === "touch" && p.role !== "ignore")) return "pinch";
			if (this.penSeen) return "pan";
		} else if (e.pointerType === "mouse") {
			if (e.button === 1 || e.button === 2) return "pan";
			if (e.button !== 0) return "ignore";
		}
		if (this.tool === "pan") return "pan";
		if (this.tool === "eraser") return "erase";
		if (this.tool === "select") return "select";
		return "draw";
	}

	private onPointerDown(e: PointerEvent): void {
		try {
			this.container.setPointerCapture(e.pointerId);
		} catch {
			// The pointer is already gone.
		}
		if (e.pointerType === "pen") {
			this.penSeen = true;
			// The pen takes over from any finger that was there first.
			for (const p of this.pointers.values()) {
				if (p.type !== "touch") continue;
				p.role = "ignore";
				p.stroke = undefined;
			}
			this.panStart = null;
			this.pinch = null;
			this.selectionBox = null;
			this.requestRender(false);
		}
		const role = this.roleFor(e);
		const pointer: ActivePointer = { id: e.pointerId, type: e.pointerType, role, clientX: e.clientX, clientY: e.clientY };
		this.pointers.set(e.pointerId, pointer);
		const world = this.toWorld(e.clientX, e.clientY);

		if (role === "pinch") {
			this.finishErase();
			this.selectionBox = null;
			this.drag = null;
			const touches = [...this.pointers.values()].filter((p) => p.type === "touch" && p.role !== "ignore").slice(0, 2);
			for (const t of touches) {
				t.role = "pinch";
				t.stroke = undefined;
			}
			if (touches.length === 2) this.beginPinch(touches[0], touches[1]);
			this.requestRender(false);
		} else if (role === "pan") {
			this.panStart = { pointerId: e.pointerId, viewX: this.view.x, viewY: this.view.y, clientX: e.clientX, clientY: e.clientY };
		} else if (role === "draw") {
			const mark = this.tool === "highlighter";
			pointer.stroke = {
				id: uid(),
				color: this.currentColor(),
				size: mark ? this.size * HIGHLIGHTER_WIDTH : this.size,
				points: [this.pointFor(e)],
				...(mark ? { kind: "highlighter" as const } : {}),
			};
			this.requestRender(false);
		} else if (role === "erase") {
			this.eraseSnapshot = this.snapshot();
			this.eraseAt(world.x, world.y);
		} else if (role === "select") {
			this.beginSelection(e, world);
		}
	}

	private onPointerMove(e: PointerEvent): void {
		const p = this.pointers.get(e.pointerId);
		if (!p) return;
		p.clientX = e.clientX;
		p.clientY = e.clientY;

		if (p.role === "pinch") {
			this.updatePinch();
		} else if (p.role === "pan") {
			if (this.panStart?.pointerId !== e.pointerId) return;
			this.view.x = this.panStart.viewX + e.clientX - this.panStart.clientX;
			this.view.y = this.panStart.viewY + e.clientY - this.panStart.clientY;
			this.requestRender();
		} else if (p.role === "draw" && p.stroke) {
			// A fast pen reports several points in one event.
			const events = e.getCoalescedEvents?.() ?? [];
			for (const c of events.length > 0 ? events : [e]) this.extendStroke(p.stroke, this.pointFor(c));
			this.requestRender(false);
		} else if (p.role === "erase") {
			const events = e.getCoalescedEvents?.() ?? [];
			for (const c of events.length > 0 ? events : [e]) {
				const w = this.toWorld(c.clientX, c.clientY);
				this.eraseAt(w.x, w.y);
			}
		} else if (p.role === "select") {
			if (this.drag?.pointerId === e.pointerId) {
				this.continueDrag(e);
			} else if (this.selectionBox?.pointerId === e.pointerId) {
				const w = this.toWorld(e.clientX, e.clientY);
				this.selectionBox.x1 = w.x;
				this.selectionBox.y1 = w.y;
				this.requestRender(false);
			}
		}
	}

	private onPointerUp(e: PointerEvent): void {
		const p = this.pointers.get(e.pointerId);
		if (!p) return;
		this.pointers.delete(e.pointerId);

		if (p.stroke) this.finishStroke(p.stroke);
		if (p.role === "erase") this.finishErase();
		if (this.panStart?.pointerId === e.pointerId) this.panStart = null;
		if (this.pinch && this.pinch.ids.includes(e.pointerId)) {
			this.pinch = null;
			// The finger that stays goes on panning.
			const rest = [...this.pointers.values()].find((o) => o.role === "pinch");
			if (rest) {
				rest.role = "pan";
				this.panStart = { pointerId: rest.id, viewX: this.view.x, viewY: this.view.y, clientX: rest.clientX, clientY: rest.clientY };
			}
		}
		if (this.selectionBox?.pointerId === e.pointerId) this.commitSelectionBox();
		if (this.drag?.pointerId === e.pointerId) {
			const moved = this.drag.moved;
			this.drag = null;
			if (moved) this.changed();
		}
	}

	private pointFor(e: PointerEvent): Point {
		const w = this.toWorld(e.clientX, e.clientY);
		// 0.5 is the nominal thickness. Some browsers report 0 for a hovering pen.
		const pen = e.pointerType === "pen" && this.plugin.settings.pressureEnabled;
		return { x: w.x, y: w.y, p: pen ? Math.max(0.05, Math.min(1, e.pressure || 0.5)) : 0.5 };
	}

	private extendStroke(stroke: Stroke, point: Point): void {
		const last = stroke.points[stroke.points.length - 1];
		const dx = point.x - last.x;
		const dy = point.y - last.y;
		if (dx * dx + dy * dy < 0.25 / (this.view.scale * this.view.scale)) return;
		stroke.points.push(point);
	}

	private finishStroke(stroke: Stroke): void {
		this.pushUndo();
		this.data.strokes = [...this.data.strokes, stroke];
		const ctx = this.canvas.getContext("2d");
		if (ctx && !this.baseDirty && stroke.kind !== "highlighter") {
			// Ink goes on top, so there is no need to draw everything again.
			this.boardTransform(ctx);
			drawStroke(ctx, stroke, this.data.paper);
			this.requestRender(false);
			this.opts.onChange();
			return;
		}
		this.changed();
	}

	private eraseAt(x: number, y: number): void {
		const r = ERASE_RADIUS / this.view.scale;
		const rest = this.data.strokes.filter((s) => !strokeHit(s, x, y, r));
		if (rest.length === this.data.strokes.length) return;
		if (this.eraseSnapshot) {
			this.pushUndo(this.eraseSnapshot);
			this.eraseSnapshot = null;
		}
		this.data.strokes = rest;
		this.dropMissingSelection();
		this.changed();
	}

	private finishErase(): void {
		this.eraseSnapshot = null;
	}

	private beginPinch(a: ActivePointer, b: ActivePointer): void {
		this.panStart = null;
		this.pinch = {
			ids: [a.id, b.id],
			startDist: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
			startScale: this.view.scale,
			world: this.toWorld((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2),
		};
	}

	private updatePinch(): void {
		if (!this.pinch) return;
		const a = this.pointers.get(this.pinch.ids[0]);
		const b = this.pointers.get(this.pinch.ids[1]);
		if (!a || !b) return;
		const dist = Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
		const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, (this.pinch.startScale * dist) / this.pinch.startDist));
		const rect = this.container.getBoundingClientRect();
		this.view.scale = scale;
		this.view.x = (a.clientX + b.clientX) / 2 - rect.left - this.pinch.world.x * scale;
		this.view.y = (a.clientY + b.clientY) / 2 - rect.top - this.pinch.world.y * scale;
		this.requestRender();
	}

	private onWheel(e: WheelEvent): void {
		e.preventDefault();
		e.stopPropagation();
		if (e.ctrlKey || e.metaKey) {
			this.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.002));
		} else {
			this.view.x -= e.deltaX;
			this.view.y -= e.deltaY;
			this.requestRender();
		}
	}

	private zoomAt(clientX: number, clientY: number, factor: number): void {
		const rect = this.container.getBoundingClientRect();
		const w = this.toWorld(clientX, clientY);
		const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, this.view.scale * factor));
		this.view = { scale, x: clientX - rect.left - w.x * scale, y: clientY - rect.top - w.y * scale };
		this.requestRender();
	}

	private zoomAtCenter(factor: number): void {
		const rect = this.container.getBoundingClientRect();
		this.zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
	}

	private fit(maxScale = MAX_SCALE): void {
		const b = boundsOf(this.data.strokes);
		const rect = this.container.getBoundingClientRect();
		// Not on screen yet: try again when it has a size.
		this.fitWhenSized = rect.width < 1 || rect.height < 1;
		if (this.fitWhenSized) return;
		if (!b) {
			this.resetView();
			return;
		}
		const pad = Math.min(40, rect.width / 8, rect.height / 8);
		const scale = Math.max(
			MIN_SCALE,
			Math.min(maxScale, (rect.width - pad * 2) / Math.max(b.maxX - b.minX, 1), (rect.height - pad * 2) / Math.max(b.maxY - b.minY, 1)),
		);
		this.view = {
			scale,
			x: rect.width / 2 - ((b.minX + b.maxX) / 2) * scale,
			y: rect.height / 2 - ((b.minY + b.maxY) / 2) * scale,
		};
		this.requestRender();
	}

	private resetView(): void {
		this.view = { x: 0, y: 0, scale: 1 };
		this.requestRender();
	}

	// ---------- selection ----------

	private selectedStrokes(): Stroke[] {
		return this.data.strokes.filter((s) => this.selected.has(s.id));
	}

	private handlePosition(): { x: number; y: number } | null {
		if (this.selected.size === 0 || this.tool !== "select") return null;
		const b = boundsOf(this.selectedStrokes());
		return b && { x: b.maxX, y: b.maxY };
	}

	private beginSelection(e: PointerEvent, world: { x: number; y: number }): void {
		const handle = this.handlePosition();
		const reach = (e.pointerType === "mouse" ? HANDLE + 3 : 20) / this.view.scale;
		if (handle && Math.hypot(handle.x - world.x, handle.y - world.y) <= reach) {
			this.beginDrag(e, "resize");
			return;
		}
		const r = 4 / this.view.scale;
		const hits = this.data.strokes.filter((s) => strokeHit(s, world.x, world.y, r));
		if (hits.length > 0) {
			if (!hits.some((s) => this.selected.has(s.id))) this.selected = new Set([hits[hits.length - 1].id]);
			this.beginDrag(e, "move");
		} else {
			this.selected.clear();
			this.selectionBox = { pointerId: e.pointerId, x0: world.x, y0: world.y, x1: world.x, y1: world.y };
		}
		this.refreshToolbar();
		this.requestRender();
	}

	private commitSelectionBox(): void {
		if (!this.selectionBox) return;
		const { x0, y0, x1, y1 } = this.selectionBox;
		const box: Bounds = { minX: Math.min(x0, x1), minY: Math.min(y0, y1), maxX: Math.max(x0, x1), maxY: Math.max(y0, y1) };
		this.selected.clear();
		const tiny = 2 / this.view.scale;
		if (box.maxX - box.minX > tiny && box.maxY - box.minY > tiny) {
			for (const s of this.data.strokes) if (overlaps(box, strokeBounds(s))) this.selected.add(s.id);
		}
		this.selectionBox = null;
		this.refreshToolbar();
		this.requestRender();
	}

	private beginDrag(e: PointerEvent, kind: Drag["kind"]): void {
		const strokes = this.selectedStrokes();
		const box = boundsOf(strokes);
		if (!box) return;
		this.drag = {
			pointerId: e.pointerId,
			kind,
			startX: e.clientX,
			startY: e.clientY,
			box,
			originals: new Map(strokes.map((s) => [s.id, s])),
			moved: false,
		};
	}

	private continueDrag(e: PointerEvent): void {
		const d = this.drag;
		if (!d) return;
		const dx = (e.clientX - d.startX) / this.view.scale;
		const dy = (e.clientY - d.startY) / this.view.scale;
		if (!d.moved) {
			// A tap that shakes a little is not a move.
			if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < 2) return;
			this.pushUndo();
			d.moved = true;
		}
		let change: (s: Stroke) => Stroke;
		if (d.kind === "move") {
			change = (s) => ({ ...s, points: s.points.map((p) => ({ ...p, x: p.x + dx, y: p.y + dy })) });
		} else {
			const w = Math.max(1, d.box.maxX - d.box.minX);
			const h = Math.max(1, d.box.maxY - d.box.minY);
			const k = Math.max(0.1, Math.min(20, (Math.hypot(w, h) + (dx * w + dy * h) / Math.hypot(w, h)) / Math.hypot(w, h)));
			change = (s) => ({
				...s,
				size: s.size * k,
				points: s.points.map((p) => ({ ...p, x: d.box.minX + (p.x - d.box.minX) * k, y: d.box.minY + (p.y - d.box.minY) * k })),
			});
		}
		this.data.strokes = this.data.strokes.map((s) => {
			const o = d.originals.get(s.id);
			return o ? change(o) : s;
		});
		this.requestRender();
	}

	private duplicateSelection(): void {
		const strokes = this.selectedStrokes();
		if (strokes.length === 0) return;
		this.pushUndo();
		const by = 24 / this.view.scale;
		const copies = strokes.map((s) => ({ ...s, id: uid(), points: s.points.map((p) => ({ ...p, x: p.x + by, y: p.y + by })) }));
		this.data.strokes = [...this.data.strokes, ...copies];
		this.selected = new Set(copies.map((s) => s.id));
		this.changed();
	}

	private deleteSelection(): void {
		if (this.selected.size === 0) return;
		this.pushUndo();
		this.data.strokes = this.data.strokes.filter((s) => !this.selected.has(s.id));
		this.selected.clear();
		this.changed();
	}

	private dropMissingSelection(): void {
		const there = new Set(this.data.strokes.map((s) => s.id));
		for (const id of this.selected) if (!there.has(id)) this.selected.delete(id);
	}

	private clearAllPrompt(): void {
		if (this.data.strokes.length === 0) return;
		new ConfirmModal(
			this.app,
			"Clear the entire whiteboard?",
			() => {
				this.pushUndo();
				this.data.strokes = [];
				this.selected.clear();
				this.changed();
			},
			"Clear",
		).open();
	}

	// ---------- keys ----------

	/** Obsidian's own shortcuts come before `keydown`, and there Mod+D deletes a paragraph of the note. */
	registerKeys(scope: Scope): KeymapEventHandler {
		return scope.register(["Mod"], "d", (e) => {
			if (!e.repeat) this.duplicateSelection();
			return false;
		});
	}

	private ownsKey(e: KeyboardEvent): boolean {
		if (!this.opts.hasKeys() || activeDocument.querySelector(".modal-container, .menu")) return false;
		const el = e.target as HTMLElement | null;
		if (!el || !el.tagName) return true;
		if (["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)) return false;
		// A drawing inside a note sits in the note's editor, which is editable itself.
		return !el.isContentEditable || this.container.parentElement === el;
	}

	private onKeyDown(e: KeyboardEvent): void {
		if (!this.ownsKey(e)) return;
		const mod = e.metaKey || e.ctrlKey;
		const key = e.key.toLowerCase();
		const take = () => {
			e.preventDefault();
			e.stopPropagation();
		};
		if (mod && !e.shiftKey && key === "z") {
			take();
			this.undo();
		} else if (mod && (key === "y" || (e.shiftKey && key === "z"))) {
			take();
			this.redo();
		} else if (!mod && (key === "delete" || key === "backspace") && this.selected.size > 0) {
			take();
			this.deleteSelection();
		} else if (!mod && !e.altKey && TOOL_KEYS[key]) {
			take();
			if (e.repeat || this.heldKey?.key === key) return;
			this.heldKey = { key, since: Date.now(), back: this.tool };
			this.setTool(TOOL_KEYS[key]);
		}
	}

	/** A tool key that was held down gives the earlier tool back when it is released. */
	private onKeyUp(e: KeyboardEvent): void {
		const held = this.heldKey;
		if (!held || e.key.toLowerCase() !== held.key) return;
		this.heldKey = null;
		if (Date.now() - held.since >= HOLD_MS) this.setTool(held.back);
	}

	// ---------- history ----------

	private snapshot(): Snapshot {
		return { strokes: this.data.strokes, paper: this.data.paper };
	}

	private pushUndo(state = this.snapshot()): void {
		this.undoStack.push(state);
		if (this.undoStack.length > 200) this.undoStack.shift();
		this.redoStack = [];
	}

	private restore(from: Snapshot[], to: Snapshot[]): void {
		const state = from.pop();
		if (!state) return;
		to.push(this.snapshot());
		const paperChanged = state.paper !== this.data.paper;
		this.data.strokes = state.strokes;
		if (state.paper) this.data.paper = state.paper;
		else delete this.data.paper;
		this.selected.clear();
		this.changed();
		if (paperChanged) this.rebuildToolbar();
	}

	private undo(): void {
		this.restore(this.undoStack, this.redoStack);
	}

	private redo(): void {
		this.restore(this.redoStack, this.undoStack);
	}

	private changed(): void {
		this.refreshToolbar();
		this.requestRender();
		this.opts.onChange();
	}
}

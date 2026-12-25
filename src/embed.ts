import { Component, Notice, Scope, TFile, setIcon } from "obsidian";
import { Board } from "./board";
import { boundsOf, drawPaper, drawStroke, paintOrder } from "./draw";
import { ICON } from "./icons";
import type PencilPlugin from "./main";
import { WhiteboardData, parseData, serializeData } from "./types";

const MAX_HEIGHT = 460;
const PAD = 16;
const SAVE_MS = 800;

/** A drawing shown inside a note, which can be drawn on right there. */
export class DrawingEmbed extends Component {
	private readonly root: HTMLElement;
	private drawing: WhiteboardData | null = null;
	/** The text this embed last read or wrote, to tell its own saves from other changes. */
	private text: string | null = null;
	private board: Board | null = null;
	private saveTimer: number | null = null;
	/** Gives the drawing's shortcuts back to the note. Set while the drawing has focus. */
	private dropKeys: (() => void) | null = null;
	private closed = false;

	constructor(
		private readonly plugin: PencilPlugin,
		containerEl: HTMLElement,
		private readonly file: TFile,
	) {
		super();
		containerEl.addClass("pencil-embed-host");
		this.root = containerEl.createDiv({ cls: "pencil-embed", attr: { tabindex: "-1" } });
		const width = Number(containerEl.getAttribute("width"));
		if (width > 0) this.root.style.maxWidth = `${width}px`;
	}

	onload(): void {
		// The note's editor must not take these for clicks and typing in the text.
		for (const type of ["mousedown", "click", "dblclick", "pointerdown"]) {
			this.root.addEventListener(type, (e) => e.stopPropagation());
		}
		this.root.addEventListener("keydown", (e) => {
			if (this.board && e.key === "Escape") this.done();
		});
		this.root.addEventListener("focusin", () => this.takeKeys());
		this.root.addEventListener("focusout", (e) => {
			if (!this.root.contains(e.relatedTarget as Node | null)) this.releaseKeys();
		});
		this.registerEvent(
			this.plugin.app.vault.on("modify", (f) => {
				if (f.path === this.file.path) void this.loadFile();
			}),
		);
		this.plugin.embeds.add(this);
	}

	onunload(): void {
		this.closed = true;
		this.plugin.embeds.delete(this);
		void this.save();
		this.releaseKeys();
		this.board?.destroy();
		this.board = null;
	}

	/** Obsidian calls this once the embed is in the note. */
	async loadFile(): Promise<void> {
		let text: string;
		try {
			text = await this.plugin.app.vault.read(this.file);
		} catch {
			return;
		}
		if (this.closed || text === this.text || this.saveTimer !== null) return;
		this.text = text;
		this.drawing = parseData(text);
		if (this.board && this.drawing) {
			this.board.setData(this.drawing, true);
			return;
		}
		this.showPreview();
		if (this.drawing && this.plugin.editNext === this.file.path) {
			this.plugin.editNext = null;
			this.edit();
		}
	}

	rebuildToolbar(): void {
		this.board?.rebuildToolbar();
	}

	private takeKeys(): void {
		if (this.dropKeys || !this.board) return;
		const { keymap, workspace, scope: appScope } = this.plugin.app;
		// Obsidian keeps putting the scope of the note back on top, so the keys go in that one.
		let noteScope: Scope | null = null;
		workspace.iterateAllLeaves((leaf) => {
			if (leaf.view.containerEl.contains(this.root)) noteScope = leaf.view.scope;
		});
		const scope: Scope = noteScope ?? new Scope(appScope);
		const handler = this.board.registerKeys(scope);
		if (!noteScope) keymap.pushScope(scope);
		this.dropKeys = () => {
			scope.unregister(handler);
			if (!noteScope) keymap.popScope(scope);
		};
	}

	private releaseKeys(): void {
		this.dropKeys?.();
		this.dropKeys = null;
	}

	private showPreview(): void {
		this.releaseKeys();
		this.board?.destroy();
		this.board = null;
		this.root.empty();
		this.root.removeClass("is-editing");
		this.root.style.removeProperty("height");
		const data = this.drawing;
		if (!data) {
			this.root.createDiv({ cls: "pencil-embed-empty", text: "This drawing could not be read." });
			return;
		}
		const b = boundsOf(data.strokes);
		if (b) {
			const area = { minX: b.minX - PAD, minY: b.minY - PAD, maxX: b.maxX + PAD, maxY: b.maxY + PAD };
			const w = area.maxX - area.minX;
			const h = area.maxY - area.minY;
			const shown = Math.min(1, MAX_HEIGHT / h);
			// Twice the size on screen, within what an iPad can hold.
			const scale = Math.min(shown * 2, 4000 / w, 4000 / h);
			const canvas = this.root.createEl("canvas", { cls: "pencil-embed-picture", attr: { "aria-label": this.file.basename, role: "img" } });
			canvas.width = Math.max(1, Math.round(w * scale));
			canvas.height = Math.max(1, Math.round(h * scale));
			canvas.style.width = `${Math.round(w * shown)}px`;
			const ctx = canvas.getContext("2d");
			if (ctx) {
				ctx.scale(scale, scale);
				ctx.translate(-area.minX, -area.minY);
				drawPaper(ctx, data.paper, area, scale);
				for (const s of paintOrder(data.strokes)) drawStroke(ctx, s, data.paper);
			}
			canvas.addEventListener("dblclick", () => this.edit());
		} else {
			this.root.createDiv({ cls: "pencil-embed-empty", text: "Empty drawing" });
		}
		const bar = this.root.createDiv({ cls: "pencil-embed-bar" });
		const button = (label: string, icon: string, run: () => void) => {
			const el = bar.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label, type: "button" } });
			setIcon(el, icon);
			el.addEventListener("click", run);
		};
		button("Draw here", ICON.pencil, () => this.edit());
		button("Open whiteboard", ICON.fit, () => void this.plugin.app.workspace.getLeaf("tab").openFile(this.file));
	}

	private edit(): void {
		if (this.closed || this.board || !this.drawing) return;
		const height = this.root.getBoundingClientRect().height;
		this.root.empty();
		this.root.addClass("is-editing");
		this.root.style.height = `${Math.round(Math.max(380, Math.min(600, height + 100)))}px`;
		this.board = new Board(this.root, this.plugin, {
			onChange: () => this.saveSoon(),
			onExport: () => this.board && this.plugin.openExport(this.file, this.board.getData()),
			onDone: () => this.done(),
			hasKeys: () => this.root.contains(activeDocument.activeElement),
		});
		this.board.setData(this.drawing, true);
		this.root.addEventListener("pointerdown", () => this.root.focus({ preventScroll: true }), { capture: true });
		this.root.focus({ preventScroll: true });
		this.takeKeys();
	}

	private done(): void {
		if (!this.board) return;
		this.drawing = this.board.getData();
		void this.save();
		this.showPreview();
	}

	private saveSoon(): void {
		if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
		this.saveTimer = window.setTimeout(() => void this.save(), SAVE_MS);
	}

	private async save(): Promise<void> {
		if (this.saveTimer === null) return;
		window.clearTimeout(this.saveTimer);
		this.saveTimer = null;
		const data = this.board?.getData() ?? this.drawing;
		if (!data) return;
		const text = serializeData(data);
		if (text === this.text) return;
		this.text = text;
		try {
			await this.plugin.app.vault.modify(this.file, text);
		} catch (e) {
			console.error("Pencil: failed to save", e);
			new Notice("Pencil: failed to save drawing");
		}
	}
}

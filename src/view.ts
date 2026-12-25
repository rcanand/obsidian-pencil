import { Notice, Scope, TextFileView, WorkspaceLeaf } from "obsidian";
import { Board } from "./board";
import { ICON } from "./icons";
import type PencilPlugin from "./main";
import { emptyData, parseData, serializeData } from "./types";

export const VIEW_TYPE_PENCIL = "pencil-whiteboard";

export class PencilWhiteboardView extends TextFileView {
	private board: Board | null = null;
	/** The text of a file that is not a readable whiteboard. It is never written over. */
	private unreadable: string | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly plugin: PencilPlugin,
	) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_PENCIL;
	}

	getDisplayText(): string {
		return this.file ? this.file.basename : "Whiteboard";
	}

	getIcon(): string {
		return ICON.pencil;
	}

	getViewData(): string {
		if (this.unreadable !== null) return this.unreadable;
		return this.board ? serializeData(this.board.getData()) : this.data;
	}

	setViewData(text: string, _clear: boolean): void {
		const data = parseData(text);
		this.unreadable = data ? null : text;
		this.contentEl.toggleClass("is-unreadable", !data);
		this.board?.setData(data ?? emptyData());
	}

	clear(): void {
		this.unreadable = null;
		this.contentEl.removeClass("is-unreadable");
		this.board?.setData(emptyData());
	}

	async onOpen(): Promise<void> {
		const root = this.contentEl;
		root.empty();
		root.addClass("pencil-root");
		root.createDiv({
			cls: "pencil-unreadable",
			text: "This whiteboard could not be read, so nothing in it was changed. Your sync service or file history may have an earlier version.",
		});
		this.board = new Board(root, this.plugin, {
			onChange: () => this.save_(),
			onExport: () => this.exportDrawing(),
			hasKeys: () => this.unreadable === null && this.app.workspace.getActiveViewOfType(PencilWhiteboardView) === this,
		});
		this.scope = new Scope(this.app.scope);
		this.board.registerKeys(this.scope);
	}

	async onClose(): Promise<void> {
		this.board?.destroy();
		this.board = null;
		this.contentEl.empty();
	}

	rebuildToolbar(): void {
		this.board?.rebuildToolbar();
	}

	exportDrawing(): void {
		if (this.unreadable !== null || !this.board || !this.file) return;
		this.plugin.openExport(this.file, this.board.getData());
	}

	private save_(): void {
		if (this.unreadable !== null) return;
		this.board?.storeView();
		try {
			this.requestSave();
		} catch (e) {
			console.error("Pencil: failed to save", e);
			new Notice("Pencil: failed to save whiteboard");
		}
	}
}

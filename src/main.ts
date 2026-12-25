import { Component, MarkdownView, Notice, Platform, Plugin, TAbstractFile, TFile, WorkspaceLeaf, normalizePath } from "obsidian";
import { ICON, registerIcons } from "./icons";
import type { PageSize } from "./export";
import { ExportModal } from "./export-modal";
import { DrawingEmbed } from "./embed";
import { PencilSettingTab } from "./settings";
import { PaperColor, WhiteboardData, emptyData, parseData, serializeData } from "./types";
import { PencilWhiteboardView, VIEW_TYPE_PENCIL } from "./view";

const FILE_EXT = "pencil";

export interface PencilSettings {
	/** Hex colors the user has added to the palette via the picker. */
	customColors: string[];
	/** Whether pen pressure varies stroke thickness (when a pen is in use). */
	pressureEnabled: boolean;
	newPaper: "match" | PaperColor;
	lastExport?: { format: "pdf" | "png" | "svg"; page: PageSize; white: boolean };
}

const DEFAULT_SETTINGS: PencilSettings = {
	customColors: [],
	pressureEnabled: true,
	newPaper: "match",
};

/** Not in Obsidian's public types. Embeds stay plain links where it is missing. */
interface EmbedRegistry {
	registerExtension(ext: string, create: (ctx: { containerEl: HTMLElement }, file: TFile) => Component): void;
	unregisterExtension(ext: string): void;
}

export default class PencilPlugin extends Plugin {
	settings: PencilSettings = { ...DEFAULT_SETTINGS };
	readonly embeds = new Set<DrawingEmbed>();
	/** Path of a drawing that was just put into a note, and opens ready to draw. */
	editNext: string | null = null;
	private settingTab!: PencilSettingTab;

	async onload(): Promise<void> {
		registerIcons();
		await this.loadSettings();

		this.registerView(VIEW_TYPE_PENCIL, (leaf: WorkspaceLeaf) => new PencilWhiteboardView(leaf, this));
		this.registerExtensions([FILE_EXT], VIEW_TYPE_PENCIL);
		this.registerEmbeds();
		this.settingTab = new PencilSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.addRibbonIcon(ICON.pencil, "New whiteboard", () => void this.createAndOpenWhiteboard());
		this.addCommand({
			id: "create-whiteboard",
			name: "Create new whiteboard",
			callback: () => void this.createAndOpenWhiteboard(),
		});
		this.addCommand({
			id: "insert-drawing",
			name: "Insert drawing in note",
			icon: ICON.pencil,
			editorCheckCallback: (checking, _editor, ctx) => {
				if (!(ctx instanceof MarkdownView) || !ctx.file) return false;
				if (!checking) void this.insertDrawing(ctx);
				return true;
			},
		});
		this.addCommand({
			id: "export-drawing",
			name: "Export drawing",
			checkCallback: (checking) => {
				const view = this.app.workspace.getActiveViewOfType(PencilWhiteboardView);
				if (!view) return false;
				if (!checking) view.exportDrawing();
				return true;
			},
		});
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file: TAbstractFile) => {
				if (!(file instanceof TFile) || file.extension !== FILE_EXT) return;
				menu.addItem((i) => i.setTitle("Export drawing").setIcon(ICON.export).onClick(() => void this.exportFile(file)));
			}),
		);
	}

	/** Another device changed the settings, for example by adding a color. */
	async onExternalSettingsChange(): Promise<void> {
		await this.loadSettings();
		this.refreshUi();
	}

	/** Bring every open toolbar, and the settings page, up to date. */
	refreshUi(settingsToo = true): void {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_PENCIL)) {
			if (leaf.view instanceof PencilWhiteboardView) leaf.view.rebuildToolbar();
		}
		this.embeds.forEach((e) => e.rebuildToolbar());
		if (settingsToo && this.settingTab?.containerEl.isConnected) this.settingTab.display();
	}

	openExport(file: TFile, drawing: WhiteboardData): void {
		if (drawing.strokes.length === 0) {
			new Notice("Draw something first, then export it.");
			return;
		}
		new ExportModal(this.app, this, file, drawing).open();
	}

	private async exportFile(file: TFile): Promise<void> {
		const open = this.app.workspace
			.getLeavesOfType(VIEW_TYPE_PENCIL)
			.map((l) => l.view)
			.find((v) => v instanceof PencilWhiteboardView && v.file === file) as PencilWhiteboardView | undefined;
		if (open) {
			open.exportDrawing();
			return;
		}
		const data = parseData(await this.app.vault.read(file));
		if (data) this.openExport(file, data);
		else new Notice("This whiteboard could not be read.");
	}

	private registerEmbeds(): void {
		const registry = (this.app as unknown as { embedRegistry?: EmbedRegistry }).embedRegistry;
		if (!registry?.registerExtension) return;
		try {
			registry.registerExtension(FILE_EXT, (ctx, file) => new DrawingEmbed(this, ctx.containerEl, file));
			this.register(() => registry.unregisterExtension(FILE_EXT));
		} catch (e) {
			console.error("Pencil: drawings cannot be shown inside notes", e);
		}
	}

	private newDrawing(): string {
		const dark = this.settings.newPaper === "match" ? activeDocument.body.hasClass("theme-dark") : this.settings.newPaper === "dark";
		return serializeData(emptyData({ color: dark ? "dark" : "white", pattern: "plain" }));
	}

	private async createAndOpenWhiteboard(): Promise<void> {
		const parent = this.app.workspace.getActiveFile()?.parent;
		const path = this.uniquePath(parent && !parent.isRoot() ? parent.path : "", "Whiteboard");
		try {
			const file = await this.app.vault.create(path, this.newDrawing());
			await this.app.workspace.getLeaf(true).openFile(file);
		} catch (e) {
			console.error("Pencil: failed to create whiteboard", e);
			new Notice("Pencil: failed to create whiteboard");
		}
	}

	private async insertDrawing(view: MarkdownView): Promise<void> {
		const note = view.file;
		if (!note) return;
		try {
			const name = `${note.basename} drawing`;
			const files = this.app.fileManager as unknown as { getAvailablePathForAttachment?: (n: string, source: string) => Promise<string> };
			// The user's own choice of folder for attachments.
			const path = files.getAvailablePathForAttachment
				? await files.getAvailablePathForAttachment(`${name}.${FILE_EXT}`, note.path)
				: this.uniquePath(note.parent && !note.parent.isRoot() ? note.parent.path : "", name);
			const file = await this.app.vault.create(path, this.newDrawing());
			const link = `!${this.app.fileManager.generateMarkdownLink(file, note.path).replace(/^!/, "")}`;
			this.editNext = file.path;
			const { editor } = view;
			const at = editor.getCursor("to");
			const line = editor.getLine(at.line);
			const text = `${line.trim() ? "\n\n" : ""}${link}\n\n`;
			const end = { line: at.line, ch: line.length };
			editor.replaceRange(text, end);
			// The cursor goes below the drawing: on its line, Obsidian shows the link instead.
			editor.setCursor(editor.offsetToPos(editor.posToOffset(end) + text.length));
			if (Platform.isMobile) editor.blur();
		} catch (e) {
			this.editNext = null;
			console.error("Pencil: failed to insert drawing", e);
			new Notice("Pencil: failed to insert drawing");
		}
	}

	async loadSettings(): Promise<void> {
		const loaded = (await this.loadData()) as Partial<PencilSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded ?? {});
		this.settings.customColors = Array.isArray(this.settings.customColors) ? [...this.settings.customColors] : [];
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	private uniquePath(folder: string, base: string): string {
		const prefix = folder ? `${folder}/` : "";
		let path = normalizePath(`${prefix}${base}.${FILE_EXT}`);
		for (let i = 1; this.app.vault.getAbstractFileByPath(path); i++) path = normalizePath(`${prefix}${base} ${i}.${FILE_EXT}`);
		return path;
	}
}

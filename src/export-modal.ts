import { App, Modal, Notice, Setting, TFile, normalizePath } from "obsidian";
import type PencilPlugin from "./main";
import type { WhiteboardData } from "./types";
import { PageSize, onWhite, toPdf, toPng, toSvg } from "./export";

type Format = "pdf" | "png" | "svg";

export class ExportModal extends Modal {
	private format: Format;
	private page: PageSize;
	private white: boolean;

	constructor(
		app: App,
		private readonly plugin: PencilPlugin,
		private readonly file: TFile,
		private readonly drawing: WhiteboardData,
	) {
		super(app);
		const last = plugin.settings.lastExport;
		this.format = last?.format ?? "pdf";
		this.page = last?.page ?? "fit";
		this.white = last?.white ?? true;
	}

	onOpen(): void {
		this.titleEl.setText(`Export ${this.file.basename}`);
		this.draw();
	}

	private draw(): void {
		const { contentEl } = this;
		contentEl.empty();
		new Setting(contentEl).setName("Format").addDropdown((d) =>
			d
				.addOptions({ pdf: "PDF", png: "PNG picture", svg: "SVG" })
				.setValue(this.format)
				.onChange((v) => {
					this.format = v as Format;
					this.draw();
				}),
		);
		if (this.format === "pdf") {
			new Setting(contentEl).setName("Page").addDropdown((d) =>
				d
					.addOptions({ fit: "One page, as big as the drawing", a4: "A4 pages", letter: "Letter pages" })
					.setValue(this.page)
					.onChange((v) => (this.page = v as PageSize)),
			);
		}
		if (this.drawing.paper?.color !== "white") {
			new Setting(contentEl)
				.setName("White paper")
				.setDesc("Better for printing.")
				.addToggle((t) => t.setValue(this.white).onChange((v) => (this.white = v)));
		}
		new Setting(contentEl).addButton((b) =>
			b
				.setButtonText("Export")
				.setCta()
				.onClick(async () => {
					b.setDisabled(true).setButtonText("Exporting…");
					try {
						await this.export();
						this.close();
					} catch (e) {
						console.error("Pencil: export failed", e);
						new Notice(`Could not export: ${e instanceof Error ? e.message : String(e)}`);
						b.setDisabled(false).setButtonText("Export");
					}
				}),
		);
	}

	private async export(): Promise<void> {
		const data = this.white ? onWhite(this.drawing) : this.drawing;
		const path = this.freePath(this.format);
		let made: TFile;
		if (this.format === "svg") {
			made = await this.app.vault.create(path, toSvg(data));
		} else {
			const bytes = this.format === "pdf" ? await toPdf(data, this.page) : await toPng(data);
			made = await this.app.vault.createBinary(path, bytes.buffer as ArrayBuffer);
		}
		this.plugin.settings.lastExport = { format: this.format, page: this.page, white: this.white };
		await this.plugin.saveSettings();
		new Notice(`Saved as ${made.path}`);
		await this.app.workspace.getLeaf("tab").openFile(made);
	}

	private freePath(ext: string): string {
		const dir = this.file.parent && !this.file.parent.isRoot() ? `${this.file.parent.path}/` : "";
		let path = normalizePath(`${dir}${this.file.basename}.${ext}`);
		for (let i = 1; this.app.vault.getAbstractFileByPath(path); i++) path = normalizePath(`${dir}${this.file.basename} ${i}.${ext}`);
		return path;
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

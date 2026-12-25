import { App, PluginSettingTab, Setting } from "obsidian";
import type PencilPlugin from "./main";

export class PencilSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private readonly plugin: PencilPlugin,
	) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl, plugin } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("Paper for new whiteboards")
			.addDropdown((d) =>
				d
					.addOptions({ match: "Match Obsidian", dark: "Dark", white: "White" })
					.setValue(plugin.settings.newPaper)
					.onChange(async (v) => {
						plugin.settings.newPaper = v as typeof plugin.settings.newPaper;
						await plugin.saveSettings();
					}),
			);
		new Setting(containerEl)
			.setName("Pen pressure")
			.setDesc("Press harder for a thicker line.")
			.addToggle((t) =>
				t.setValue(plugin.settings.pressureEnabled).onChange(async (v) => {
					plugin.settings.pressureEnabled = v;
					await plugin.saveSettings();
					plugin.refreshUi(false);
				}),
			);

		new Setting(containerEl)
			.setName("Enjoying Pencil?")
			.setDesc("Coffee is welcome.")
			.addButton((b) => b.setButtonText("Buy me a coffee").onClick(() => void window.open("https://ko-fi.com/rcanand")));
	}
}

import { App, Modal, Notice, Setting } from "obsidian";
import { DueDateModal, colorizeCategoryOptions } from "./modal";
import type QuickNotesBoardPlugin from "./main";

/** Lunghezza massima del titolo ricavato dalla prima riga del testo. */
const AUTO_TITLE_MAX = 60;

/** Titolo ricavato dalla prima riga non vuota, senza i segni del Markdown (titoli, elenchi,
 * caselle, citazioni, grassetto, collegamenti). */
export function titleFromText(text: string): string {
	const line = text.split("\n").find((l) => l.trim() !== "") ?? "";
	const plain = line
		.replace(/^[\s>#]*(?:[-*+]\s+|\d+[.)]\s+)?(?:\[.\]\s+)?/, "")
		.replace(/!?\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[*_~`=]{2}|`/g, "")
		.trim();
	return plain.length > AUTO_TITLE_MAX ? `${plain.slice(0, AUTO_TITLE_MAX - 1).trimEnd()}…` : plain;
}

/** Finestra "Nota rapida": crea una quick note da qualunque punto di Obsidian, con la board
 * aperta o chiusa. Con `selection` nasce già compilata dal testo selezionato in una nota,
 * seguito dal collegamento di ritorno `originLink`. */
export class QuickCaptureModal extends Modal {
	private title = "";
	private content = "";
	private category = "";
	private readonly labelIds = new Set<string>();
	private withAlarm = false;
	private saved = false;

	constructor(
		app: App,
		private readonly plugin: QuickNotesBoardPlugin,
		selection = "",
		originLink = ""
	) {
		super(app);
		const text = selection.trim();
		if (text) {
			this.title = titleFromText(text);
			this.content = originLink ? `${text}\n\n↩ ${originLink}` : text;
		}
		// L'ultima categoria usata dalla cattura, se esiste ancora; altrimenti la prima.
		const { categories, lastCaptureCategory } = plugin.settings;
		const last = categories.find((c) => c.name === lastCaptureCategory);
		this.category = (last ?? categories[0])?.name ?? "";
	}

	onOpen() {
		this.plugin.playSound("dialog-new-note");
		const { contentEl } = this;
		const tr = (key: string) => this.plugin.tr(key);
		contentEl.addClass("qnb-capture");
		new Setting(contentEl).setName(tr("capture.heading")).setHeading();

		new Setting(contentEl).setName(tr("modal.newNote.titleLabel")).addText((text) => {
			text.setPlaceholder(tr("capture.titlePlaceholder"))
				.setValue(this.title)
				.onChange((value) => (this.title = value));
			text.inputEl.addEventListener("keydown", (evt) => {
				if (evt.key === "Enter" && !evt.isComposing && !evt.ctrlKey && !evt.metaKey) {
					evt.preventDefault();
					void this.submit();
				}
			});
		});

		const area = contentEl.createEl("textarea", { cls: "qnb-capture-text" });
		area.rows = 6;
		area.placeholder = tr("capture.textPlaceholder");
		area.value = this.content;
		area.addEventListener("input", () => (this.content = area.value));

		const { categories, labels } = this.plugin.settings;
		if (categories.length > 0) {
			new Setting(contentEl).setName(tr("modal.newNote.categoryLabel")).addDropdown((dd) => {
				for (const cat of categories) dd.addOption(cat.name, cat.name);
				dd.setValue(this.category).onChange((value) => (this.category = value));
				colorizeCategoryOptions(dd.selectEl, categories);
			});
		}

		if (labels.length > 0) {
			const row = contentEl.createDiv({ cls: "qnb-capture-labels" });
			for (const label of labels) {
				const chip = row.createEl("button", { cls: "qnb-label-chip" });
				chip.createSpan({ cls: "qnb-label-chip-dot" }).setCssStyles({ background: label.color || "#888888" });
				chip.createSpan({ text: label.name });
				chip.addEventListener("click", () => {
					if (!this.labelIds.delete(label.id)) this.labelIds.add(label.id);
					chip.toggleClass("is-active", this.labelIds.has(label.id));
				});
			}
		}

		new Setting(contentEl)
			.setName(tr("capture.alarm"))
			.setDesc(tr("capture.alarmDesc"))
			.addToggle((toggle) => toggle.setValue(this.withAlarm).onChange((value) => (this.withAlarm = value)));

		new Setting(contentEl)
			.setDesc(tr("capture.hint"))
			.addButton((btn) =>
				btn
					.setButtonText(tr("capture.save"))
					.setCta()
					.onClick(() => void this.submit())
			);

		this.scope.register(["Mod"], "Enter", () => {
			void this.submit();
			return false;
		});

		// Senza testo si parte dal titolo; con una selezione si è già pronti a confermare dal testo.
		const first = this.content ? area : contentEl.querySelector("input");
		window.setTimeout(() => first?.focus(), 0);
	}

	private async submit() {
		if (this.saved) return;
		const content = this.content.trim();
		const title = this.title.trim() || titleFromText(content);
		if (!title && !content) {
			new Notice(this.plugin.tr("capture.empty"));
			return;
		}
		this.saved = true;
		this.close();
		this.plugin.playSound("dialog-new-note-confirm");
		this.plugin.settings.lastCaptureCategory = this.category;
		await this.plugin.saveSettings();
		const note = await this.plugin.createNote({
			title,
			category: this.category,
			content,
			labelIds: Array.from(this.labelIds),
		});
		new Notice(this.plugin.tr("capture.saved", { category: note.category }));
		if (this.withAlarm) {
			new DueDateModal(this.app, this.plugin, note, () => this.plugin.refreshOpenNotes()).open();
		}
	}

	onClose() {
		this.contentEl.empty();
	}
}

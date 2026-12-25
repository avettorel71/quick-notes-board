import { Plugin, WorkspaceLeaf, normalizePath, Notice } from "obsidian";
import type { Editor, MarkdownFileInfo, Menu } from "obsidian";
import { QuickCaptureModal } from "./capture";
import { MissedRemindersModal, AlarmRingModal, WhatsNewModal, addRepeatInterval, computeNextSchedule, isWeekendDate } from "./modal";
import { currentChangelog, pendingChangelog } from "./changelog";
import { WidgetManager, WIDGET_BLOCK_NAME } from "./widgets";
import type { PomodoroPhase } from "./widgets";
import { replaceWidgetBlock } from "./workflow";
import { normalizeRecentColors, rememberColor } from "./tables";
import { GoalCelebration } from "./goalsCelebration";
import { playGoalSound } from "./goalsSound";
import { MAX_PENDING_CELEBRATIONS, bumpCounter, emptyGoalsState, evaluateGoals, normalizeGoalsState, resetMedals } from "./goals";
import type { CounterKind, Goal, GoalAction, GoalAwarded, GoalPeriod, GoalSources, GoalsState, PendingCelebration } from "./goals";
import { computeSnooze, formatClock, normalizeSnoozeMinutes } from "./snooze";
import {
	isHexColor,
	normalizeGradientDirection,
	resolveCategoryBackground,
	// ===== ANIMAZIONE SFUMATURA (inizio) =====
	normalizeGradientAnimationSeconds,
	// ===== ANIMAZIONE SFUMATURA (fine) =====
} from "./gradient";
import type { QnbGradientDirection, ResolvedCategoryBackground } from "./gradient";

// Compressione del file dati: etichetta riconoscibile all'inizio del file quando è
// compresso. La lettura si basa SEMPRE su questa etichetta, mai sull'impostazione
// dell'utente — così un cambio dell'interruttore non rischia mai di far leggere male un
// file già esistente sul disco (letto correttamente sia acceso che spento).
const COMPRESSION_MARKER = "%% QNB-COMPRESSED v1 %%\n";

function arrayBufferToBase64(buffer: ArrayBuffer): string {
	let binary = "";
	const bytes = new Uint8Array(buffer);
	const chunkSize = 8192; // evita "Maximum call stack size exceeded" su file grandi
	for (let i = 0; i < bytes.length; i += chunkSize) {
		binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunkSize)));
	}
	return btoa(binary);
}

function base64ToUint8Array(base64: string): Uint8Array {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

async function compressText(text: string): Promise<string> {
	const input = new TextEncoder().encode(text);
	const cs = new CompressionStream("gzip");
	const writer = cs.writable.getWriter();
	void writer.write(input);
	void writer.close();
	const compressedBuffer = await new Response(cs.readable).arrayBuffer();
	return arrayBufferToBase64(compressedBuffer);
}

/** Decomprime; lancia un'eccezione se i dati non sono un gzip valido (file corrotto),
 * apposta: non deve mai restituire un risultato "vuoto" in silenzio in quel caso. */
async function decompressText(base64: string): Promise<string> {
	const compressedBytes = base64ToUint8Array(base64);
	const ds = new DecompressionStream("gzip");
	const writer = ds.writable.getWriter();
	void writer.write(compressedBytes);
	void writer.close();
	const decompressedBuffer = await new Response(ds.readable).arrayBuffer();
	return new TextDecoder().decode(decompressedBuffer);
}

import { QuickNotesBoardView, VIEW_TYPE_QNB } from "./view";
import {
	QuickNotesBoardSettings,
	QuickNotesBoardSettingTab,
	DEFAULT_SETTINGS,
	QnbLang,
	QnbSoundEventId,
	QnbGroup,
	MAX_GROUP_DEPTH,
	QnbNoteIconConfig,
	QnbNoteIconId,
	DEFAULT_NOTE_ICON_ORDER,
	QnbLabel,
} from "./settings";
import { t } from "./i18n";

export type QnbFontFamily =
	| "default"
	| "sans"
	| "serif"
	| "mono"
	| "cursive"
	| "fantasy"
	| "arial"
	| "georgia"
	| "times"
	| "courier"
	| "verdana"
	| "trebuchet"
	| "palatino"
	| "garamond"
	| "comicsans"
	| "impact";

/** Valori CSS effettivi per ciascuna opzione di font (stringa vuota = eredita il font del tema).
 * Ogni font "reale" ha una catena di fallback sicura: se non è installato sul sistema,
 * il browser usa comunque la famiglia generica indicata per ultima, invece di un font casuale. */
export const FONT_FAMILY_CSS: Record<QnbFontFamily, string> = {
	default: "",
	sans: "sans-serif",
	serif: "serif",
	mono: "var(--font-monospace)",
	cursive: "cursive",
	fantasy: "fantasy",
	arial: "Arial, Helvetica, sans-serif",
	georgia: "Georgia, serif",
	times: "'Times New Roman', Times, serif",
	courier: "'Courier New', Courier, monospace",
	verdana: "Verdana, Geneva, sans-serif",
	trebuchet: "'Trebuchet MS', sans-serif",
	palatino: "'Palatino Linotype', 'Book Antiqua', Palatino, serif",
	garamond: "Garamond, serif",
	comicsans: "'Comic Sans MS', 'Comic Sans', cursive",
	impact: "Impact, Haettenschweiler, sans-serif",
};

const VALID_FONT_FAMILIES: QnbFontFamily[] = [
	"default",
	"sans",
	"serif",
	"mono",
	"cursive",
	"fantasy",
	"arial",
	"georgia",
	"times",
	"courier",
	"verdana",
	"trebuchet",
	"palatino",
	"garamond",
	"comicsans",
	"impact",
];

export interface QuickNote {
	id: string;
	title: string;
	category: string;
	/** Id del gruppo (o sottogruppo, a qualunque livello) a cui appartiene la nota; stringa vuota = nessun gruppo. */
	groupId: string;
	content: string;
	x: number;
	y: number;
	w: number;
	h: number;
	fontSize: number;
	fontFamily: QnbFontFamily;
	fontColor: string;
	bgColor: string;
	deleted: boolean;
	hidden: boolean;
	archived: boolean;
	/** Se true, "content" contiene il blob cifrato (vedi crypto.ts), non markdown in chiaro. */
	encrypted: boolean;
	/** Se true, la nota è sempre visibile e in primo piano: ignora "Tutte" e il nascondere per categoria/gruppo. */
	pinned: boolean;
	/** Timestamp (ms) di creazione e dell'ultima modifica del testo (non di posizione/categoria/ecc.). */
	createdAt: number;
	/** Nota "preferita": compare nella riga dedicata in toolbar (se la funzione è attiva). */
	favorite: boolean;
	/** Scadenza e avviso, tutti opzionali: assenti = nessuna scadenza impostata. */
	dueDate?: string; // "YYYY-MM-DD"
	reminderStartDate?: string; // "YYYY-MM-DD"
	reminderStartTime?: string; // "HH:MM"
	/** Se presente (e non vuoto), la nota usa "più orari nello stesso giorno" invece del
	 * singolo reminderStartTime: un allarme separato per ognuno, stesso giorno. Quando
	 * attivo, reminderStartTime viene ignorato. */
	reminderStartTimes?: string[];
	reminderIntervalMinutes?: number;
	/** Ripetizione: assente = nessuna. "reminderRepeatEvery" si usa solo con weekly/monthly. */
	reminderRepeat?: "daily" | "weekly" | "monthly" | "yearly";
	reminderRepeatEvery?: number;
	/** Se true, l'allarme (notifica, suono, bordo lampeggiante) non scatta mai di sabato
	 * o domenica, qualunque sia la ripetizione impostata. */
	skipWeekends?: boolean;
	/** Quante volte l'allarme è effettivamente scattato (notifica + suono). Assente = 0.
	 * Si azzera solo rimuovendo l'allarme dalla nota. */
	reminderFireCount?: number;
	/** Istante (ms) dell'ultima volta che l'allarme è effettivamente scattato. Assente = mai.
	 * Come il contatore, si azzera solo rimuovendo l'allarme dalla nota. */
	reminderLastFired?: number;
	/** Istante (ms) fino al quale l'allarme è in pausa dopo un "posticipo rapido". Finché è
	 * nel futuro, isNoteDueActive risponde falso (niente suono, bordo o notifica); allo
	 * scadere l'allarme torna normale e il campo viene azzerato. Assente = nessun
	 * posticipo. Nel file è salvato in secondi ("remsnooze"). */
	reminderSnoozeUntil?: number;
	/** Se true, l'allarme è disattivato a mano: resta salvato con tutte le sue impostazioni ma non
	 * suona, non lampeggia e non invia notifiche, e non avanza da solo. Nel file: "remoff". */
	reminderDisabled?: boolean;
	/** Id delle etichette assegnate a questa nota (elenco piatto, definito in
	 * Impostazioni). Una nota può averne quante ne vuole insieme. */
	labelIds?: string[];
	modifiedAt: number;
}

export const DEFAULT_FONT_SIZE = 14;
export const DEFAULT_FONT_FAMILY: QnbFontFamily = "default";
/** Stringa vuota = eredita il colore testo del tema. */
export const DEFAULT_FONT_COLOR = "";
/** Stringa vuota = eredita il colore di sfondo del tema. */
export const DEFAULT_BG_COLOR = "";

/** Ritorna "#111111" o "#ffffff" a seconda di quale contrasta meglio col colore di sfondo dato (hex). */
export function getContrastTextColor(hex: string): string {
	const clean = hex.replace("#", "");
	if (clean.length !== 6) return "#ffffff";
	const r = parseInt(clean.substring(0, 2), 16);
	const g = parseInt(clean.substring(2, 4), 16);
	const b = parseInt(clean.substring(4, 6), 16);
	const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
	return luminance > 0.6 ? "#111111" : "#ffffff";
}

/** Decodifica il nome del gruppo salvato nel file; in caso di dato corrotto, ripiega su "nessun gruppo" invece di far fallire il caricamento dell'intera nota. */
function safeDecodeURIComponent(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return "";
	}
}

/** Interpreta cre=/mod= letti dal file: le versioni precedenti del plugin salvavano i
 * millisecondi, la versione attuale salva i secondi (file più leggero). Un valore così
 * grande da essere già "troppo preciso" per essere in secondi per una data recente viene
 * riconosciuto automaticamente come millisecondi, mantenendo la compatibilità con i file
 * già salvati senza bisogno di alcuna migrazione esplicita. */
function parseTimestamp(raw: string | undefined): number {
	if (!raw) return Date.now();
	const value = parseInt(raw, 10);
	if (!Number.isFinite(value)) return Date.now();
	return value > 1e11 ? value : value * 1000;
}

/** Prefisso riconoscibile: distingue un id di gruppo "moderno" da un vecchio nome
 * codificato con encodeURIComponent (formato usato prima dei sottogruppi), durante
 * il parsing di note salvate da una versione precedente del plugin. */
const GROUP_ID_PREFIX = "grp_";

function generateGroupId(): string {
	return GROUP_ID_PREFIX + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** Legge un valore di provenienza sconosciuta (dati salvati, potenzialmente da una
 * versione precedente o modificati a mano) come un oggetto semplice, senza mai
 * assumerne la forma: un oggetto vuoto se non lo è davvero. Ogni proprietà letta da qui
 * resta "unknown" finché non viene controllata esplicitamente (typeof/Array.isArray),
 * invece di propagare "any" nel resto del codice. */
function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** Completa ricorsivamente i gruppi caricati da versioni precedenti (senza id o
 * senza array "groups"), senza mai perdere quelli già validi. */
function normalizeGroups(raw: unknown): QnbGroup[] {
	if (!Array.isArray(raw)) return [];
	return (raw as unknown[]).map((item) => {
		const g = asRecord(item);
		return {
			id: typeof g.id === "string" && g.id ? g.id : generateGroupId(),
			name: typeof g.name === "string" ? g.name : "",
			groups: normalizeGroups(g.groups),
		};
	});
}

const KNOWN_NOTE_ICON_IDS = new Set<string>(DEFAULT_NOTE_ICON_ORDER.map((cfg) => cfg.id));

/** Ripulisce l'ordine icone salvato: scarta eventuali id sconosciuti (es. una versione
 * precedente del plugin, o un file modificato a mano), e aggiunge in fondo — visibili di
 * default — le icone note mancanti dall'elenco salvato (es. una nuova icona introdotta
 * da un aggiornamento del plugin dopo che l'utente aveva già personalizzato l'ordine). */
function normalizeNoteIconOrder(raw: unknown): QnbNoteIconConfig[] {
	const result: QnbNoteIconConfig[] = [];
	const seen = new Set<string>();
	if (Array.isArray(raw)) {
		for (const item of raw as unknown[]) {
			const entry = asRecord(item);
			const id = entry.id;
			if (typeof id === "string" && KNOWN_NOTE_ICON_IDS.has(id) && !seen.has(id)) {
				seen.add(id);
				result.push({ id: id as QnbNoteIconId, visible: entry.visible !== false });
			}
		}
	}
	for (const cfg of DEFAULT_NOTE_ICON_ORDER) {
		if (!seen.has(cfg.id)) result.push({ ...cfg });
	}
	return result;
}

const DATA_FILE_NAME = "Quick notes board.md";
const DEFAULT_CATEGORY = "Generale";
const BACKGROUND_BASENAME = "board-background";

/** Forma del file dati del plugin (data.json), per evitare che il tipo "any" restituito
 * da loadData()/saveData() dell'API Obsidian si propaghi in giro nel codice: un unico
 * cast esplicito al confine, invece di lasciarlo implicito ovunque. */
interface QnbPluginDataFile {
	settings?: Record<string, unknown>;
	[key: string]: unknown;
}

/** Azioni che hanno un contatore giornaliero proprio (le altre si leggono dai dati della board). */
const COUNTER_ACTIONS: readonly GoalAction[] = ["archive", "pomodoro", "delete", "alarm", "alarmOff", "alarmOn", "moveNote", "resizeNote", "closeNote", "favorite", "emptyTrash", "restoreNote", "search", "tidyUp", "viewActivity", "widget", "alarmRing", "alarmRemove", "labelAdd", "labelRemove", "labelOrganize", "duplicate", "changeCategory", "chars", "label"];

export default class QuickNotesBoardPlugin extends Plugin {
	notes: QuickNote[] = [];
	settings: QuickNotesBoardSettings = DEFAULT_SETTINGS;
	/** Registro attività: data locale "YYYY-MM-DD" → id delle note il cui testo è stato
	 * modificato quel giorno (una nota conta una sola volta per giorno). Indipendente dalle
	 * note: cestinare o archiviare una nota non cancella l'attività passata. Salvato in
	 * data.json (chiave "activityLog"), non nel file delle note. */
	activityLog: Record<string, string[]> = {};
	/** Finché il registro non è stato letto da disco non va mai scritto: si rischierebbe di
	 * sovrascrivere quello salvato con uno vuoto. */
	private activityLogLoaded = false;
	/** Obiettivi, premi e contatori (data.json, chiave "goals"). Vedi goals.ts. */
	goals: GoalsState = emptyGoalsState();
	private goalsLoaded = false;
	/** Azioni compiute da controllare: si raccolgono e si valutano una sola volta, poco dopo,
	 * così una raffica di azioni (es. archiviare 30 note) costa un solo calcolo. */
	private goalActionsPending = new Set<GoalAction>();
	private goalFlushTimer: number | null = null;
	/** Ricerca in corso di digitazione: conta una sola volta, a digitazione ferma. */
	private goalSearchTimer: number | null = null;
	private goalSearchLast = "";
	private goalsDirty = false;
	private goalSaveTimer: number | null = null;
	/** La festa a schermo (una sola, dentro la board) e quella per cui è già partito il suono. */
	private celebration: GoalCelebration | null = null;
	private celebrationSoundFor: PendingCelebration | null = null;
	private celebrationNextTimer: number | null = null;
	/** Ultimo avviso di scadenza inviato per nota (solo in memoria: non sopravvive alla
	 * chiusura di Obsidian, come concordato). */
	private dueReminderLastFired = new Map<string, number>();
	/** Per le note con "più orari nello stesso giorno": quali orari (HH:MM) sono già
	 * stati "risolti" (fermati) oggi per quella nota, così non risuonano subito di nuovo
	 * per lo stesso slot — solo al prossimo orario della lista. Si azzera da solo quando
	 * cambia il giorno (confronto sulla data salvata insieme). Solo in memoria. */
	private resolvedAlarmSlots = new Map<string, { date: string; times: Set<string> }>();
	private pendingMissedAlarms: { title: string; missedDays: { date: string; times: string[] }[]; newDate: string }[] = [];
	/** true se il file dati risulta compresso ma non decomprimibile (danneggiato): in
	 * questo stato saveNotes() si rifiuta di scrivere, per non perdere i dati originali. */
	private dataFileCorrupted = false;
	/** Audio dell'allarme attualmente in loop per nota (finché non viene fermato). */
	private activeDueAlarms = new Map<string, HTMLAudioElement>();
	/** Finestra di dialogo aperta per nota mentre l'allarme suona: serve a chiuderla anche
	 * quando l'allarme viene fermato o posticipato da un'altra parte (icona della nota). */
	private activeDueDialogs = new Map<string, AlarmRingModal>();
	/** Vero se il file dati non esisteva ancora al caricamento: prima installazione. */
	private freshInstall = false;
	/** Note widget (blocco `QNBWidget`): disegno, timer condiviso e stato di cronometro e
	 * pomodoro. Lo stato con `id` è salvato in data.json (chiave "widgetState"). */
	widgets = new WidgetManager({
		lang: () => this.settings.language,
		accentLines: () => {
			if (!this.settings.widgetAccentLines) return null;
			// Valori non validi (file dati modificato a mano) tornano a quelli predefiniti.
			const color = isHexColor(this.settings.widgetAccentLineColor) ? this.settings.widgetAccentLineColor : "#2ca1be";
			const width = Math.min(8, Math.max(1, Math.round(Number(this.settings.widgetAccentLineWidth)) || 3));
			return { color, width };
		},
		persist: () => void this.saveSettings(),
		notifyPomodoro: (info) => this.notifyPomodoro(info),
		used: () => this.goalEvent("widget"),
		recentColors: () => this.settings.tableRecentColors,
		rememberColor: (hex) => void this.rememberTableColor(hex),
		sourceChanged: (root, oldSource, newSource) => this.widgetSourceChanged(root, oldSource, newSource),
	});
	/** Finché lo stato dei widget non è stato letto da disco non va mai scritto. */
	private widgetStateLoaded = false;
	/** Istante di caricamento del plugin: serve a distinguere gli orari saltati perché
	 * Obsidian era chiuso da un allarme appena impostato per un orario già passato. */
	private readonly loadedAtMs = Date.now();

	tr(key: string, vars?: Record<string, string>): string {
		return t(this.settings.language, key, vars);
	}

	async onload() {
		// Le impostazioni (lingua compresa) vanno caricate PRIMA delle note, così
		// eventuali testi di default usati durante il parsing sono nella lingua giusta.
		await this.loadSettings();
		await this.loadNotes();
		await this.loadActivityLog();
		await this.loadWidgetState();
		await this.loadGoals();

		// Note widget: il blocco ```QNBWidget è sostituito da un widget vivo. Registrato anche in
		// minuscolo, nel caso Obsidian confronti il nome del linguaggio senza badare alle maiuscole.
		for (const name of [WIDGET_BLOCK_NAME, WIDGET_BLOCK_NAME.toLowerCase()]) {
			this.registerMarkdownCodeBlockProcessor(name, (source, el) => {
				this.widgets.render(source, el);
			});
		}
		// Un solo timer per tutti i widget, che chiude anche le fasi del pomodoro a board chiusa.
		this.registerInterval(window.setInterval(() => this.widgets.tick(), 100));

		this.registerView(
			VIEW_TYPE_QNB,
			(leaf: WorkspaceLeaf) => new QuickNotesBoardView(leaf, this)
		);

		this.addSettingTab(new QuickNotesBoardSettingTab(this.app, this));

		this.addRibbonIcon("layout-dashboard", this.tr("ribbon.open"), () => {
			void this.activateView();
		});

		this.addCommand({
			id: "open-board",
			name: this.tr("command.open"),
			callback: () => void this.activateView(),
		});

		this.addCommand({
			id: "quick-capture",
			name: this.tr("command.capture"),
			callback: () => new QuickCaptureModal(this.app, this).open(),
		});

		// "Invia alla board": dal menu del tasto destro sul testo selezionato, o da comando.
		this.addCommand({
			id: "send-selection",
			name: this.tr("command.sendSelection"),
			editorCheckCallback: (checking, editor, ctx) => {
				if (!editor.somethingSelected()) return false;
				if (!checking) this.sendSelectionToBoard(editor, ctx);
				return true;
			},
		});
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor, info: MarkdownFileInfo) => {
				if (!editor.somethingSelected()) return;
				menu.addItem((item) =>
					item
						.setTitle(this.tr("menu.sendSelection"))
						.setIcon("layout-dashboard")
						.onClick(() => this.sendSelectionToBoard(editor, info))
				);
			})
		);

		this.addCommand({
			id: "show-whats-new",
			name: this.tr("command.whatsNew"),
			callback: () => this.openWhatsNew(),
		});

		// Novità dopo un aggiornamento: a Obsidian completamente caricato, così la finestra
		// non compare nel mezzo dell'avvio.
		this.app.workspace.onLayoutReady(() => void this.maybeShowWhatsNew());

		// Le feste degli obiettivi vivono solo dentro la board: partono quando è la scheda davanti,
		// si fermano se si passa ad altro e riprendono al ritorno.
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.showNextCelebration()));
		this.app.workspace.onLayoutReady(() => this.showNextCelebration());

		// Avvisi di scadenza: girano a livello di plugin (non della vista), così
		// continuano a scattare anche a pannello board chiuso, finché Obsidian resta
		// aperto. registerInterval lo ripulisce da solo alla disattivazione del plugin.
		// 5 secondi (non più 30): bordo e allarme sonoro restano quindi sempre entro
		// pochi secondi dal momento esatto in cui la nota entra/esce dalla finestra di
		// allarme, invece di poter apparire con fino a mezzo minuto di scarto tra loro.
		this.checkDueReminders();
		this.registerInterval(window.setInterval(() => this.checkDueReminders(), 5000));
	}

	/** Apre la Nota rapida con il testo selezionato e il collegamento alla nota di provenienza. */
	private sendSelectionToBoard(editor: Editor, info: MarkdownFileInfo) {
		const link = info.file ? this.app.fileManager.generateMarkdownLink(info.file, "") : "";
		new QuickCaptureModal(this.app, this, editor.getSelection(), link).open();
	}

	/** Crea una quick note con l'aspetto predefinito, la salva e aggiorna le board aperte.
	 * È l'unico punto in cui nasce una nota nuova (finestra "Nuova nota" e Nota rapida). */
	async createNote(fields: { title: string; category: string; groupId?: string; content: string; labelIds?: string[] }): Promise<QuickNote> {
		const offset = (this.notes.length % 8) * 24;
		const labelIds = fields.labelIds ?? [];
		const now = Date.now();
		const note: QuickNote = {
			id: createNoteId(),
			title: fields.title || this.tr("view.note.untitled"),
			category: fields.category || "Generale",
			groupId: fields.groupId || "",
			content: fields.content,
			labelIds: labelIds.length > 0 ? labelIds : undefined,
			x: 40 + offset,
			y: 40 + offset,
			w: this.settings.defaultNoteWidth,
			h: this.settings.defaultNoteHeight,
			fontSize: DEFAULT_FONT_SIZE,
			fontFamily: DEFAULT_FONT_FAMILY,
			fontColor: DEFAULT_FONT_COLOR,
			bgColor: DEFAULT_BG_COLOR,
			deleted: false,
			hidden: false,
			archived: false,
			encrypted: false,
			pinned: false,
			createdAt: now,
			modifiedAt: now,
			favorite: false,
		};
		this.notes.push(note);
		await this.saveNotes();
		this.goalEvent("create");
		this.goalEvent("chars", note.content.length);
		for (const id of labelIds) this.goalEvent("label", 1, id);
		this.refreshOpenNotes();
		return note;
	}

	/** Ridisegna le note delle board aperte, senza ricostruire la barra degli strumenti. */
	refreshOpenNotes() {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_QNB)) {
			// Una scheda non ancora caricata da Obsidian non è la vista vera: si disegnerà da sé.
			if (leaf.view instanceof QuickNotesBoardView) leaf.view.refreshNotes();
		}
	}

	/** Dopo un aggiornamento apre, una sola volta, le novità delle versioni non ancora viste.
	 * Alla prima installazione non mostra nulla. Con l'opzione spenta salta le novità ma
	 * ricorda la versione, così riaccenderla non fa comparire vecchie versioni. */
	private async maybeShowWhatsNew() {
		const current = this.manifest.version;
		const lastSeen = this.settings.lastSeenVersion;
		if (lastSeen === current) return;
		const entries =
			this.freshInstall || !this.settings.showWhatsNew ? [] : pendingChangelog(lastSeen, current);
		this.settings.lastSeenVersion = current;
		await this.saveSettings();
		if (entries.length > 0) new WhatsNewModal(this.app, this, entries.map((e) => e.version)).open();
	}

	/** Apre le novità con la versione installata già aperta (pulsante nelle impostazioni e comando). */
	openWhatsNew() {
		new WhatsNewModal(this.app, this, currentChangelog(this.manifest.version).map((e) => e.version)).open();
	}

	onunload() {
		// I dati sono già salvati su file ad ogni modifica; resta solo da fermare il controllo
		// degli obiettivi in attesa.
		if (this.goalFlushTimer !== null) window.clearTimeout(this.goalFlushTimer);
		this.goalFlushTimer = null;
		if (this.goalSearchTimer !== null) window.clearTimeout(this.goalSearchTimer);
		this.goalSearchTimer = null;
		if (this.goalSaveTimer !== null) window.clearTimeout(this.goalSaveTimer);
		this.goalSaveTimer = null;
		if (this.goalsDirty) this.persistGoals();
		if (this.celebrationNextTimer !== null) window.clearTimeout(this.celebrationNextTimer);
		this.celebrationNextTimer = null;
		this.hideCelebration();
	}

	async activateView() {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(VIEW_TYPE_QNB);

		if (existing.length > 0) {
			// Già aperta: il click la chiude (stesso comportamento sia dal ribbon
			// icon sia dal comando), invece di limitarsi a portarla in primo piano.
			for (const leaf of existing) leaf.detach();
			return;
		}

		const leaf = workspace.getLeaf("tab");
		await leaf.setViewState({ type: VIEW_TYPE_QNB, active: true });
		await workspace.revealLeaf(leaf);
	}

	async loadSettings() {
		const data = ((await this.loadData()) as QnbPluginDataFile | null) || {};
		this.freshInstall = !data.settings;
		const stored: Partial<QuickNotesBoardSettings> & {
			deleteSoundFileName?: string;
			minimizeSoundFileName?: string;
		} = (data.settings as typeof stored) || {};
		const rawCategories =
			stored.categories && stored.categories.length > 0
				? stored.categories
				: DEFAULT_SETTINGS.categories.map((c) => ({ ...c }));

		// Le categorie salvate da versioni precedenti del plugin possono non avere ancora
		// i campi introdotti più di recente (titleColor/icon/iconColor/groups): completarli
		// qui evita che il pannello impostazioni si blocchi a metà provando a leggerli.
		const normalizedCategories = rawCategories.map((c) => ({
			name: c.name,
			color: c.color,
			titleColor: c.titleColor ?? "",
			icon: c.icon ?? "",
			iconColor: c.iconColor ?? "",
			// Sfumatura: solo se già presente nel file, così per chi non la usa i dati
			// restano esattamente com'erano (undefined non viene scritto nel JSON).
			gradientEnabled: typeof c.gradientEnabled === "boolean" ? c.gradientEnabled : undefined,
			gradientEndColor: isHexColor(c.gradientEndColor) ? c.gradientEndColor : undefined,
			gradientDirection: c.gradientDirection ? normalizeGradientDirection(c.gradientDirection) : undefined,
			// ===== ANIMAZIONE SFUMATURA (inizio) — stesso principio: presente solo se già
			// nel file, altrimenti undefined e non scritto mai. =====
			gradientAnimated: typeof c.gradientAnimated === "boolean" ? c.gradientAnimated : undefined,
			gradientAnimationSeconds:
				typeof c.gradientAnimationSeconds === "number"
					? normalizeGradientAnimationSeconds(c.gradientAnimationSeconds)
					: undefined,
			gradientAnimateHoverOnly: typeof c.gradientAnimateHoverOnly === "boolean" ? c.gradientAnimateHoverOnly : undefined,
			// ===== ANIMAZIONE SFUMATURA (fine) =====
			groups: normalizeGroups(c.groups),
		}));

		this.settings = {
			...DEFAULT_SETTINGS,
			...stored,
			categories: normalizedCategories,
			soundFiles: { ...(stored.soundFiles || {}) },
			noteIconOrder: normalizeNoteIconOrder(stored.noteIconOrder),
			tableRecentColors: normalizeRecentColors(stored.tableRecentColors),
		};

		// Migrazione da una versione precedente del plugin, che aveva solo due suoni fissi.
		if (stored.deleteSoundFileName && !this.settings.soundFiles["note-delete"]) {
			this.settings.soundFiles["note-delete"] = stored.deleteSoundFileName;
		}
		if (stored.minimizeSoundFileName && !this.settings.soundFiles["note-minimize"]) {
			this.settings.soundFiles["note-minimize"] = stored.minimizeSoundFileName;
		}
	}

	async saveSettings() {
		const data = ((await this.loadData()) as QnbPluginDataFile | null) || {};
		data.settings = this.settings as unknown as Record<string, unknown>;
		if (this.activityLogLoaded) data.activityLog = this.activityLog;
		if (this.widgetStateLoaded) data.widgetState = this.widgets.store.toJSON();
		if (this.goalsLoaded) data.goals = this.goals;
		await this.saveData(data);
	}

	// ===== OBIETTIVI (inizio) =====

	private async loadGoals() {
		const data = ((await this.loadData()) as QnbPluginDataFile | null) || {};
		this.goals = normalizeGoalsState(data.goals);
		this.goalsLoaded = true;
	}

	private goalSources(): GoalSources {
		return { notes: this.notes, activityLog: this.activityLog };
	}

	/** Nome dell'obiettivo: quello scelto dall'utente, altrimenti "azione: N periodo". */
	goalDisplayName(goal: Goal): string {
		if (goal.name) return goal.name;
		return this.tr("goals.autoName", {
			action: this.tr(`goals.action.${goal.action}`),
			n: String(goal.target),
			per: this.tr(`goals.per.${goal.period}`),
		});
	}

	/** Categoria o etichetta a cui l'obiettivo è limitato ("" se vale per tutte). */
	goalScopeText(goal: Goal): string {
		if (goal.action === "label" && goal.label) {
			return this.settings.labels.find((l) => l.id === goal.label)?.name ?? this.tr("goals.edit.deletedLabel");
		}
		return goal.action === "create" || goal.action === "modify" ? goal.category : "";
	}

	/** Una cosa è successa: la board lo comunica qui. Se gli obiettivi sono spenti non fa nulla
	 * (nessun calcolo, nessun salvataggio). Il controllo vero e proprio avviene una volta sola,
	 * poco dopo, per tutte le azioni arrivate nel frattempo. */
	goalEvent(action: GoalAction, count = 1, labelId = "") {
		if (!this.settings.goalsEnabled || !this.goalsLoaded || count <= 0) return;
		if (COUNTER_ACTIONS.includes(action)) {
			bumpCounter(this.goals, action as CounterKind, Date.now(), count, labelId);
			this.goalsDirty = true;
		}
		this.goalActionsPending.add(action);
		if (this.goalFlushTimer === null) this.goalFlushTimer = window.setTimeout(() => this.flushGoalEvents(), 500);
	}

	/** Una ricerca (campo della board o elenco delle note) conta quando si smette di digitare per
	 * un secondo, una volta sola per testo: finché non si svuota il campo, lo stesso testo non conta
	 * di nuovo. Ogni battuta rimette a zero l'attesa e non fa altro. */
	goalSearch(query: string) {
		if (!this.settings.goalsEnabled || !this.goalsLoaded) return;
		if (this.goalSearchTimer !== null) {
			window.clearTimeout(this.goalSearchTimer);
			this.goalSearchTimer = null;
		}
		const q = query.trim().toLowerCase();
		if (!q) {
			this.goalSearchLast = "";
			return;
		}
		this.goalSearchTimer = window.setTimeout(() => {
			this.goalSearchTimer = null;
			if (q === this.goalSearchLast) return;
			this.goalSearchLast = q;
			this.goalEvent("search");
		}, 1000);
	}

	private flushGoalEvents() {
		this.goalFlushTimer = null;
		const actions = new Set(this.goalActionsPending);
		this.goalActionsPending.clear();
		const awarded: GoalAwarded[] = [];
		if (this.settings.goalsEnabled && this.goals.goals.length > 0) {
			const now = Date.now();
			awarded.push(...evaluateGoals(this.goals, this.goalSources(), now, actions));
		}
		if (awarded.length > 0) {
			this.rememberGoalNames(awarded.map((a) => a.goal));
			this.persistGoals();
		} else if (this.goalsDirty) this.persistGoalsSoon();
		if (awarded.length > 0) this.celebrateGoals(awarded);
	}

	private persistGoals() {
		if (this.goalSaveTimer !== null) window.clearTimeout(this.goalSaveTimer);
		this.goalSaveTimer = null;
		this.goalsDirty = false;
		void this.saveSettings();
	}

	/** Solo i contatori sono cambiati (nessun premio): si salvano una volta ogni qualche
	 * secondo invece che a ogni azione, per non scrivere su disco di continuo mentre si scrive. */
	private persistGoalsSoon() {
		if (this.goalSaveTimer !== null) return;
		this.goalSaveTimer = window.setTimeout(() => this.persistGoals(), 5000);
	}

	/** Controlla subito tutti gli obiettivi (apertura della finestra, obiettivo creato o cambiato). */
	checkGoalsNow() {
		if (!this.settings.goalsEnabled || !this.goalsLoaded) return;
		const awarded = evaluateGoals(this.goals, this.goalSources(), Date.now());
		if (awarded.length > 0) {
			this.persistGoals();
			this.celebrateGoals(awarded);
		}
	}

	/** Un obiettivo raggiunto va in coda: si festeggia uno alla volta, solo dentro la board. */
	private celebrateGoals(awarded: GoalAwarded[]) {
		this.refreshGoalButtons();
		for (const a of awarded) this.goals.pending.push({ name: this.goalDisplayName(a.goal), period: a.goal.period });
		if (this.goals.pending.length > MAX_PENDING_CELEBRATIONS) {
			this.goals.pending = this.goals.pending.slice(-MAX_PENDING_CELEBRATIONS);
		}
		this.goalsDirty = true;
		this.persistGoalsSoon();
		// La festa viene sempre dopo l'operazione che l'ha causata: si aspetta che i salvataggi in
		// corso delle note siano finiti e che la board sia stata ridisegnata (due fotogrammi).
		void this.saveQueue.then(() =>
			window.requestAnimationFrame(() => window.requestAnimationFrame(() => this.showNextCelebration()))
		);
	}

	/** Mostra la prima festa in coda, se la board è la scheda attiva; altrimenti resta in coda. */
	showNextCelebration() {
		if (!this.goalsLoaded) return;
		if (!this.settings.goalsEnabled) {
			this.hideCelebration();
			return;
		}
		const view = this.app.workspace.getActiveViewOfType(QuickNotesBoardView);
		if (this.goals.pending.length === 0 || !view) {
			this.hideCelebration();
			return;
		}
		if (!this.settings.goalsCelebration) {
			// Avviso spento: niente festa. Un solo suono, e solo qui dentro, poi la coda si svuota.
			this.goals.pending = [];
			this.goalsDirty = true;
			this.persistGoalsSoon();
			this.playGoalReachedSound();
			return;
		}
		if (this.celebration && this.celebration.host === view.contentEl) return; // già a schermo
		this.hideCelebration();
		const item = this.goals.pending[0];
		this.celebration = new GoalCelebration(view.contentEl, item, this.settings.language, () => this.finishCelebration(item));
		this.celebration.show();
		if (this.celebrationSoundFor !== item) {
			this.celebrationSoundFor = item;
			this.playGoalReachedSound();
		}
	}

	/** Toglie la festa dallo schermo senza darla per vista (la prossima volta che la board è
	 * davanti riparte dalla stessa). */
	hideCelebration() {
		this.celebration?.hide();
		this.celebration = null;
	}

	private finishCelebration(item: PendingCelebration) {
		this.celebration = null;
		this.celebrationSoundFor = null;
		const idx = this.goals.pending.indexOf(item);
		if (idx >= 0) this.goals.pending.splice(idx, 1);
		this.goalsDirty = true;
		this.persistGoalsSoon();
		// Una breve pausa, poi la successiva, con il suo suono.
		if (this.celebrationNextTimer !== null) window.clearTimeout(this.celebrationNextTimer);
		this.celebrationNextTimer = window.setTimeout(() => {
			this.celebrationNextTimer = null;
			this.showNextCelebration();
		}, 500);
	}

	/** Un suono scelto dall'utente ha la precedenza; altrimenti quello incluso nel plugin. */
	private playGoalReachedSound() {
		if (this.getSoundResourcePath("goal-reached")) this.playSound("goal-reached");
		else if (this.settings.goalsDefaultSound) playGoalSound();
	}

	/** Aggiorna il contatore sul pulsante Obiettivi in tutte le board aperte. */
	refreshGoalButtons() {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_QNB)) {
			(leaf.view as QuickNotesBoardView).updateGoalsButton();
		}
	}

	/** Salva il nome degli obiettivi che hanno dato una medaglia: serve a leggere lo storico
	 * anche se poi vengono eliminati. */
	private rememberGoalNames(goals: Goal[]) {
		for (const g of goals) this.goals.names[g.id] = this.goalDisplayName(g);
	}

	async saveGoalList(goals: Goal[]) {
		// Gli obiettivi che spariscono dall'elenco lasciano il loro ultimo nome (solo se hanno medaglie).
		const keep = new Set(goals.map((g) => g.id));
		const withAwards = new Set(Object.keys(this.goals.awards).map((k) => k.slice(0, k.indexOf("|"))));
		this.rememberGoalNames(this.goals.goals.filter((g) => !keep.has(g.id) && withAwards.has(g.id)));
		this.goals.goals = goals;
		await this.saveSettings();
		this.goalsDirty = false;
		this.checkGoalsNow();
		this.refreshGoalButtons();
	}

	/** Elimina gli obiettivi di un periodo (o tutti, con null). Le medaglie già ottenute restano. */
	async deleteGoals(period: GoalPeriod | null) {
		await this.saveGoalList(period ? this.goals.goals.filter((g) => g.period !== period) : []);
	}

	/** Azzera medaglie e serie; gli obiettivi restano. */
	async resetGoalMedals() {
		resetMedals(this.goals, this.goalSources(), Date.now());
		this.goals.names = {};
		this.goalsDirty = false;
		await this.saveSettings();
		this.refreshGoalButtons();
	}

	/** Elimina obiettivi, medaglie, serie e contatori. */
	async resetAllGoals() {
		this.goals.goals = [];
		this.goals.awards = {};
		this.goals.names = {};
		this.goals.counters = {};
		this.goalsDirty = false;
		await this.saveSettings();
		this.refreshGoalButtons();
	}

	async setGoalsEnabled(enabled: boolean) {
		this.settings.goalsEnabled = enabled;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setGoalsShowProgress(show: boolean) {
		this.settings.goalsShowProgress = show;
		await this.saveSettings();
		this.refreshGoalButtons();
	}

	async setAlarmListWindowSize(width: number, height: number) {
		this.settings.alarmListWindowWidth = Math.round(width);
		this.settings.alarmListWindowHeight = Math.round(height);
		await this.saveSettings();
	}

	async setGoalsWindowSize(width: number, height: number) {
		this.settings.goalsWindowWidth = Math.round(width);
		this.settings.goalsWindowHeight = Math.round(height);
		await this.saveSettings();
	}

	async setGoalsDefaultSound(enabled: boolean) {
		this.settings.goalsDefaultSound = enabled;
		await this.saveSettings();
	}

	async setGoalsCelebration(enabled: boolean) {
		this.settings.goalsCelebration = enabled;
		await this.saveSettings();
	}

	// ===== OBIETTIVI (fine) =====

	private async loadWidgetState() {
		const data = ((await this.loadData()) as QnbPluginDataFile | null) || {};
		this.widgets.store.load(data.widgetState);
		this.widgetStateLoaded = true;
	}

	/** Fine di una fase del pomodoro: avviso che resta finché non lo chiudi, più un suono
	 * (una volta sola): quello scelto per "Fine fase Pomodoro" nelle impostazioni, o, se non
	 * ne è stato scelto nessuno, quello dell'allarme. Funziona anche con la board chiusa. */
	private notifyPomodoro(info: { label: string; ended: PomodoroPhase; next: PomodoroPhase; endedAt: number; late: boolean }) {
		const key =
			info.ended === "work"
				? info.next === "longbreak" ? "widget.pomodoro.endWorkLong" : "widget.pomodoro.endWork"
				: "widget.pomodoro.endBreak";
		let message = this.tr(key);
		if (info.label) message = `${info.label} — ${message}`;
		if (info.late) message += ` ${this.tr("widget.pomodoro.lateAt", { time: formatClock(info.endedAt) })}`;
		new Notice(message, 0);
		if (info.ended === "work") this.goalEvent("pomodoro");
		this.playSound(this.settings.soundFiles["widget-pomodoro-end"] ? "widget-pomodoro-end" : "note-due-reminder");
	}

	/** Data locale (non UTC) di un timestamp, nel formato "YYYY-MM-DD". */
	private localDateKey(ts: number): string {
		const d = new Date(ts);
		const mm = String(d.getMonth() + 1).padStart(2, "0");
		const dd = String(d.getDate()).padStart(2, "0");
		return `${d.getFullYear()}-${mm}-${dd}`;
	}

	/** Legge il registro attività da data.json. Al primissimo avvio (chiave assente) lo
	 * inizializza in modo approssimato: per ogni nota già modificata dopo la creazione, la
	 * sua ultima modifica nota — lo storico precedente non è ricostruibile. */
	private async loadActivityLog() {
		const data = ((await this.loadData()) as QnbPluginDataFile | null) || {};
		const stored = data.activityLog;
		if (stored && typeof stored === "object") {
			const log: Record<string, string[]> = {};
			for (const [day, ids] of Object.entries(stored as Record<string, unknown>)) {
				if (Array.isArray(ids)) log[day] = ids.filter((id): id is string => typeof id === "string");
			}
			this.activityLog = log;
			this.activityLogLoaded = true;
			return;
		}

		const seeded: Record<string, string[]> = {};
		for (const note of this.notes) {
			if (note.deleted || !note.modifiedAt) continue;
			if (note.modifiedAt - note.createdAt < 1000) continue; // mai modificata dopo la creazione
			const key = this.localDateKey(note.modifiedAt);
			if (!seeded[key]) seeded[key] = [];
			seeded[key].push(note.id);
		}
		this.activityLog = seeded;
		this.activityLogLoaded = true;
		await this.saveActivityLog();
	}

	private async saveActivityLog() {
		if (!this.activityLogLoaded) return;
		const data = ((await this.loadData()) as QnbPluginDataFile | null) || {};
		// Scrive sempre insieme impostazioni e registro dalla memoria: due salvataggi
		// ravvicinati non possono così farsi perdere a vicenda nulla.
		data.settings = this.settings as unknown as Record<string, unknown>;
		data.activityLog = this.activityLog;
		if (this.goalsLoaded) data.goals = this.goals;
		await this.saveData(data);
	}

	/** Registra che oggi il testo di questa nota è stato modificato (una sola volta per
	 * nota e per giorno, qualunque sia il numero di salvataggi). */
	recordNoteModified(noteId: string) {
		const key = this.localDateKey(Date.now());
		const ids = this.activityLog[key] ?? (this.activityLog[key] = []);
		if (ids.includes(noteId)) return;
		ids.push(noteId);
		void this.saveActivityLog();
		this.goalEvent("modify");
	}

	/** Un widget Workflow è cambiato: riscrive il suo blocco nel testo della nota che lo contiene. */
	private widgetSourceChanged(root: HTMLElement, oldSource: string, newSource: string): boolean {
		const noteId = root.closest<HTMLElement>("[data-qnb-note-id]")?.dataset.qnbNoteId;
		const note = noteId ? this.notes.find((n) => n.id === noteId) : undefined;
		if (!note || note.encrypted) return false;
		const updated = replaceWidgetBlock(note.content, oldSource, newSource);
		if (updated === null || updated === note.content) return false;
		note.content = updated;
		note.modifiedAt = Date.now();
		this.recordNoteModified(note.id);
		void this.saveNotes();
		return true;
	}

	refreshOpenViews() {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_QNB)) {
			const view = leaf.view as QuickNotesBoardView;
			view.refresh();
		}
	}

	/** Ritorna l'URL utilizzabile in CSS per l'immagine di sfondo corrente, o null se non impostata. */
	getBackgroundResourcePath(): string | null {
		if (!this.settings.backgroundFileName) return null;
		const path = normalizePath(`${this.manifest.dir}/${this.settings.backgroundFileName}`);
		return this.app.vault.adapter.getResourcePath(path);
	}

	async setBackgroundImage(buffer: ArrayBuffer, extension: string) {
		await this.removeBackgroundFiles();
		const fileName = `${BACKGROUND_BASENAME}.${extension}`;
		const path = normalizePath(`${this.manifest.dir}/${fileName}`);
		await this.app.vault.adapter.writeBinary(path, buffer);
		this.settings.backgroundFileName = fileName;
		this.settings.backgroundMode = "image";
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async clearBackgroundImage() {
		await this.removeBackgroundFiles();
		this.settings.backgroundFileName = "";
		if (this.settings.backgroundMode === "image") {
			this.settings.backgroundMode = "none";
		}
		await this.saveSettings();
		this.refreshOpenViews();
	}

	/** Ritorna l'URL utilizzabile per riprodurre il suono impostato per l'evento dato, o null se non impostato. */
	getSoundResourcePath(eventId: QnbSoundEventId): string | null {
		const fileName = this.settings.soundFiles[eventId];
		if (!fileName) return null;
		const path = normalizePath(`${this.manifest.dir}/${fileName}`);
		return this.app.vault.adapter.getResourcePath(path);
	}

	/** Imposta (o rimuove, con stringa vuota) il file audio da usare per l'evento dato.
	 * Il file DEVE già esistere nella cartella del plugin: non viene copiato né gestito
	 * qui, così più eventi possono condividere lo stesso file senza duplicati. */
	async setEventSoundFile(eventId: QnbSoundEventId, fileName: string) {
		if (fileName) {
			this.settings.soundFiles[eventId] = fileName;
		} else {
			delete this.settings.soundFiles[eventId];
		}
		await this.saveSettings();
	}

	/** Riproduce il suono impostato per l'evento dato (silenzioso se non impostato). */
	playSound(eventId: QnbSoundEventId) {
		const resourcePath = this.getSoundResourcePath(eventId);
		if (!resourcePath) return;
		try {
			const audio = new Audio(resourcePath);
			audio.volume = 0.6;
			// Alcuni ambienti bloccano la riproduzione automatica: ignora l'errore, non è critico.
			audio.play().catch(() => {});
		} catch (e) {
			console.error("Quick Notes Board: errore nella riproduzione del suono", e);
		}
	}

	async setBackgroundColor(hex: string) {
		this.settings.backgroundColor = hex;
		this.settings.backgroundMode = "color";
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setBackgroundMode(mode: "none" | "image" | "color") {
		this.settings.backgroundMode = mode;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setLanguage(lang: QnbLang) {
		this.settings.language = lang;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setFullscreenMode(enabled: boolean) {
		this.settings.fullscreenMode = enabled;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setCollapseNoteIcons(enabled: boolean) {
		this.settings.collapseNoteIcons = enabled;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setWidgetAccentLines(enabled: boolean) {
		this.settings.widgetAccentLines = enabled;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setWidgetAccentLineColor(color: string) {
		this.settings.widgetAccentLineColor = color;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setWidgetAccentLineWidth(width: number) {
		this.settings.widgetAccentLineWidth = width;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setRequireDoubleClickToEdit(enabled: boolean) {
		this.settings.requireDoubleClickToEdit = enabled;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setDueDateBorderColor(color: string) {
		this.settings.dueDateBorderColor = color;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setNoteIconOrder(order: QnbNoteIconConfig[]) {
		this.settings.noteIconOrder = order;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setLabels(labels: QnbLabel[]) {
		// Gli obiettivi contano solo ciò che cambia davvero: etichette nuove, tolte, o stesso
		// insieme in un ordine diverso (rinominare o cambiare colore non conta).
		const before = this.settings.labels.map((l) => l.id);
		const after = labels.map((l) => l.id);
		const beforeSet = new Set(before);
		const afterSet = new Set(after);
		const added = after.filter((id) => !beforeSet.has(id)).length;
		const removed = before.filter((id) => !afterSet.has(id)).length;
		if (added > 0) this.goalEvent("labelAdd", added);
		if (removed > 0) this.goalEvent("labelRemove", removed);
		if (added === 0 && removed === 0 && before.some((id, i) => id !== after[i])) this.goalEvent("labelOrganize");
		this.settings.labels = labels;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setDragSettleAnimation(enabled: boolean) {
		this.settings.dragSettleAnimation = enabled;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setHoverLiftEffect(enabled: boolean) {
		this.settings.hoverLiftEffect = enabled;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setHoverLiftDurationSeconds(seconds: number) {
		this.settings.hoverLiftDurationSeconds = seconds;
		await this.saveSettings();
	}

	async setChecklistProgressBar(enabled: boolean) {
		this.settings.checklistProgressBar = enabled;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setChecklistProgressBarColorStart(color: string) {
		this.settings.checklistProgressBarColorStart = color;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setChecklistProgressBarColorEnd(color: string) {
		this.settings.checklistProgressBarColorEnd = color;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setChecklistProgressBarHeight(height: number) {
		this.settings.checklistProgressBarHeight = height;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setChecklistProgressBarCompleteColor(color: string) {
		this.settings.checklistProgressBarCompleteColor = color;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setChecklistProgressBarCompleteText(text: string) {
		this.settings.checklistProgressBarCompleteText = text;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setChecklistProgressCompleteDelaySeconds(seconds: number) {
		this.settings.checklistProgressCompleteDelaySeconds = seconds;
		await this.saveSettings();
	}

	async setAlwaysOnNoteShadow(enabled: boolean) {
		this.settings.alwaysOnNoteShadow = enabled;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setNoteShadowIntensity(value: number) {
		this.settings.noteShadowIntensity = value;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setActivityChartNotesColor(color: string) {
		this.settings.activityChartNotesColor = color;
		await this.saveSettings();
	}

	async setActivityChartCharsColor(color: string) {
		this.settings.activityChartCharsColor = color;
		await this.saveSettings();
	}

	/** Ricorda la dimensione scelta dall'utente ridimensionando manualmente la finestra
	 * "Andamento della board", entro limiti minimi/massimi di sicurezza. */
	async setActivityChartWindowSize(width: number, height: number) {
		this.settings.activityChartWindowWidth = Math.min(3000, Math.max(480, Math.round(width)));
		this.settings.activityChartWindowHeight = Math.min(2000, Math.max(400, Math.round(height)));
		await this.saveSettings();
	}

	/** Ricorda un colore scelto per righe e colonne di una tabella: la volta dopo è il primo proposto. */
	async rememberTableColor(hex: string) {
		this.settings.tableRecentColors = rememberColor(this.settings.tableRecentColors, hex);
		await this.saveSettings();
	}

	/** Ricorda se i grafici "Andamento della board" nascondono i giorni senza attività. */
	async setActivityChartHideEmptyDays(hide: boolean) {
		this.settings.activityChartHideEmptyDays = hide;
		await this.saveSettings();
	}

	/** Ricorda se i grafici "Andamento della board" mostrano le note modificate invece di
	 * quelle create. */
	async setActivityChartShowModified(show: boolean) {
		this.settings.activityChartShowModified = show;
		await this.saveSettings();
	}

	async setBoardStructureWindowSize(width: number, height: number) {
		this.settings.boardStructureWindowWidth = Math.min(3000, Math.max(480, Math.round(width)));
		this.settings.boardStructureWindowHeight = Math.min(2000, Math.max(400, Math.round(height)));
		await this.saveSettings();
	}

	async setConvertedNotesFolder(folder: string) {
		this.settings.convertedNotesFolder = folder;
		await this.saveSettings();
	}

	async setDefaultNoteSize(width: number, height: number) {
		this.settings.defaultNoteWidth = width;
		this.settings.defaultNoteHeight = height;
		await this.saveSettings();
	}

	async setLockedNotePlaceholder(message: string) {
		this.settings.lockedNotePlaceholder = message;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setUseFavorites(enabled: boolean) {
		this.settings.useFavorites = enabled;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async setFavoriteChipFullTitle(enabled: boolean) {
		this.settings.favoriteChipFullTitle = enabled;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	getCategoryColor(name: string): string | undefined {
		return this.settings.categories.find((c) => c.name === name)?.color;
	}

	/** Come colorare lo sfondo della barra del titolo delle note di una categoria: colore
	 * singolo (come sempre) oppure, se la sfumatura è accesa e valida, anche l'immagine. */
	getCategoryBackground(name: string): ResolvedCategoryBackground | undefined {
		const cat = this.settings.categories.find((c) => c.name === name);
		return cat ? resolveCategoryBackground(cat) : undefined;
	}

	getCategoryTitleColor(name: string): string | undefined {
		return this.settings.categories.find((c) => c.name === name)?.titleColor || undefined;
	}

	getCategoryIcon(name: string): string | undefined {
		return this.settings.categories.find((c) => c.name === name)?.icon || undefined;
	}

	getCategoryIconColor(name: string): string | undefined {
		return this.settings.categories.find((c) => c.name === name)?.iconColor || undefined;
	}

	async addCategory(name: string, color: string) {
		const trimmed = name.trim();
		if (!trimmed) return;
		if (this.settings.categories.some((c) => c.name.toLowerCase() === trimmed.toLowerCase())) return;
		this.settings.categories.push({ name: trimmed, color, titleColor: "", icon: "", iconColor: "", groups: [] });
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async updateCategoryColor(name: string, color: string) {
		const cat = this.settings.categories.find((c) => c.name === name);
		if (!cat) return;
		cat.color = color;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	/** Aggiorna la sfumatura di sfondo di una categoria. Aggiornare solo alcuni dei campi
	 * lascia gli altri come sono: spegnere il toggle non cancella colore finale e orientamento,
	 * così riaccendendolo si ritrova la sfumatura di prima. */
	async updateCategoryGradient(
		name: string,
		patch: {
			enabled?: boolean;
			endColor?: string;
			direction?: QnbGradientDirection;
			// ===== ANIMAZIONE SFUMATURA (inizio) =====
			animated?: boolean;
			animationSeconds?: number;
			hoverOnly?: boolean;
			// ===== ANIMAZIONE SFUMATURA (fine) =====
		}
	) {
		const cat = this.settings.categories.find((c) => c.name === name);
		if (!cat) return;
		if (patch.enabled !== undefined) cat.gradientEnabled = patch.enabled;
		if (patch.endColor !== undefined && isHexColor(patch.endColor)) cat.gradientEndColor = patch.endColor;
		if (patch.direction !== undefined) cat.gradientDirection = normalizeGradientDirection(patch.direction);
		// ===== ANIMAZIONE SFUMATURA (inizio) =====
		if (patch.animated !== undefined) cat.gradientAnimated = patch.animated;
		if (patch.animationSeconds !== undefined) {
			cat.gradientAnimationSeconds = normalizeGradientAnimationSeconds(patch.animationSeconds);
		}
		if (patch.hoverOnly !== undefined) cat.gradientAnimateHoverOnly = patch.hoverOnly;
		// ===== ANIMAZIONE SFUMATURA (fine) =====
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async updateCategoryTitleColor(name: string, titleColor: string) {
		const cat = this.settings.categories.find((c) => c.name === name);
		if (!cat) return;
		cat.titleColor = titleColor;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async updateCategoryIcon(name: string, icon: string) {
		const cat = this.settings.categories.find((c) => c.name === name);
		if (!cat) return;
		cat.icon = icon;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async updateCategoryIconColor(name: string, iconColor: string) {
		const cat = this.settings.categories.find((c) => c.name === name);
		if (!cat) return;
		cat.iconColor = iconColor;
		await this.saveSettings();
		this.refreshOpenViews();
	}

	/** Rinomina una categoria e il campo categoria di tutte le sue note. Torna true se la
	 * rinomina è avvenuta, false se non c'era nulla da fare (nome vuoto o invariato,
	 * categoria inesistente) o se il nome è già di un'altra categoria. */
	async renameCategory(oldName: string, newName: string): Promise<boolean> {
		const trimmed = newName.trim();
		if (!trimmed || trimmed === oldName) return false;
		const cat = this.settings.categories.find((c) => c.name === oldName);
		if (!cat) return false;
		if (this.settings.categories.some((c) => c.name.toLowerCase() === trimmed.toLowerCase() && c !== cat)) return false;

		cat.name = trimmed;

		let notesChanged = false;
		for (const note of this.notes) {
			if (note.category === oldName) {
				note.category = trimmed;
				notesChanged = true;
			}
		}

		await this.saveSettings();
		if (notesChanged) await this.saveNotes();
		this.refreshOpenViews();
		return true;
	}

	async removeCategory(name: string) {
		this.settings.categories = this.settings.categories.filter((c) => c.name !== name);
		await this.saveSettings();
		this.refreshOpenViews();
	}

	getCategoryGroups(categoryName: string): QnbGroup[] {
		return this.settings.categories.find((c) => c.name === categoryName)?.groups || [];
	}

	/** Trova un gruppo (a qualunque livello) dentro l'albero di una categoria, insieme
	 * all'array di "fratelli" in cui vive (per poterlo rinominare/rimuovere) e alla sua
	 * profondità (1 = gruppo di primo livello, sotto la categoria direttamente). */
	private locateGroup(
		groups: QnbGroup[],
		groupId: string,
		depth = 1
	): { group: QnbGroup; siblings: QnbGroup[]; depth: number } | undefined {
		for (const g of groups) {
			if (g.id === groupId) return { group: g, siblings: groups, depth };
			const found = this.locateGroup(g.groups, groupId, depth + 1);
			if (found) return found;
		}
		return undefined;
	}

	private collectGroupAndDescendantIds(group: QnbGroup): Set<string> {
		const ids = new Set<string>();
		const walk = (g: QnbGroup) => {
			ids.add(g.id);
			for (const child of g.groups) walk(child);
		};
		walk(group);
		return ids;
	}

	/** Id del gruppo dato più tutti i suoi sottogruppi a qualunque profondità: usato per
	 * il comportamento "a cascata" (nascondere un gruppo nasconde anche i suoi sotto-livelli). */
	getGroupAndDescendantIds(categoryName: string, groupId: string): Set<string> {
		const cat = this.settings.categories.find((c) => c.name === categoryName);
		if (!cat) return new Set([groupId]);
		const loc = this.locateGroup(cat.groups, groupId);
		if (!loc) return new Set([groupId]);
		return this.collectGroupAndDescendantIds(loc.group);
	}

	private findGroupPath(groups: QnbGroup[], groupId: string, path: string[] = []): string[] | undefined {
		for (const g of groups) {
			const newPath = [...path, g.name];
			if (g.id === groupId) return newPath;
			const found = this.findGroupPath(g.groups, groupId, newPath);
			if (found) return found;
		}
		return undefined;
	}

	/** Percorso leggibile del gruppo/sottogruppo di una nota, es. "Progetto A > Urgente".
	 * Stringa vuota se la nota non appartiene a nessun gruppo (o il gruppo non esiste più). */
	getGroupPath(categoryName: string, groupId: string): string {
		if (!groupId) return "";
		const cat = this.settings.categories.find((c) => c.name === categoryName);
		if (!cat) return "";
		const path = this.findGroupPath(cat.groups, groupId);
		return path ? path.join(" > ") : "";
	}

	/** Istante da cui parte l'avviso: data/ora di inizio se specificate, altrimenti
	 * mezzanotte del giorno di scadenza (avviso attivo fin da subito). */
	private getReminderStart(note: QuickNote): Date {
		const date = note.reminderStartDate || note.dueDate || "";
		const time = note.reminderStartTime || "00:00";
		return new Date(`${date}T${time}:00`);
	}

	/** Vero se la nota ha una scadenza impostata e siamo dentro la sua finestra di
	 * avviso. Con un solo orario: da inizio avviso a fine del giorno di scadenza, come
	 * sempre. Con "più orari nello stesso giorno": vero se almeno uno degli orari di
	 * oggi è già passato e non ancora risolto (fermato) oggi — condivisa tra il
	 * controllo periodico che invia gli avvisi e il bordo visivo sulla board. */
	isNoteDueActive(note: QuickNote): boolean {
		if (!note.dueDate || note.deleted || note.archived) return false;
		// Disattivato a mano: né suono, né bordo, né notifica.
		if (note.reminderDisabled) return false;
		// Posticipo rapido in corso: allarme in pausa. Essendo qui, e non nel solo invio
		// dell'avviso, bordo lampeggiante, suono e notifica si spengono tutti insieme.
		if (note.reminderSnoozeUntil && Date.now() < note.reminderSnoozeUntil) return false;
		const now = new Date();
		if (note.skipWeekends) {
			const dayOfWeek = now.getDay(); // 0 = domenica, 6 = sabato
			if (dayOfWeek === 0 || dayOfWeek === 6) return false;
		}

		if (note.reminderStartTimes && note.reminderStartTimes.length > 0) {
			const startDate = note.reminderStartDate || note.dueDate;
			const todayStr = this.getTodayDateStr();
			// Confronto testuale su date in formato YYYY-MM-DD: funziona correttamente
			// come confronto cronologico, senza bisogno di crearne oggetti Date.
			// Solo il limite inferiore blocca (la nota non è ancora iniziata): il limite
			// superiore non c'è più, perché una nota il cui giorno programmato è nel
			// passato non deve "spegnersi" per sempre — getResolvedSlotsForToday la fa
			// avanzare da sola al prossimo giorno utile (vedi lì per i dettagli).
			if (todayStr < startDate) return false;

			const resolved = this.getResolvedSlotsForToday(note);
			const nowHHMM = this.getCurrentHHMM();
			return note.reminderStartTimes.some((t) => t <= nowHHMM && !resolved.has(t));
		}

		const start = this.getReminderStart(note);
		const end = new Date(`${note.dueDate}T23:59:59`);
		return now.getTime() >= start.getTime() && now.getTime() <= end.getTime();
	}

	private getTodayDateStr(): string {
		const now = new Date();
		const y = now.getFullYear();
		const m = String(now.getMonth() + 1).padStart(2, "0");
		const d = String(now.getDate()).padStart(2, "0");
		return `${y}-${m}-${d}`;
	}

	private getCurrentHHMM(): string {
		const now = new Date();
		return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
	}

	/** Gli orari (HH:MM) già risolti oggi per questa nota, per il sistema "più orari nello
	 * stesso giorno" — si azzera da solo (nuovo Set vuoto) quando cambia il giorno
	 * rispetto all'ultima volta registrata.
	 *
	 * Le mappe di stato sono solo in memoria e non sopravvivono alla chiusura di Obsidian
	 * (o al ricaricamento del plugin): quando si crea un ingresso "fresco" per oggi — sia
	 * per cambio giorno sia perché è il primo controllo dopo un riavvio — qualunque orario
	 * già strettamente passato in quel momento viene marcato subito come risolto, SENZA
	 * far suonare nulla (altrimenti un riavvio a metà giornata farebbe squillare con ore
	 * di ritardo una sveglia il cui orario previsto è già passato da tempo). Questi orari
	 * "persi", se non risultano già scattati (reminderLastFired) e il plugin è appena
	 * partito, vengono messi in coda per la finestra dei promemoria mancati (vedi
	 * queueSkippedTodayNotice), così non spariscono senza lasciare traccia.
	 * Gli orari ancora futuri al momento del riavvio restano regolarmente in attesa e
	 * scattano puntuali quando arrivano (compreso il caso limite di un riavvio nello
	 * stesso identico minuto dell'orario previsto: `<`, non `<=`, per non "mangiarselo").
	 *
	 * Oltre agli orari di oggi, recupera anche giorni INTERI persi (nota rimasta
	 * indietro di uno o più giorni perché Obsidian non è stato aperto): avanza da sola,
	 * un giorno alla volta, finché non trova un giorno con almeno un orario ancora
	 * futuro (o oggi stesso, se non tutti gli orari di oggi sono già passati) — così una
	 * sveglia multi-orario resta "viva" indefinitamente invece di spegnersi per sempre
	 * dopo il primo giorno saltato. Ogni giorno recuperato viene messo in coda per la
	 * finestra dei promemoria mancati (vedi queueMissedAlarmNotice).
	 *
	 * Il controllo "giornata esaurita" qui avviene solo alla primissima occasione del
	 * giorno per questa nota (poi la cache resta valida fino a domani): se quella prima
	 * occasione capita quando la giornata NON è ancora esaurita (es. apri la board alle
	 * 9:20 con un orario delle 10:00 ancora da venire), l'avanzamento non scatta più da
	 * solo per il resto della giornata. Per questo checkStaleRemindersNow (richiamata ad
	 * ogni apertura della board, non solo alla prima del giorno) rifà lo stesso controllo
	 * indipendentemente da questa cache. */
	private getResolvedSlotsForToday(note: QuickNote): Set<string> {
		const { id: noteId, reminderStartTimes } = note;
		const todayStr = this.getTodayDateStr();
		const entry = this.resolvedAlarmSlots.get(noteId);
		if (entry && entry.date === todayStr) return entry.times;

		this.catchUpNoteIfExhausted(note); // può avanzare note.dueDate se già tutta scaduta

		const fresh = { date: todayStr, times: new Set<string>() };
		if (reminderStartTimes && reminderStartTimes.length > 0 && note.dueDate === todayStr) {
			const nowHHMM = this.getCurrentHHMM();
			const skipped: string[] = [];
			for (const t of reminderStartTimes) {
				if (t >= nowHHMM) continue;
				fresh.times.add(t);
				if (!this.slotRangToday(note, todayStr, t)) skipped.push(t);
			}
			// Solo se il plugin è appena partito: un allarme impostato adesso per un orario
			// già passato non è un orario "saltato perché Obsidian era chiuso".
			const justStarted = Date.now() - this.loadedAtMs < 120000;
			const weekendOff = !!note.skipWeekends && isWeekendDate(todayStr);
			if (skipped.length > 0 && justStarted && !weekendOff) {
				this.queueSkippedTodayNotice(note.title, todayStr, skipped);
			}
		}
		this.resolvedAlarmSlots.set(noteId, fresh);
		return fresh.times;
	}

	/** Vero se l'orario di oggi risulta già scattato: l'ultimo allarme registrato è dello
	 * stesso orario o successivo. Evita di segnalare come saltato un orario che ha suonato
	 * prima di un riavvio di Obsidian. */
	private slotRangToday(note: QuickNote, todayStr: string, time: string): boolean {
		const last = note.reminderLastFired;
		if (!last) return false;
		return last >= new Date(`${todayStr}T${time}:00`).getTime();
	}

	/** Mette in coda gli orari di OGGI saltati perché Obsidian non era in esecuzione. Se la
	 * nota è già in coda per giorni interi recuperati e avanzati a oggi, si aggiunge a quella
	 * voce. Non c'è nessuna nuova data: l'allarme resta programmato su oggi. */
	private queueSkippedTodayNotice(title: string, date: string, times: string[]) {
		const existing = this.pendingMissedAlarms.find((p) => p.title === title && p.newDate === date);
		if (existing) {
			existing.missedDays.push({ date, times });
			return;
		}
		this.pendingMissedAlarms.push({ title, missedDays: [{ date, times }], newDate: "" });
	}

	/** Verifica una singola nota multi-orario per giorni/orari interi ormai scaduti (a
	 * partire dal suo dueDate attuale) e, se ne trova, la avanza al prossimo giorno
	 * ancora utile e mette in coda l'avviso — indipendentemente da eventuali controlli
	 * già fatti oggi. Ritorna true se ha trovato ed elaborato qualcosa da recuperare. */
	private catchUpNoteIfExhausted(note: QuickNote): boolean {
		const { reminderStartTimes } = note;
		if (!reminderStartTimes || reminderStartTimes.length === 0) return false;
		// Con un posticipo rapido pendente gli orari di oggi risultano "passati" ma non
		// sono affatto persi: l'allarme deve ancora suonare. Non avanzare finché il
		// posticipo non è scaduto e ripreso (il campo si azzera nel controllo periodico).
		if (note.reminderSnoozeUntil) return false;
		// Un allarme disattivato non avanza da solo: alla riattivazione si decide cosa fare.
		if (note.reminderDisabled) return false;

		const todayStr = this.getTodayDateStr();
		const nowHHMM = this.getCurrentHHMM();
		const missedDays: { date: string; times: string[] }[] = [];
		const originalDate = note.dueDate || todayStr;
		let cursor = originalDate;
		let guard = 0; // paracadute anti-loop-infinito: non dovrebbe mai servire
		while (guard++ < 3650 && cursor <= todayStr) {
			const isToday = cursor === todayStr;
			const allPassedThatDay = isToday ? reminderStartTimes.every((t) => t < nowHHMM) : true;
			if (!allPassedThatDay) break; // oggi, con almeno un orario ancora futuro: fermati qui
			// Con "salta sabato e domenica" il fine settimana non è un giorno perso: in quei
			// giorni l'allarme non doveva suonare.
			if (!(note.skipWeekends && isWeekendDate(cursor))) {
				missedDays.push({ date: cursor, times: [...reminderStartTimes] });
			}
			cursor = addRepeatInterval(cursor, cursor, "daily", 1).dueDate;
		}
		// Il nuovo giorno programmato non cade mai nel fine settimana se il toggle è attivo.
		// Solo se la data va comunque ricalcolata (è avanzata, o è oggi): una data futura
		// scelta dall'utente non si tocca.
		if (note.skipWeekends && (cursor !== originalDate || cursor === todayStr)) {
			let wg = 0;
			while (wg++ < 2 && isWeekendDate(cursor)) {
				cursor = addRepeatInterval(cursor, cursor, "daily", 1).dueDate;
			}
		}
		if (cursor === originalDate) return false;

		note.dueDate = cursor;
		if (note.reminderStartDate) note.reminderStartDate = cursor;
		void this.saveNotes();
		if (missedDays.length > 0) this.queueMissedAlarmNotice(note.title, missedDays, cursor);
		// La nota ora è programmata su un altro giorno: l'eventuale cache di oggi non è
		// più valida (verrà ricreata da zero alla prossima chiamata di
		// getResolvedSlotsForToday, quando servirà davvero).
		this.resolvedAlarmSlots.delete(note.id);
		return true;
	}

	/** Ricontrolla TUTTE le note multi-orario per giorni/orari ormai scaduti, anche se
	 * erano già state controllate in precedenza oggi — a differenza del normale
	 * controllo periodico (checkDueReminders), che lo fa solo alla primissima occasione
	 * del giorno per ciascuna nota. Va richiamata quando l'utente apre effettivamente la
	 * board (vedi QuickNotesBoardView.onOpen), per recuperare anche una giornata che si
	 * esaurisce DOPO la prima apertura mattutina. */
	checkStaleRemindersNow() {
		for (const note of this.notes) {
			if (note.deleted || note.archived || !note.dueDate) continue;
			this.catchUpNoteIfExhausted(note);
		}
	}

	/** Mette in coda i giorni persi di una nota (con l'elenco orari di ciascuno) e la
	 * nuova data a cui è stata avanzata automaticamente. A differenza dell'allarme vero e
	 * proprio (che deve scattare comunque, anche a board chiusa), l'avviso di quanto
	 * perso viene mostrato SOLO quando l'utente apre effettivamente la board — vedi
	 * flushMissedAlarmNotice, richiamata da QuickNotesBoardView.onOpen. */
	private queueMissedAlarmNotice(
		title: string,
		missedDays: { date: string; times: string[] }[],
		newDate: string
	) {
		this.pendingMissedAlarms.push({ title, missedDays, newDate });
	}

	/** Se ci sono orari persi accumulati (da un'apertura precedente all'apertura della
	 * board), mostra la finestra col relativo elenco e la svuota. Richiamata
	 * dall'apertura della board, non da un timer: non deve mai comparire mentre l'utente
	 * sta semplicemente usando Obsidian per altro. */
	flushMissedAlarmNotice() {
		if (this.pendingMissedAlarms.length === 0) return;
		const items = this.pendingMissedAlarms;
		this.pendingMissedAlarms = [];
		new MissedRemindersModal(this.app, this, items).open();
	}

	/** Gira a intervalli regolari finché il plugin è attivo (non la sola vista board):
	 * per ogni nota in finestra di avviso, invia notifica + suono. Con un solo orario,
	 * ripete ogni "tot minuti" impostato finché non fermata (comportamento di sempre).
	 * Con più orari, nessuna attesa: se isNoteDueActive è vero c'è uno slot non ancora
	 * risolto oggi, quindi suona subito — il "non suonare finché non arriva il prossimo
	 * orario" lo garantisce già isNoteDueActive/i risolti di oggi. */
	private checkDueReminders() {
		// Aggiorna il bordo lampeggiante su ogni vista aperta ad OGNI controllo, non solo
		// quando scatta un nuovo avviso: così bordo e allarme sonoro sono sempre valutati
		// sulla stessa identica cadenza, invece che su due "orologi" diversi.
		this.refreshDueBordersInOpenViews();

		for (const note of this.notes) {
			// Posticipo scaduto: l'allarme torna normale e, se ancora dovuto, suona subito
			// (nell'iterazione stessa, valutando isNoteDueActive subito dopo).
			if (note.reminderSnoozeUntil && Date.now() >= note.reminderSnoozeUntil) {
				note.reminderSnoozeUntil = undefined;
				void this.saveNotes();
			}
			if (!this.isNoteDueActive(note)) continue;
			// Già in corso (suono o finestra ancora aperta): non sovrapporre. Contare anche la
			// finestra evita che, senza un suono configurato, se ne riapra una ogni controllo.
			if (this.activeDueAlarms.has(note.id) || this.activeDueDialogs.has(note.id)) continue;

			const isMultiTime = !!(note.reminderStartTimes && note.reminderStartTimes.length > 0);
			if (!isMultiTime) {
				const last = this.dueReminderLastFired.get(note.id) ?? 0;
				const intervalMs = (note.reminderIntervalMinutes || 30) * 60000;
				if (Date.now() - last < intervalMs) continue;
				this.dueReminderLastFired.set(note.id, Date.now());
			}

			// Resta visibile anche se la sua categoria è nascosta, così non finisce
			// "invisibile" nemmeno se in questo momento nessuna vista è aperta.
			if (note.hidden) {
				note.hidden = false;
				void this.saveNotes();
			}

			// Finestra di dialogo (non si chiude da sola) + suono in loop: entrambi si
			// fermano solo con "Ferma"/"Posticipa" nella finestra o dall'icona allarme della nota.
			// Conta l'esecuzione: l'allarme sta effettivamente scattando ora.
			this.goalEvent("alarmRing");
			note.reminderFireCount = (note.reminderFireCount || 0) + 1;
			note.reminderLastFired = Date.now();
			void this.saveNotes();

			this.dismissDueDialog(note.id); // mai due finestre aperte per la stessa nota
			this.showDueReminderDialog(note);
			this.playDueAlarmLoop(note.id);
			this.focusDueNoteInOpenViews(note.id);
		}
	}

	/** Aggiorna solo la classe del bordo lampeggiante sulle note già a schermo, su ogni
	 * vista aperta — leggero, non ricostruisce nulla, non interrompe eventuali modifiche
	 * in corso. */
	private refreshDueBordersInOpenViews() {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_QNB)) {
			(leaf.view as QuickNotesBoardView).refreshDueBorders();
		}
	}

	/** Avvia il suono di allarme in loop per una nota, tracciandolo per poterlo fermare
	 * più avanti (click sulla notifica o sull'icona allarme della nota). */
	private playDueAlarmLoop(noteId: string) {
		this.silenceDueSound(noteId);
		const resourcePath = this.getSoundResourcePath("note-due-reminder");
		if (!resourcePath) return;
		try {
			const audio = new Audio(resourcePath);
			audio.volume = 0.6;
			audio.loop = true;
			audio.play().catch(() => {});
			this.activeDueAlarms.set(noteId, audio);
		} catch (e) {
			console.error("Quick Notes Board: errore nella riproduzione del suono", e);
		}
	}

	/** Ferma il suono di allarme in loop di una nota, se in corso. Per le note con "più
	 * orari nello stesso giorno", segna anche come risolti tutti gli orari di oggi già
	 * passati fino ad ora: così non risuona subito per lo stesso slot, solo al prossimo
	 * orario della lista (anche se più di uno era rimasto in sospeso insieme). */
	stopDueAlarm(noteId: string) {
		// La finestra si chiude comunque, anche se il suono non era in corso: fermare
		// l'allarme dall'icona della nota non deve lasciarla aperta.
		this.dismissDueDialog(noteId);
		if (!this.silenceDueSound(noteId)) return;
		this.resolvePassedSlotsToday(noteId);
	}

	/** Ferma solo il suono in loop. Ritorna true se era effettivamente in corso. */
	private silenceDueSound(noteId: string): boolean {
		const audio = this.activeDueAlarms.get(noteId);
		if (!audio) return false;
		audio.pause();
		audio.currentTime = 0;
		this.activeDueAlarms.delete(noteId);
		return true;
	}

	/** Chiude la finestra dell'allarme di una nota, se aperta, senza che valga come "Ferma". */
	private dismissDueDialog(noteId: string) {
		const dialog = this.activeDueDialogs.get(noteId);
		if (!dialog) return;
		this.activeDueDialogs.delete(noteId);
		dialog.closeQuietly();
	}

	/** Per le note con più orari nello stesso giorno: segna come risolti gli orari di oggi
	 * già passati, così non risuonano subito per lo stesso slot. */
	private resolvePassedSlotsToday(noteId: string) {
		const note = this.notes.find((n) => n.id === noteId);
		if (note?.reminderStartTimes && note.reminderStartTimes.length > 0) {
			const resolved = this.getResolvedSlotsForToday(note);
			const nowHHMM = this.getCurrentHHMM();
			for (const t of note.reminderStartTimes) {
				if (t <= nowHHMM) resolved.add(t);
			}
		}
	}

	/** Apre la finestra di dialogo dell'allarme in corso: nome della nota, scelta della
	 * durata, "Posticipa" e "Ferma" — più "Posticipa alla prossima programmazione" se
	 * l'allarme si ripete. Chiuderla in altro modo (X, Esc) equivale a "Ferma". */
	private showDueReminderDialog(note: QuickNote) {
		const dialog = new AlarmRingModal(this.app, this, note, {
			onSnooze: (minutes) => void this.snoozeAlarm(note.id, minutes),
			onStop: () => this.stopDueAlarm(note.id),
			onPostponeToNext: () => void this.postponeAlarmToNextSchedule(note.id),
		});
		this.activeDueDialogs.set(note.id, dialog);
		dialog.open();
	}

	/** "Posticipa alla prossima programmazione": stessa azione del pulsante omonimo nel
	 * pannello principale della nota (Salva/Rimuovi), richiamabile anche dalla finestra
	 * dell'allarme in corso. Solo per allarmi con una ripetizione attiva. */
	async postponeAlarmToNextSchedule(noteId: string) {
		const note = this.notes.find((n) => n.id === noteId);
		if (!note || !note.dueDate || !note.reminderRepeat) return;
		const next = computeNextSchedule(
			note.dueDate,
			note.reminderStartDate || note.dueDate,
			note.reminderRepeat,
			note.reminderRepeatEvery || 1,
			!!note.skipWeekends
		);
		note.dueDate = next.dueDate;
		note.reminderStartDate = next.reminderStartDate;
		note.reminderSnoozeUntil = undefined;
		this.stopDueAlarm(noteId);
		await this.saveNotes();
		this.refreshDueBordersInOpenViews();
		new Notice(this.tr("modal.dueDate.postponed", { date: next.dueDate }));
	}

	/** Disattiva o riattiva l'allarme di una nota senza toccarne le impostazioni. Disattivato:
	 * si ferma subito tutto e non suona più. Riattivato: se la data è già passata, un allarme
	 * che si ripete salta alla prossima occorrenza (senza suonare per quelle perse), uno
	 * senza ripetizione passa a oggi e suona come un allarme scaduto. */
	async setAlarmEnabled(noteId: string, enabled: boolean) {
		const note = this.notes.find((n) => n.id === noteId);
		if (!note || !note.dueDate) return;
		if (!enabled) {
			note.reminderDisabled = true;
			note.reminderSnoozeUntil = undefined;
			this.stopDueAlarm(noteId);
			this.resolvedAlarmSlots.delete(noteId);
			this.dueReminderLastFired.delete(noteId);
			this.goalEvent("alarmOff");
			await this.saveNotes();
			this.refreshDueBordersInOpenViews();
			new Notice(this.tr("notice.alarmDisabled", { title: note.title }));
			return;
		}
		const wasOff = !!note.reminderDisabled;
		note.reminderDisabled = undefined;
		const today = this.getTodayDateStr();
		const before = note.dueDate;
		if (note.dueDate < today) {
			if (note.reminderRepeat) {
				let due = note.dueDate;
				let start = note.reminderStartDate || due;
				let guard = 0;
				while (due < today && guard++ < 3700) {
					const next = computeNextSchedule(due, start, note.reminderRepeat, note.reminderRepeatEvery || 1, !!note.skipWeekends);
					if (next.dueDate <= due) break;
					due = next.dueDate;
					start = next.reminderStartDate;
				}
				if (due < today) {
					due = today;
					start = today;
				}
				note.dueDate = due;
				note.reminderStartDate = start;
			} else {
				note.dueDate = today;
			}
		}
		this.resolvedAlarmSlots.delete(noteId);
		this.dueReminderLastFired.delete(noteId);
		if (wasOff) this.goalEvent("alarmOn");
		await this.saveNotes();
		this.refreshDueBordersInOpenViews();
		new Notice(
			note.dueDate !== before
				? this.tr("notice.alarmEnabledMoved", { title: note.title, date: note.dueDate })
				: this.tr("notice.alarmEnabled", { title: note.title })
		);
	}

	/** Porta l'allarme al giorno utile successivo (rispettando "salta sabato e domenica"),
	 * mantenendo la distanza tra inizio avviso e scadenza e lo stesso orario. */
	private advanceAlarmOneDay(note: QuickNote) {
		if (!note.dueDate) return;
		let due = note.dueDate;
		let start = note.reminderStartDate || note.dueDate;
		for (let i = 0; i < 3; i++) {
			const next = addRepeatInterval(due, start, "daily", 1);
			due = next.dueDate;
			start = next.reminderStartDate;
			if (!note.skipWeekends) break;
			const dow = new Date(`${due}T00:00:00`).getDay();
			if (dow !== 0 && dow !== 6) break;
		}
		note.dueDate = due;
		if (note.reminderStartDate) note.reminderStartDate = start;
		this.resolvedAlarmSlots.delete(note.id);
	}

	/** Posticipo rapido: mette in pausa l'allarme di una nota per un numero di minuti a
	 * scelta. Suono e notifica si fermano subito; per le note con più orari lo slot NON
	 * viene segnato come risolto, così alla scadenza suona di nuovo. Se il posticipo
	 * supera la mezzanotte e la finestra dell'allarme non arriva a domani, l'allarme
	 * passa al prossimo giorno utile (altrimenti non suonerebbe mai più). */
	async snoozeAlarm(noteId: string, minutes: number) {
		const note = this.notes.find((n) => n.id === noteId);
		if (!note || !note.dueDate) return;
		const wanted = normalizeSnoozeMinutes(minutes);

		this.silenceDueSound(noteId);
		this.dismissDueDialog(noteId);

		const { untilMs, crossesMidnight } = computeSnooze(Date.now(), wanted);
		const isMultiTime = !!(note.reminderStartTimes && note.reminderStartTimes.length > 0);
		const windowEndsToday = note.dueDate <= this.getTodayDateStr();
		let message: string;

		if (crossesMidnight && (windowEndsToday || isMultiTime)) {
			if (windowEndsToday) {
				this.advanceAlarmOneDay(note);
			} else {
				// Più orari con un intervallo di giorni: quelli di domani suonano comunque.
				this.resolvePassedSlotsToday(noteId);
			}
			note.reminderSnoozeUntil = undefined;
			message = this.tr("notice.snoozedNextDay", { title: note.title });
		} else {
			note.reminderSnoozeUntil = untilMs;
			// Allo scadere deve suonare subito, senza aspettare l'intervallo di ripetizione.
			this.dueReminderLastFired.delete(noteId);
			message = this.tr("notice.snoozed", { title: note.title, time: formatClock(untilMs) });
		}

		if (this.settings.lastSnoozeMinutes !== wanted) {
			this.settings.lastSnoozeMinutes = wanted;
			await this.saveSettings();
		}
		await this.saveNotes();
		this.refreshDueBordersInOpenViews();
		new Notice(message);
	}

	/** Se una vista della board è aperta, porta la nota in primo piano ed evidenziata. */
	private focusDueNoteInOpenViews(noteId: string) {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_QNB)) {
			(leaf.view as QuickNotesBoardView).focusNote(noteId);
		}
	}

	/** Aggiunge un gruppo di primo livello (parentGroupId nullo) o un sottogruppo
	 * (parentGroupId = id del gruppo padre). Rifiuta se si supererebbe MAX_GROUP_DEPTH. */
	async addGroup(categoryName: string, parentGroupId: string | null, name: string) {
		const trimmed = name.trim();
		if (!trimmed) return;
		const cat = this.settings.categories.find((c) => c.name === categoryName);
		if (!cat) return;

		let targetArray: QnbGroup[];
		if (parentGroupId === null) {
			targetArray = cat.groups;
		} else {
			const loc = this.locateGroup(cat.groups, parentGroupId);
			if (!loc || loc.depth >= MAX_GROUP_DEPTH) return;
			targetArray = loc.group.groups;
		}

		if (targetArray.some((g) => g.name.toLowerCase() === trimmed.toLowerCase())) return;
		targetArray.push({ id: generateGroupId(), name: trimmed, groups: [] });
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async renameGroup(categoryName: string, groupId: string, newName: string) {
		const trimmed = newName.trim();
		if (!trimmed) return;
		const cat = this.settings.categories.find((c) => c.name === categoryName);
		if (!cat) return;
		const loc = this.locateGroup(cat.groups, groupId);
		if (!loc) return;
		if (trimmed === loc.group.name) return;
		if (loc.siblings.some((g) => g.id !== groupId && g.name.toLowerCase() === trimmed.toLowerCase())) return;

		loc.group.name = trimmed;
		await this.saveSettings();
		// Le note si riferiscono al gruppo per id: rinominarlo non richiede di toccarle.
		this.refreshOpenViews();
	}

	/** Sposta un gruppo (o sottogruppo) a un'altra posizione, sempre tra i suoi soli
	 * "fratelli" allo stesso livello — non lo sposta mai sotto un genitore diverso. */
	async reorderGroup(categoryName: string, groupId: string, toIndex: number) {
		const cat = this.settings.categories.find((c) => c.name === categoryName);
		if (!cat) return;
		const loc = this.locateGroup(cat.groups, groupId);
		if (!loc) return;

		const fromIndex = loc.siblings.indexOf(loc.group);
		if (fromIndex === -1 || fromIndex === toIndex || toIndex < 0 || toIndex >= loc.siblings.length) return;

		const [moved] = loc.siblings.splice(fromIndex, 1);
		loc.siblings.splice(toIndex, 0, moved);
		await this.saveSettings();
		this.refreshOpenViews();
	}

	async removeGroup(categoryName: string, groupId: string) {
		const cat = this.settings.categories.find((c) => c.name === categoryName);
		if (!cat) return;
		const loc = this.locateGroup(cat.groups, groupId);
		if (!loc) return;

		// Rimuove anche tutti i sottogruppi al suo interno: le note in uno qualunque
		// di essi tornano "senza gruppo" invece di restare agganciate a un id sparito.
		const idsToClear = this.collectGroupAndDescendantIds(loc.group);
		const idx = loc.siblings.indexOf(loc.group);
		if (idx !== -1) loc.siblings.splice(idx, 1);

		let notesChanged = false;
		for (const note of this.notes) {
			if (note.category === categoryName && idsToClear.has(note.groupId)) {
				note.groupId = "";
				notesChanged = true;
			}
		}

		await this.saveSettings();
		if (notesChanged) await this.saveNotes();
		this.refreshOpenViews();
	}

	/** Sposta la categoria dall'indice fromIndex all'indice toIndex, cambiando l'ordine
	 * personalizzato usato sia in questo pannello sia dai pulsanti categoria in toolbar. */
	async reorderCategories(fromIndex: number, toIndex: number) {
		const cats = this.settings.categories;
		if (
			fromIndex === toIndex ||
			fromIndex < 0 ||
			fromIndex >= cats.length ||
			toIndex < 0 ||
			toIndex >= cats.length
		) {
			return;
		}
		const [moved] = cats.splice(fromIndex, 1);
		cats.splice(toIndex, 0, moved);
		await this.saveSettings();
		this.refreshOpenViews();
	}

	private async removeBackgroundFiles() {
		const adapter = this.app.vault.adapter;
		for (const ext of ["png", "jpg", "jpeg", "webp", "gif"]) {
			const path = normalizePath(`${this.manifest.dir}/${BACKGROUND_BASENAME}.${ext}`);
			if (await adapter.exists(path)) {
				await adapter.remove(path);
			}
		}
	}

	private getDataFilePath(): string {
		return normalizePath(`${this.manifest.dir}/${DATA_FILE_NAME}`);
	}

	/** Data di creazione/ultima modifica e dimensione (byte) del file dati della board. */
	async getNotesFileStat(): Promise<{ ctime: number; mtime: number; size: number } | null> {
		try {
			const stat = await this.app.vault.adapter.stat(this.getDataFilePath());
			return stat ? { ctime: stat.ctime, mtime: stat.mtime, size: stat.size } : null;
		} catch (e) {
			console.error("Quick Notes Board: errore nel leggere le informazioni del file dati", e);
			return null;
		}
	}

	async loadNotes() {
		const path = this.getDataFilePath();
		const adapter = this.app.vault.adapter;

		try {
			const exists = await adapter.exists(path);
			if (!exists) {
				this.notes = [];
				this.dataFileCorrupted = false;
				return;
			}
			const raw = await adapter.read(path);

			let content: string;
			if (raw.startsWith(COMPRESSION_MARKER)) {
				try {
					content = await decompressText(raw.slice(COMPRESSION_MARKER.length));
				} catch (decompressError) {
					// File compresso ma illeggibile (danneggiato): non proseguiamo come se
					// fosse vuoto, altrimenti il prossimo salvataggio scriverebbe sopra dati
					// ancora presenti sul disco, perdendoli per sempre. Ci fermiamo e avvisiamo.
					console.error(
						"Quick Notes Board: file dati compresso ma non decomprimibile",
						decompressError
					);
					this.dataFileCorrupted = true;
					this.notes = [];
					new Notice(this.tr("notice.corruptedDataFile"), 0);
					return;
				}
			} else {
				content = raw;
			}

			this.dataFileCorrupted = false;
			this.notes = this.parseNotesFile(content);
		} catch (e) {
			console.error("Quick Notes Board: errore nel caricamento del file dati", e);
			this.notes = [];
		}
	}

	/** Coda dei salvataggi: uno alla volta, nell'ordine in cui sono stati chiesti. */
	private saveQueue: Promise<void> = Promise.resolve();

	/** Salva le note. I salvataggi chiesti a breve distanza (fine trascinamento, fine
	 * ridimensionamento, modifica del testo...) vengono eseguiti uno dopo l'altro: due scritture
	 * contemporanee del file potrebbero finire in ordine diverso e lasciare su disco la versione
	 * più vecchia (per esempio una nota che torna alla posizione di prima). Ognuno legge le note
	 * nel momento in cui tocca a lui, quindi l'ultimo scrive sempre lo stato più recente. */
	saveNotes(): Promise<void> {
		const run = this.saveQueue.then(() => this.writeNotesFile());
		this.saveQueue = run.catch(() => undefined);
		return run;
	}

	private async writeNotesFile() {
		if (this.dataFileCorrupted) {
			// Non scriviamo mai sopra un file che non siamo riusciti a leggere
			// correttamente: i dati originali restano intatti sul disco finché il
			// problema non viene risolto (o il file sostituito manualmente).
			return;
		}

		const path = this.getDataFilePath();
		const adapter = this.app.vault.adapter;

		// Assicura che la cartella del plugin esista (di norma esiste già).
		const dir = this.manifest.dir;
		if (dir && !(await adapter.exists(dir))) {
			await adapter.mkdir(dir);
		}

		const content = this.serializeNotesFile(this.notes);
		if (this.settings.compressionEnabled) {
			const compressed = await compressText(content);
			await adapter.write(path, COMPRESSION_MARKER + compressed);
		} else {
			await adapter.write(path, content);
		}
	}

	/** Dimensione su disco (così com'è salvato) e dimensione reale del contenuto (non
	 * compresso), per la finestra "Informazioni sulla board". null se il file compresso
	 * risultasse danneggiato (evita di mostrare numeri inventati). */
	async getNotesFileSizeInfo(): Promise<{ onDisk: number; real: number } | null> {
		if (this.dataFileCorrupted) return null;
		const stat = await this.getNotesFileStat();
		if (!stat) return null;
		const realContent = this.serializeNotesFile(this.notes);
		const real = new TextEncoder().encode(realContent).length;
		return { onDisk: stat.size, real };
	}

	/** Attiva/disattiva la compressione e riscrive SUBITO il file nel nuovo formato: non
	 * resta mai "a metà" in attesa del prossimo salvataggio qualsiasi. */
	async setCompressionEnabled(enabled: boolean) {
		this.settings.compressionEnabled = enabled;
		await this.saveSettings();
		await this.saveNotes();
	}

	/** Interpreta l'attributo grp= del file: nel formato attuale è già un id di gruppo;
	 * nel formato usato prima dei sottogruppi era un nome codificato con
	 * encodeURIComponent, cercato solo tra i gruppi di primo livello (l'unico livello
	 * che esisteva allora) della categoria della nota. */
	private resolveGroupIdFromFile(categoryName: string, grpStr: string | undefined): string {
		if (!grpStr || grpStr === "none") return "";
		if (grpStr.startsWith(GROUP_ID_PREFIX)) return grpStr;

		const legacyName = safeDecodeURIComponent(grpStr);
		if (!legacyName) return "";
		const cat = this.settings.categories.find((c) => c.name === categoryName);
		const match = cat?.groups.find((g) => g.name === legacyName);
		return match ? match.id : "";
	}

	/** Analizza gli attributi "chiave=valore" di una riga %% QNB ... %%, in qualunque
	 * ordine si trovino: il riconoscimento non deve mai dipendere dall'ordine in cui li
	 * scriviamo, né oggi né in future versioni del plugin. */
	private parseAttrString(attrStr: string): Map<string, string> {
		const map = new Map<string, string>();
		for (const token of attrStr.split(/\s+/)) {
			const eqIdx = token.indexOf("=");
			if (eqIdx === -1) continue;
			map.set(token.slice(0, eqIdx), token.slice(eqIdx + 1));
		}
		return map;
	}

	private parseNotesFile(raw: string): QuickNote[] {
		const notes: QuickNote[] = [];
		const lines = raw.split(/\r?\n/);

		let currentCategory = DEFAULT_CATEGORY;
		let i = 0;

		const categoryRe = /^##\s*Categoria:\s*(.+?)\s*$/;
		const startRe = /^%%\s*QNB\s+(.+?)\s*%%\s*$/;
		const endRe = /^%%\s*\/QNB\s*%%\s*$/;
		const titleRe = /^###\s?(.*)$/;

		while (i < lines.length) {
			const line = lines[i];

			const catMatch = line.match(categoryRe);
			if (catMatch) {
				currentCategory = catMatch[1].trim() || DEFAULT_CATEGORY;
				i++;
				continue;
			}

			const startMatch = line.match(startRe);
			if (startMatch) {
				const attrs = this.parseAttrString(startMatch[1]);
				const id = attrs.get("id");
				if (!id) {
					// Riga malformata (manca l'id): la ignoriamo prudentemente, come testo normale.
					i++;
					continue;
				}
				const xStr = attrs.get("x");
				const yStr = attrs.get("y");
				const wStr = attrs.get("w");
				const hStr = attrs.get("h");
				const fsStr = attrs.get("fs");
				const ffStr = attrs.get("ff");
				const fcStr = attrs.get("fc");
				const bgStr = attrs.get("bg");
				const delStr = attrs.get("del");
				const hidStr = attrs.get("hid");
				const arcStr = attrs.get("arc");
				const encStr = attrs.get("enc");
				const grpStr = attrs.get("grp");
				const pinStr = attrs.get("pin");
				const creStr = attrs.get("cre");
				const modStr = attrs.get("mod");
				const favStr = attrs.get("fav");
				const dueStr = attrs.get("due");
				const remStartDateStr = attrs.get("remstart");
				const remStartTimeStr = attrs.get("remtime");
				const remStartTimesStr = attrs.get("remtimes");
				const remIntervalStr = attrs.get("reminterval");
				const remRepeatStr = attrs.get("remrepeat");
				const remRepeatEveryStr = attrs.get("remrepeatevery");
				const remSkipWeekendsStr = attrs.get("remskipwe");
				const remCountStr = attrs.get("remcount");
				const remLastStr = attrs.get("remlast");
				const remSnoozeStr = attrs.get("remsnooze");
				const remOffStr = attrs.get("remoff");
				const labelsStr = attrs.get("labels");
				i++;

				let title = "";
				if (i < lines.length) {
					const titleMatch = lines[i].match(titleRe);
					if (titleMatch) {
						title = titleMatch[1];
						i++;
					}
				}

				const bodyLines: string[] = [];
				while (i < lines.length && !endRe.test(lines[i])) {
					bodyLines.push(lines[i]);
					i++;
				}
				// consuma la riga di chiusura %% /QNB %%
				if (i < lines.length && endRe.test(lines[i])) {
					i++;
				}

				// rimuove eventuale riga vuota iniziale/finale del corpo
				while (bodyLines.length > 0 && bodyLines[0].trim() === "") bodyLines.shift();
				while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === "") bodyLines.pop();

				notes.push({
					id,
					title: title || this.tr("view.note.untitled"),
					category: currentCategory,
					content: bodyLines.join("\n"),
					x: parseInt(xStr ?? "", 10) || 0,
					y: parseInt(yStr ?? "", 10) || 0,
					w: parseInt(wStr ?? "", 10) || 260,
					h: parseInt(hStr ?? "", 10) || 180,
					fontSize: fsStr ? parseInt(fsStr, 10) || DEFAULT_FONT_SIZE : DEFAULT_FONT_SIZE,
					fontFamily: (ffStr && VALID_FONT_FAMILIES.includes(ffStr as QnbFontFamily)
						? (ffStr as QnbFontFamily)
						: DEFAULT_FONT_FAMILY),
					fontColor: fcStr && /^[0-9a-fA-F]{6}$/.test(fcStr) ? `#${fcStr}` : DEFAULT_FONT_COLOR,
					bgColor: bgStr && /^[0-9a-fA-F]{6}$/.test(bgStr) ? `#${bgStr}` : DEFAULT_BG_COLOR,
					deleted: delStr === "1",
					hidden: hidStr === "1",
					archived: arcStr === "1",
					encrypted: encStr === "1",
					groupId: this.resolveGroupIdFromFile(currentCategory, grpStr),
					pinned: pinStr === "1",
					createdAt: parseTimestamp(creStr),
					modifiedAt: parseTimestamp(modStr),
					favorite: favStr === "1",
					dueDate: dueStr || undefined,
					reminderStartDate: remStartDateStr || undefined,
					reminderStartTime: remStartTimeStr || undefined,
					reminderStartTimes: remStartTimesStr ? remStartTimesStr.split(",").filter((t) => t) : undefined,
					reminderIntervalMinutes: remIntervalStr ? parseInt(remIntervalStr, 10) || undefined : undefined,
					reminderRepeat:
						remRepeatStr === "daily" ||
						remRepeatStr === "weekly" ||
						remRepeatStr === "monthly" ||
						remRepeatStr === "yearly"
							? remRepeatStr
							: undefined,
					reminderRepeatEvery: remRepeatEveryStr ? parseInt(remRepeatEveryStr, 10) || undefined : undefined,
					skipWeekends: remSkipWeekendsStr === "1" ? true : undefined,
					reminderFireCount: remCountStr ? parseInt(remCountStr, 10) || undefined : undefined,
					reminderLastFired: remLastStr ? (parseInt(remLastStr, 10) || 0) * 1000 || undefined : undefined,
					reminderDisabled: remOffStr === "1" ? true : undefined,
					reminderSnoozeUntil: remSnoozeStr ? (parseInt(remSnoozeStr, 10) || 0) * 1000 || undefined : undefined,
					labelIds: labelsStr ? labelsStr.split(",").filter((id) => id) : undefined,
				});
				continue;
			}

			i++;
		}

		return notes;
	}

	/** Dimensione in byte di una singola nota, così come verrebbe scritta su disco (stesso
	 * formato esatto usato per il file completo) — usata per esempio nella finestra
	 * Cestino, per mostrare quanto spazio occupa ogni nota e quanto se ne recupererebbe
	 * svuotandolo. */
	getNoteByteSize(note: QuickNote): number {
		return new TextEncoder().encode(this.serializeNotesFile([note])).length;
	}

	private serializeNotesFile(notes: QuickNote[]): string {
		const categories = new Map<string, QuickNote[]>();

		for (const note of notes) {
			const cat = note.category || DEFAULT_CATEGORY;
			if (!categories.has(cat)) categories.set(cat, []);
			categories.get(cat)!.push(note);
		}

		const sortedCategories = Array.from(categories.keys()).sort((a, b) =>
			a.localeCompare(b, "it")
		);

		const parts: string[] = [
			"<!-- File generato dal plugin Quick Notes Board. Puoi leggerlo, ma modificalo con cautela: la struttura %% QNB ... %% contiene i metadati di posizione. -->",
			"",
		];

		for (const cat of sortedCategories) {
			parts.push(`## Categoria: ${cat}`);
			parts.push("");
			for (const note of categories.get(cat)!) {
				const colorAttr =
					note.fontColor && /^#[0-9a-fA-F]{6}$/.test(note.fontColor)
						? note.fontColor.slice(1)
						: "default";
				const bgAttr =
					note.bgColor && /^#[0-9a-fA-F]{6}$/.test(note.bgColor) ? note.bgColor.slice(1) : "default";
				const groupAttr = note.groupId || "none";

				// Scrive solo gli attributi diversi dal valore di default: il parser li
				// reinterpreta correttamente come predefiniti anche quando mancano dal
				// file (è già così che leggiamo i file salvati da versioni precedenti),
				// quindi il file resta più leggero senza perdere alcuna informazione.
				const optionalAttrs: string[] = [];
				const fontSize = Math.round(note.fontSize || DEFAULT_FONT_SIZE);
				if (fontSize !== DEFAULT_FONT_SIZE) optionalAttrs.push(`fs=${fontSize}`);
				const fontFamily = note.fontFamily || DEFAULT_FONT_FAMILY;
				if (fontFamily !== DEFAULT_FONT_FAMILY) optionalAttrs.push(`ff=${fontFamily}`);
				if (colorAttr !== "default") optionalAttrs.push(`fc=${colorAttr}`);
				if (bgAttr !== "default") optionalAttrs.push(`bg=${bgAttr}`);
				if (note.deleted) optionalAttrs.push("del=1");
				if (note.hidden) optionalAttrs.push("hid=1");
				if (note.archived) optionalAttrs.push("arc=1");
				if (note.encrypted) optionalAttrs.push("enc=1");
				if (groupAttr !== "none") optionalAttrs.push(`grp=${groupAttr}`);
				if (note.pinned) optionalAttrs.push("pin=1");
				if (note.favorite) optionalAttrs.push("fav=1");
				if (note.dueDate) {
					optionalAttrs.push(`due=${note.dueDate}`);
					if (note.reminderStartDate) optionalAttrs.push(`remstart=${note.reminderStartDate}`);
					if (note.reminderStartTimes && note.reminderStartTimes.length > 0) {
						optionalAttrs.push(`remtimes=${note.reminderStartTimes.join(",")}`);
					} else if (note.reminderStartTime) {
						optionalAttrs.push(`remtime=${note.reminderStartTime}`);
					}
					if (note.reminderIntervalMinutes) optionalAttrs.push(`reminterval=${note.reminderIntervalMinutes}`);
					if (note.reminderRepeat) {
						optionalAttrs.push(`remrepeat=${note.reminderRepeat}`);
						if (note.reminderRepeatEvery) optionalAttrs.push(`remrepeatevery=${note.reminderRepeatEvery}`);
					}
					if (note.skipWeekends) optionalAttrs.push("remskipwe=1");
					if (note.reminderDisabled) optionalAttrs.push("remoff=1");
					if (note.reminderFireCount) optionalAttrs.push(`remcount=${note.reminderFireCount}`);
					if (note.reminderLastFired) optionalAttrs.push(`remlast=${Math.round(note.reminderLastFired / 1000)}`);
					if (note.reminderSnoozeUntil && note.reminderSnoozeUntil > Date.now()) {
						optionalAttrs.push(`remsnooze=${Math.round(note.reminderSnoozeUntil / 1000)}`);
					}
				}
				if (note.labelIds && note.labelIds.length > 0) {
					optionalAttrs.push(`labels=${note.labelIds.join(",")}`);
				}
				const attrsStr = optionalAttrs.length > 0 ? ` ${optionalAttrs.join(" ")}` : "";

				// Date in secondi (non millisecondi): precisione più che sufficiente per
				// uno strumento di appunti, e qualche carattere in meno per ogni nota.
				const createdSec = Math.round((note.createdAt || Date.now()) / 1000);
				const modifiedSec = Math.round((note.modifiedAt || Date.now()) / 1000);

				parts.push(
					`%% QNB id=${note.id} x=${Math.round(note.x)} y=${Math.round(note.y)} w=${Math.round(note.w)} h=${Math.round(note.h)} cre=${createdSec} mod=${modifiedSec}${attrsStr} %%`
				);
				parts.push(`### ${note.title || this.tr("view.note.untitled")}`);
				if (note.content) parts.push(note.content);
				parts.push("%% /QNB %%");
				parts.push("");
			}
		}

		return parts.join("\n");
	}
}

/** Identificativo di una quick note. */
export function createNoteId(): string {
	if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
		return crypto.randomUUID();
	}
	return "n" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

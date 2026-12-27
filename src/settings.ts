import { PluginSettingTab, App, Setting, Notice, TFolder, TFile, setIcon } from "obsidian";
import type { SettingDefinition, SettingDefinitionGroup, SettingDefinitionItem } from "obsidian";
import type UNreaderPlugin from "./main";
import type { CustomButton } from "./types";
import * as debugLog from "./core/debugLog";
import { saveDebugReportToVault } from "./core/debugReport";
import qqChannelQr from "./assets/qq-channel-qr.jpg";
import { DATA_DIR_NAME, DEFAULT_ROOT, UNREADER_ROOT, dataRootOf, normalizeDataFolder } from "./core/paths";
import { ICON_CHOICES, inlineConfirm, label, limitRow, usageRow } from "./ui/settingsControls";
import { READABLE_FORMATS, normalizeDisabledFormats } from "./core/readableFormats";
import { excludedFolderKey, normalizeExcludedFolder } from "./core/bookExclusions";
import type { SharedResource, SharedResourceKind } from "./core/resourceStore";
import type { LibraryMigrationPlan } from "./core/libraryMigration";
import { openExternalLink } from "./core/externalLink";
import { writeClipboardText } from "./core/domRealm";
import { t, tf, getLang, normalizeLangPref, type LangPref } from "./core/i18n";

/** 反馈渠道（与 UNmemos 同一套联系方式） */
const FEEDBACK_EMAIL = "2414942469@qq.com";
const QQ_CHANNEL_URL = "https://pd.qq.com/s/9etkz9gqz?b=5";
const BILIBILI_URL = "https://space.bilibili.com/1640219370";

type PageId = "general" | "shelf" | "feeds" | "data" | "more";

const PAGE_ORDER: PageId[] = ["general", "shelf", "feeds", "data", "more"];
const TAB_LABELS: Record<PageId, readonly [string, string]> = {
	general: ["通用", "General"],
	shelf: ["书架", "Shelf"],
	feeds: ["订阅", "Feeds"],
	data: ["数据", "Data"],
	more: ["更多", "More"],
};

type Section = { kind: "section"; page: PageId; title: string };
type Row = {
	kind: "setting";
	name: string;
	desc?: string;
	visible?: () => boolean;
	render: (setting: Setting) => void;
} | {
	kind: "custom";
	name: string;
	desc?: string;
	visible?: () => boolean;
	render: (root: HTMLElement) => void;
};
type RowsItem = Section | Row;

interface ManagedResource extends SharedResource {
	usedBy: number;
}

interface ButtonEditorState {
	originalId: string | null;
	draft: CustomButton;
	target: number;
}

interface CommandPick {
	id: string;
	name: string;
}

interface MigrationReview {
	next: string | null;
	plan: LibraryMigrationPlan;
}

interface FolderChoice {
	path: string | null;
	label: string;
	search: string;
}

const DAILY_COMMAND_IDS = [
	"open-reader", "open-book", "toggle-toc", "toggle-annotations", "toggle-bookshelf",
	"toggle-feeds", "add-bookmark", "translate-selection", "toggle-appearance",
	"toggle-full-immersion", "toggle-md-immersion",
];
const MANAGEMENT_COMMAND_IDS = ["open-next-unread-feed", "refresh-feeds", "add-feed"];
const DIAGNOSTIC_COMMAND_IDS = ["snapshot-neighbor-ui", "export-debug-log"];

function commandOrder(id: string): number {
	if (!id.startsWith("unreader:")) return 100;
	const shortId = id.slice("unreader:".length);
	const dailyIndex = DAILY_COMMAND_IDS.indexOf(shortId);
	if (dailyIndex >= 0) return dailyIndex;
	if (shortId.startsWith("highlight-selection-")) return DAILY_COMMAND_IDS.indexOf("translate-selection") + 0.5;
	const managementIndex = MANAGEMENT_COMMAND_IDS.indexOf(shortId);
	if (managementIndex >= 0) return 20 + managementIndex;
	const diagnosticsIndex = DIAGNOSTIC_COMMAND_IDS.indexOf(shortId);
	if (diagnosticsIndex >= 0) return 30 + diagnosticsIndex;
	return 40;
}

function listAppCommands(app: App): CommandPick[] {
	const cmds = (app as unknown as {
		commands?: {
			listCommands?: () => Array<{ id: string; name: string }>;
			commands?: Record<string, { name?: string }>;
		};
	}).commands;
	try {
		if (typeof cmds?.listCommands === "function") {
			return cmds.listCommands().map(c => ({ id: c.id, name: c.name ?? c.id }));
		}
	} catch { /* 退回字典 */ }
	return Object.entries(cmds?.commands ?? {}).map(([id, c]) => ({ id, name: c?.name ?? id }));
}

function bindableCommands(app: App, existing: CustomButton[], editingId: string | null): CommandPick[] {
	const excluded = new Set(existing.filter(button => button.id !== editingId).map(button => button.commandId));
	return listAppCommands(app)
		.filter(command => command.id && command.name && !excluded.has(command.id))
		.sort((a, b) =>
			commandOrder(a.id) - commandOrder(b.id)
			|| a.name.localeCompare(b.name, getLang() === "zh" ? "zh-Hans-CN" : "en"));
}

export class UNreaderSettingTab extends PluginSettingTab {
	private plugin: UNreaderPlugin;
	/** 见 `renderSettings()` 的声明式分支：`update()` 重入保险。 */
	private declarativeRefreshing = false;
	private selected: PageId = "general";
	private positions = new Map<PageId, number>();
	private tabButtons = new Map<PageId, HTMLButtonElement>();
	private initialFormats?: string[];
	private editingButton: ButtonEditorState | null = null;
	private folderPicker: "excluded" | "data" | null = null;
	private migrationReview: MigrationReview | null = null;
	private migrationBusy = false;
	private resourceOpen: SharedResourceKind | null = null;
	private resourcePanelSeq = 0;

	constructor(app: App, plugin: UNreaderPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		this.renderSettings();
	}

	private pageClass(page: PageId): string {
		return "unreader-pref-" + page;
	}

	private pageLabel(page: PageId): string {
		return TAB_LABELS[page][getLang() === "zh" ? 0 : 1];
	}

	/** 声明式定义（1.13+）：搜索索引与当前页共用同一份行模型，不拆子页。 */
	getSettingDefinitions(): SettingDefinitionItem[] {
		const items: SettingDefinitionItem[] = [{
			type: "group",
			cls: "unreader-pref-header",
			items: [{
				name: this.plugin.manifest.name,
				searchable: false,
				render: (setting) => {
					setting.settingEl.empty();
					setting.settingEl.addClass("unreader-pref-nav-row");
					this.navigation(setting.settingEl);
				},
			}],
		}];
		let group: SettingDefinitionGroup | undefined;
		for (const row of this.rows()) {
			if (row.kind === "section") {
				group = { type: "group", heading: row.title, cls: this.pageClass(row.page), items: [] };
				items.push(group);
				continue;
			}
			group?.items?.push(this.definition(row));
		}
		return items;
	}

	private definition(row: Row): SettingDefinition {
		return {
			name: row.name,
			...(row.desc ? { desc: row.desc } : {}),
			...(row.visible ? { visible: row.visible } : {}),
			render: (setting: Setting): void => this.paint(setting, row),
		};
	}

	private paint(setting: Setting, row: Row): void {
		setting.settingEl.addClass("unreader-settings");
		if (row.desc) setting.setDesc(row.desc);
		if (row.kind === "custom") {
			setting.settingEl.empty();
			setting.settingEl.addClass("unreader-settings-custom");
			row.render(setting.settingEl);
			return;
		}
		row.render(setting);
	}

	private isVisible(row: Row): boolean {
		return row.visible ? row.visible() : true;
	}

	/** 顶部页内分页：和 UNmemos 一样，切换分类不再打开子页面或弹窗。 */
	private navigation(host: HTMLElement): void {
		const root = this.containerEl;
		root.addClass("unreader-settings", "unreader-preferences");
		root.dataset.unreaderPage = this.selected;
		this.tabButtons.clear();
		const nav = host.createEl("nav", {
			cls: "unreader-pref-tabs",
			attr: { role: "tablist", "aria-label": this.plugin.manifest.name },
		});
		PAGE_ORDER.forEach((page, index) => {
			const button = nav.createEl("button", {
				text: this.pageLabel(page),
				attr: {
					type: "button",
					"data-page": page,
					"aria-pressed": String(this.selected === page),
				},
			});
			button.addEventListener("click", () => this.selectPage(page));
			button.addEventListener("keydown", (event) => {
				if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
				event.preventDefault();
				const next = event.key === "Home" ? 0
					: event.key === "End" ? PAGE_ORDER.length - 1
						: (index + (event.key === "ArrowRight" ? 1 : -1) + PAGE_ORDER.length) % PAGE_ORDER.length;
				const target = PAGE_ORDER[next]!;
				this.selectPage(target);
				this.tabButtons.get(target)?.focus();
			});
			this.tabButtons.set(page, button);
		});
	}

	private selectPage(page: PageId): void {
		if (page === this.selected) return;
		const root = this.containerEl;
		this.positions.set(this.selected, root.scrollTop ?? 0);
		this.selected = page;
		root.dataset.unreaderPage = page;
		for (const [id, button] of this.tabButtons) {
			button.setAttribute("aria-pressed", String(id === page));
		}
		root.scrollTop = this.positions.get(page) ?? 0;
	}

	/** 设置搜索跳到被隐藏的页内分类时，先把对应分类亮出来，再交给官方滚动定位。 */
	getElementForDefinition(def: SettingDefinitionItem): HTMLElement | undefined {
		const parent = PluginSettingTab.prototype as unknown as {
			getElementForDefinition?: (this: PluginSettingTab, item: SettingDefinitionItem) => HTMLElement | undefined;
		};
		const target = parent.getElementForDefinition?.call(this, def);
		if (target?.closest) {
			for (const page of PAGE_ORDER) {
				if (target.closest("." + this.pageClass(page))) {
					this.selectPage(page);
					break;
				}
			}
		}
		return target;
	}

	/** 刷新当前设置页：保留所在分类与滚动位置。 */
	private renderSettings(): void {
		if (this.declarativeRefreshing) return;
		const top = this.containerEl?.scrollTop ?? 0;
		const update = (this as unknown as { update?: () => void }).update;
		if (update) {
			this.declarativeRefreshing = true;
			try { update.call(this); } finally { this.declarativeRefreshing = false; }
		} else {
			this.renderRows();
		}
		if (this.containerEl) this.containerEl.scrollTop = top;
	}

	/** ≤1.12 的命令式回退：数据、分组和顶部导航与声明式共用同一份 rows()。 */
	private renderRows(): void {
		const root = this.containerEl;
		root.empty();
		root.addClass("unreader-settings", "unreader-preferences");
		const header = root.createDiv({ cls: "unreader-pref-header" });
		this.navigation(header);
		let group: HTMLElement = header;
		for (const row of this.rows()) {
			if (row.kind === "section") {
				group = root.createDiv({ cls: this.pageClass(row.page) });
				new Setting(group).setName(row.title).setHeading();
				continue;
			}
			if (!this.isVisible(row)) continue;
			const setting = new Setting(group).setName(row.name);
			if (row.desc) setting.setDesc(row.desc);
			this.paint(setting, row);
		}
		if (this.containerEl) {
			this.containerEl.dataset.unreaderPage = this.selected;
		}
	}

	private rows(): RowsItem[] {
		const items: RowsItem[] = [];
		const section = (page: PageId, title: string): void => { items.push({ kind: "section", page, title }); };
		const setting = (
			name: string,
			render: (setting: Setting) => void,
			desc?: string,
			visible?: () => boolean,
		): void => { items.push({ kind: "setting", name, render, desc, visible }); };
		const custom = (name: string, render: (root: HTMLElement) => void, desc?: string): void => {
			items.push({ kind: "custom", name, render, desc });
		};
		const settings = this.plugin.settings;
		const rssDisabled = (): boolean => normalizeDisabledFormats(settings.disabledFormats).includes("rss");

		const toggleFormat = (id: typeof READABLE_FORMATS[number]["id"], value: boolean): void => {
			const current = normalizeDisabledFormats(settings.disabledFormats);
			settings.disabledFormats = normalizeDisabledFormats(value ? current.filter(item => item !== id) : [...current, id]);
			void this.plugin.persistData();
			if (id === "pdf") this.plugin.pdfReading?.settingsChanged();
			else {
				const fmt = READABLE_FORMATS.find(f => f.id === id);
				if (fmt) new Notice(t(fmt.nameKey) + label(" · 重载插件后完全生效", " · Reload the plugin to apply fully"));
			}
			this.renderSettings();
		};

		section("general", label("通用", "General"));
		setting(t("langLabel"), setting => {
			setting.settingEl.addClass("unreader-language");
			this.renderLanguageSwitch(setting.controlEl);
		},
			label("自动跟随 Obsidian，也可固定中文或 English。", "Follow Obsidian, or stay pinned to 中文 / English."));

		section("general", t("secFormatManager"));
		const disabled = normalizeDisabledFormats(settings.disabledFormats);
		this.initialFormats ??= [...disabled];
		for (const fmt of READABLE_FORMATS) {
			setting(t(fmt.nameKey), setting => {
				setting.settingEl.addClass("unreader-format");
				setting.addToggle(b => b.setValue(!disabled.includes(fmt.id)).onChange(v => toggleFormat(fmt.id, v)));
			});
		}
		custom(t("fmtManagerName"), root => {
			root.createDiv({ cls: "unreader-settings-note", text: t("fmtManagerDesc") });
		});
		setting(label("重载后完全生效", "Reload to apply changes"), setting => {
			const confirmHost = setting.settingEl.createDiv({ cls: "unreader-row-confirm" });
			setting.addButton(b => b.setButtonText(label("重新加载", "Reload")).onClick(() => {
				confirmHost.empty();
				inlineConfirm(confirmHost, {
					message: label("当前阅读界面可能关闭，请先完成正在编辑的内容。", "Reading panes may close. Finish editing first."),
					confirmText: label("重新加载", "Reload"),
					onConfirm: () => this.plugin.reloadAfterFormatChange(),
				});
			}));
		}, undefined, () => READABLE_FORMATS.some(({ id }) => id !== "pdf"
			&& normalizeDisabledFormats(settings.disabledFormats).includes(id) !== this.initialFormats?.includes(id)));

		section("general", t("secCustomButtons"));
		setting(t("customButtonAddName"), setting => {
			setting.addButton(b => b.setButtonText(t("customButtonAdd")).setCta().onClick(() => {
				const target = (this.plugin.settings.customButtons ?? []).length;
				this.editingButton = {
					originalId: null,
					target,
					draft: { id: "", commandId: "", label: "", icon: "zap", showInRail: true, showInSelbar: true },
				};
				this.renderSettings();
			}));
		}, label("绑定任意 Obsidian 命令；可独立出现在侧边工具栏或划词工具条。", "Bind any Obsidian command; show it in the side toolbar, selection bar, or both."));
		if (this.editingButton?.originalId === null) {
			custom(label("编辑按钮", "Edit button"), root => this.renderButtonEditor(root));
		}
		const buttons = settings.customButtons ?? [];
		buttons.forEach((btn, index) => {
			setting(btn.label || btn.commandId, setting => this.renderCustomButtonCard(setting, btn, index),
				tf("cbCommandDesc", { id: btn.commandId }));
			if (this.editingButton?.originalId === btn.id) {
				custom(label("编辑按钮", "Edit button"), root => this.renderButtonEditor(root));
			}
		});

		section("shelf", label("书架与笔记", "Bookshelf and notes"));
		setting(label("跟随 Obsidian 排除规则", "Follow Obsidian exclusions"), setting => {
			setting.addToggle(b => b.setValue(settings.bookshelfFollowObsidianExclusions !== false).onChange(v => {
				settings.bookshelfFollowObsidianExclusions = v;
				void this.saveBookshelfExclusions();
			}));
		}, label("也按 Obsidian 的排除规则隐藏书籍；文件、进度和标注不变。", "Also hide books excluded in Obsidian. Files, progress and notes stay."));

		const excludedFolders = settings.bookshelfExcludedFolders ?? [];
		setting(t("shelfExtraExcludeName"), setting => {
			setting.addButton(b => b.setButtonText(this.folderPicker === "excluded" ? t("cancel") : t("shelfExcludeAddFolder")).onClick(() => {
				this.folderPicker = this.folderPicker === "excluded" ? null : "excluded";
				this.migrationReview = null;
				this.renderSettings();
			}));
		}, excludedFolders.length ? t("shelfExtraExcludeSome") : t("shelfExtraExcludeNone"));
		if (this.folderPicker === "excluded") {
			custom(label("选择文件夹", "Choose folder"), root => this.renderFolderPicker(root, "excluded"));
		}
		for (const folder of excludedFolders) {
			setting(folder, setting => {
				setting.addButton(b => b.setButtonText(t("shelfExcludeRemoveFolder")).onClick(() => {
					void this.saveBookshelfExclusions(excludedFolders.filter(f => excludedFolderKey(f) !== excludedFolderKey(folder)));
				}));
			}, label("只从书架隐藏，文件和进度保留。", "Hidden from the shelf only; files and progress stay."));
		}
		setting(t("excludeNotesName"), setting => {
			setting.addToggle(b => b.setValue(settings.excludeNotesFromSearch !== false).onChange(v => {
				settings.excludeNotesFromSearch = v;
				void this.plugin.persistData();
				void this.plugin.syncExclusions();
			}));
		}, label("同时从关系图谱和快速切换中隐藏标注笔记；书籍和标注保留。", "Also hide annotation notes from Graph and Quick Switcher. Books and highlights stay."));

		section("feeds", t("secFeed"));
		setting(t("fmtNameRss"), setting => {
			setting.addToggle(b => b.setValue(!rssDisabled()).onChange(v => toggleFormat("rss", v)));
		}, label("关闭后隐藏订阅入口，已有订阅数据保留。", "Turn off to hide feed entry points; subscription data stays."));
		const feedRows: Array<["refreshOnOpen" | "markReadOnOpen" | "autoFulltext" | "loadRemoteImages", string, string]> = [
			["refreshOnOpen", t("feedRefreshOnOpenName"), label("打开订阅页时检查一次更新。", "Check for updates once when the feeds view opens.")],
			["markReadOnOpen", t("feedMarkReadName"), label("打开文章时自动记已读。", "Mark articles read when opened.")],
			["autoFulltext", t("feedFulltextName"), label("只有摘要时尝试抓取全文。", "Fetch the full page when only a summary exists.")],
			["loadRemoteImages", t("feedRemoteImagesName"), label("关闭可省流量并保护隐私。", "Off saves data and protects privacy.")],
		];
		for (const [key, name, desc] of feedRows) {
			setting(name, setting => {
				setting.addToggle(b => b.setValue(settings.feeds[key]).onChange(v => {
					settings.feeds[key] = v;
					void this.plugin.persistData();
				}));
			}, desc, () => !rssDisabled());
		}

		section("feeds", label("保留与缓存", "Retention and cache"));
		const cacheRows: Array<["entryLimit" | "imageCacheMb" | "mediaCacheMb", string, string]> = [
			["entryLimit", t("feedEntryLimitName"), label("超出数量后清理较早文章；星标、笔记和已保存文章保留。", "Prunes older articles; starred, noted and saved items stay.")],
			["imageCacheMb", t("feedImageCacheName"), label("本机图片离线缓存上限，0 表示不缓存。", "Offline image cache on this device; 0 means no cache.")],
			["mediaCacheMb", t("feedMediaCacheName"), label("仅在你手动下载播客时占用。", "Used only when you download a podcast.")],
		];
		for (const [key, name, desc] of cacheRows) {
			setting(name, setting => limitRow(this.plugin, setting, key), desc);
		}
		custom(label("清理缓存", "Clear cache"), root => usageRow(this.plugin, root));

		section("data", label("数据目录", "Data folder"));
		const path = dataRootOf(normalizeDataFolder(settings.dataFolder)) + "/" + DATA_DIR_NAME;
		setting(t("dataFolderName"), setting => {
			setting.addButton(b => b.setButtonText(this.folderPicker === "data" ? t("cancel") : t("dataFolderPick")).onClick(() => {
				this.folderPicker = this.folderPicker === "data" ? null : "data";
				this.migrationReview = null;
				this.renderSettings();
			}));
			if (settings.dataFolder) {
				setting.addButton(b => b.setButtonText(t("dataFolderUseDefault")).onClick(() => {
					void this.chooseDataFolder(null);
				}));
			}
		}, label("当前：", "Current: ") + path);
		custom(label("迁移说明", "Migration"), root => {
			root.createDiv({
				cls: "unreader-settings-note",
				text: label("这里保存进度、标注、预设、订阅与资源；切换位置不会移动书籍。", "Stores progress, notes, presets, feeds and resources. Books stay where they are."),
			});
		});
		if (this.folderPicker === "data") {
			custom(label("选择数据目录", "Choose data folder"), root => this.renderFolderPicker(root, "data"));
		}
		if (this.migrationReview) {
			custom(t("migrateModalTitle"), root => this.renderMigrationReview(root));
		}

		section("data", label("共享资源", "Shared resources"));
		const resourceRow = (kind: SharedResourceKind, name: string, desc: string): void => {
			setting(name, setting => {
				setting.addButton(button => {
					button.buttonEl.addClass("unreader-resource-link");
					const draw = (): void => {
						const ready = this.plugin.resourceStore?.isReady !== false;
						const count = ready ? (this.plugin.resourceStore?.list(kind).length ?? 0) + label(" 个", "") : "…";
						button.setButtonText(`${count} · ${this.resourceOpen === kind ? t("cancel") : t("resManage")}`);
					};
					draw();
					void this.plugin.whenDataReady().then(() => {
						if (button.buttonEl?.isConnected !== false) draw();
					}).catch(() => undefined);
					button.onClick(() => {
						this.resourceOpen = this.resourceOpen === kind ? null : kind;
						this.resourcePanelSeq += 1;
						this.renderSettings();
					});
				});
			}, desc);
			if (this.resourceOpen === kind) {
				custom(kind === "font" ? t("resManagerFontTitle") : t("resManagerImageTitle"),
					root => this.renderResourcePanel(root, kind));
			}
		};
		resourceRow("font", t("resFontName"), t("resFontDesc"));
		resourceRow("image", t("resImageName"), t("resImageDesc"));

		section("more", label("诊断与日志", "Diagnostics and log"));
		setting(t("diagLogName"), setting => {
			setting.addToggle(b => b.setValue(!!settings.debugLog).onChange(v => {
				settings.debugLog = v;
				void this.plugin.persistData();
				this.renderSettings();
			}));
		}, label("排查问题时再开启；关闭时不记录任何内容。", "Turn on only for troubleshooting; nothing is recorded while off."));
		setting(t("diagExportName"), setting => {
			setting.addButton(btn => btn.setButtonText(t("diagCopyLog")).onClick(async () => {
				if (debugLog.entryCount() === 0) {
					new Notice(t("diagNoLog"));
					return;
				}
				try {
					if (await writeClipboardText(debugLog.buildReport(), this.containerEl)) new Notice(t("diagLogCopied"));
					else new Notice(t("copyFailed"));
				} catch {
					new Notice(t("copyFailed"));
				}
			}));
			setting.addButton(btn => btn.setButtonText(t("diagSaveToVault")).onClick(async () => {
				if (debugLog.entryCount() === 0) {
					new Notice(t("diagNoLog"));
					return;
				}
				try {
					const savedPath = await this.saveReportToVault();
					new Notice(tf("diagLogSaved", { path: savedPath }));
				} catch {
					new Notice(t("diagLogSaveFailed"));
				}
			}));
			const confirmHost = setting.settingEl.createDiv({ cls: "unreader-row-confirm" });
			setting.addButton(btn => btn.setButtonText(t("diagClear")).onClick(() => {
				confirmHost.empty();
				inlineConfirm(confirmHost, {
					message: label("清空全部诊断日志？", "Clear all diagnostic entries?"),
					confirmText: t("diagClear"),
					destructive: true,
					onConfirm: () => {
						debugLog.clear();
						this.renderSettings();
					},
				});
			}));
		}, label("当前已记录 ", "Recorded entries: ") + debugLog.entryCount() + label(" 条。", "."));

		section("more", label("帮助与反馈", "Help and feedback"));
		custom(t("feedbackCardTitle"), root => this.renderFeedback(root));
		return items;
	}

	private renderLanguageSwitch(controlEl: HTMLElement): void {
		// 开关必须挂成 controlEl 的子节点。直接把类加在 controlEl 上会让 Obsidian 的
		// `.setting-item-control { flex: 1 1 auto; justify-content: flex-end }` 把带边框的
		// 开关整条撑满行宽：按钮被挤到最右，左边空出一大块。
		const container = controlEl.createDiv({ cls: "unreader-lang-switch" });
		const current: LangPref = normalizeLangPref(this.plugin.settings.language);
		const options: Array<[LangPref, string]> = [
			["auto", t("langAuto")],
			["zh", "中文"],
			["en", "English"],
		];
		for (const [value, text] of options) {
			const btn = container.createEl("button", {
				cls: `unreader-lang-btn${current === value ? " is-active" : ""}`,
				text,
				attr: { type: "button" },
			});
			btn.setAttribute("aria-pressed", String(current === value));
			btn.addEventListener("click", () => {
				if (current === value) return;
				void this.plugin.applyLanguage(value).then(() => this.renderSettings());
			});
		}
	}

	/** 落盘排除文件夹并让已打开的书架当场跟随（书架刷新但阅读位置不变）。 */
	private async saveBookshelfExclusions(next?: string[]): Promise<void> {
		if (next) {
			this.plugin.settings.bookshelfExcludedFolders = [
				...new Map(
					next
						.map(f => normalizeExcludedFolder(f))
						.filter(f => f !== "")
						.map(f => [excludedFolderKey(f), f] as const),
				).values(),
			];
		}
		await this.plugin.persistData();
		this.plugin.refreshBookshelfPanel();
		if (next) this.renderSettings();
	}

	private buttonId(): string {
		return `cb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
	}

	private async removeCustomButton(id: string): Promise<void> {
		this.plugin.settings.customButtons = (this.plugin.settings.customButtons ?? []).filter(b => b.id !== id);
		await this.plugin.persistData();
		this.plugin.refreshCustomButtons();
		if (this.editingButton?.originalId === id) this.editingButton = null;
		this.renderSettings();
	}

	private async reorderCustomButton(id: string, index: number): Promise<void> {
		const items = this.plugin.settings.customButtons ?? [];
		const from = items.findIndex(button => button.id === id);
		if (from < 0 || from === index || index < 0 || index >= items.length) return;
		items.splice(index, 0, ...items.splice(from, 1));
		await this.plugin.persistData();
		this.plugin.refreshCustomButtons();
		this.renderSettings();
	}

	private renderCustomButtonCard(setting: Setting, btn: CustomButton, index: number): void {
		const root = setting.settingEl;
		root.empty();
		root.addClass("unreader-cb-card");
		const grip = root.createSpan({ cls: "unreader-grip", attr: { draggable: "true" } });
		setIcon(grip, "grip-vertical");
		const mime = "application/x-unreader-button";
		grip.addEventListener("dragstart", e => e.dataTransfer?.setData(mime, btn.id));
		root.addEventListener("dragover", e => {
			if (e.dataTransfer?.types.includes(mime)) e.preventDefault();
		});
		root.addEventListener("drop", e => {
			const id = e.dataTransfer?.getData(mime);
			if (!id) return;
			e.preventDefault();
			void this.reorderCustomButton(id, index);
		});
		const edit = root.createEl("button", {
			cls: `unreader-edit-button${this.editingButton?.originalId === btn.id ? " is-editing" : ""}`,
			attr: { type: "button", title: btn.commandId },
		});
		setIcon(edit.createSpan(), btn.icon || "zap");
		edit.createSpan({ text: btn.label || btn.commandId });
		edit.addEventListener("click", () => {
			if (this.editingButton?.originalId === btn.id) {
				this.editingButton = null;
			} else {
				this.editingButton = {
					originalId: btn.id,
					target: index,
					draft: { ...btn, showInRail: btn.showInRail !== false, showInSelbar: btn.showInSelbar !== false },
				};
			}
			this.renderSettings();
		});
		this.renderPositionChips(root.createDiv({ cls: "unreader-cb-chips" }), btn, () => {
			void this.plugin.persistData();
			this.plugin.refreshCustomButtons();
		});
	}

	private renderPositionChips(
		host: HTMLElement,
		target: Pick<CustomButton, "showInRail" | "showInSelbar">,
		onChange?: () => void,
	): void {
		for (const key of ["showInRail", "showInSelbar"] as const) {
			const rail = key === "showInRail";
			const chip = host.createEl("button", {
				cls: "unreader-cb-chip",
				text: t(rail ? "cbChipRail" : "cbChipSelbar"),
				attr: { type: "button", title: t(rail ? "cbChipRailTip" : "cbChipSelbarTip") },
			});
			const sync = (): void => {
				chip.classList.toggle("is-on", target[key]);
				chip.setAttribute("aria-pressed", String(target[key]));
			};
			sync();
			chip.addEventListener("click", () => {
				target[key] = !target[key];
				sync();
				onChange?.();
			});
		}
	}

	private renderButtonEditor(root: HTMLElement): void {
		const state = this.editingButton;
		if (!state) return;
		const existing = state.originalId !== null;
		const buttons = this.plugin.settings.customButtons ?? [];
		const draft = state.draft;
		root.addClass("unreader-button-editor");
		const head = root.createDiv("unreader-editor-head");
		head.createDiv({ cls: "unreader-panel-title", text: existing ? label("编辑按钮", "Edit button") : label("添加按钮", "Add button") });

		const nameField = root.createDiv("unreader-editor-field");
		nameField.createDiv({ cls: "unreader-editor-label", text: t("cbFieldLabel") });
		const nameInput = nameField.createEl("input", {
			type: "text",
			cls: "unreader-editor-input",
			attr: { maxlength: "40", placeholder: t("customButtonLabelDesc") },
		});
		nameInput.value = draft.label;
		nameInput.addEventListener("input", () => { draft.label = nameInput.value; });

		const commandField = root.createDiv("unreader-editor-field");
		commandField.createDiv({ cls: "unreader-editor-label", text: t("cbCommandLabel") });
		const currentCommand = commandField.createDiv({ cls: "unreader-command-current" });
		const drawCurrentCommand = (): void => {
			currentCommand.empty();
			const picked = listAppCommands(this.app).find(command => command.id === draft.commandId);
			if (!draft.commandId) {
				currentCommand.createSpan({ text: label("尚未选择命令", "No command selected"), cls: "unreader-command-empty" });
				return;
			}
			currentCommand.createSpan({ text: picked?.name ?? draft.commandId, cls: "unreader-command-name" });
			currentCommand.createSpan({ text: draft.commandId, cls: "unreader-command-id" });
		};
		drawCurrentCommand();
		const commandSearch = commandField.createEl("input", {
			type: "search",
			cls: "unreader-command-query",
			attr: { placeholder: label("搜索命令名称或 ID", "Search command name or ID") },
		});
		const commandList = commandField.createDiv({ cls: "unreader-command-list" });
		const drawCommands = (): void => {
			commandList.empty();
			const query = commandSearch.value.trim().toLowerCase();
			const matches = bindableCommands(this.app, buttons, state.originalId)
				.filter(command => !query || command.name.toLowerCase().includes(query) || command.id.toLowerCase().includes(query));
			if (!matches.length) {
				commandList.createDiv({ cls: "unreader-command-empty", text: label("没有匹配的命令", "No matching commands") });
				return;
			}
			for (const command of matches.slice(0, 60)) {
				const option = commandList.createEl("button", {
					cls: `unreader-command-option${command.id === draft.commandId ? " is-active" : ""}`,
					attr: { type: "button", "aria-pressed": String(command.id === draft.commandId) },
				});
				option.createSpan({ text: command.name, cls: "unreader-command-option-name" });
				option.createSpan({ text: command.id, cls: "unreader-command-option-id" });
				option.addEventListener("click", () => {
					draft.commandId = command.id;
					if (!draft.label.trim()) {
						draft.label = command.name.slice(0, 40);
						nameInput.value = draft.label;
					}
					drawCurrentCommand();
					drawCommands();
				});
			}
			if (matches.length > 60) {
				commandList.createDiv({
					cls: "unreader-command-more",
					text: label("还有更多，继续输入可缩小范围", "More matches — keep typing to narrow"),
				});
			}
		};
		drawCommands();
		commandSearch.addEventListener("input", drawCommands);

		const iconField = root.createDiv("unreader-editor-field");
		iconField.createDiv({ cls: "unreader-editor-label", text: t("cbFieldIcon") });
		const iconRow = iconField.createDiv("unreader-icon-row");
		const iconInput = iconRow.createEl("input", {
			type: "text",
			cls: "unreader-editor-input",
			attr: { maxlength: "64", placeholder: label("图标名，如 star", "Icon name, e.g. star") },
		});
		iconInput.value = draft.icon;
		const preview = iconRow.createSpan({ cls: "unreader-icon-preview" });
		const iconSearch = iconField.createEl("input", {
			type: "search",
			cls: "unreader-icon-query",
			attr: { placeholder: label("搜索常用图标", "Search common icons"), "aria-label": label("搜索图标", "Find icon") },
		});
		const grid = iconField.createDiv("unreader-icon-grid");
		const selectIcon = (value: string): void => {
			draft.icon = value.trim() || "zap";
			preview.empty();
			setIcon(preview, draft.icon);
			for (const node of grid.querySelectorAll("button")) {
				node.setAttribute("aria-pressed", String(node.title === draft.icon));
			}
		};
		iconInput.addEventListener("input", () => selectIcon(iconInput.value));
		const drawIcons = (): void => {
			grid.empty();
			const query = iconSearch.value.trim().toLowerCase();
			for (const [id, zh] of Object.entries(ICON_CHOICES)) {
				if (query && !(id + zh).toLowerCase().includes(query)) continue;
				const button = grid.createEl("button", {
					cls: "clickable-icon",
					attr: { type: "button", title: id, "aria-label": label(zh, id) },
				});
				setIcon(button, id);
				button.addEventListener("click", () => {
					iconInput.value = id;
					selectIcon(id);
				});
			}
			selectIcon(draft.icon);
		};
		drawIcons();
		iconSearch.addEventListener("input", drawIcons);

		const showField = root.createDiv("unreader-editor-field");
		showField.createDiv({ cls: "unreader-editor-label", text: t("cbFieldShowIn") });
		this.renderPositionChips(showField.createDiv({ cls: "unreader-cb-chips" }), draft);

		const orderField = root.createDiv("unreader-editor-field");
		const orderRow = orderField.createDiv("unreader-editor-order");
		orderRow.createDiv({ cls: "unreader-editor-label", text: label("顺序", "Order") });
		const orderText = orderRow.createSpan({ cls: "unreader-editor-order-text" });
		const buttonsRow = orderRow.createDiv("unreader-editor-order-actions");
		const total = buttons.length + (existing ? 0 : 1);
		const syncOrder = (): void => {
			orderText.setText(`${state.target + 1} / ${Math.max(1, total)}`);
			upBtn.disabled = state.target <= 0;
			downBtn.disabled = state.target >= total - 1;
		};
		const upBtn = buttonsRow.createEl("button", {
			text: label("上移", "Up"),
			attr: { type: "button" },
		});
		const downBtn = buttonsRow.createEl("button", {
			text: label("下移", "Down"),
			attr: { type: "button" },
		});
		upBtn.addEventListener("click", () => {
			if (state.target <= 0) return;
			state.target -= 1;
			syncOrder();
		});
		downBtn.addEventListener("click", () => {
			if (state.target >= total - 1) return;
			state.target += 1;
			syncOrder();
		});
		syncOrder();

		const confirmHost = root.createDiv({ cls: "unreader-row-confirm" });
		const actions = root.createDiv({ cls: "unreader-editor-actions" });
		if (existing) {
			actions.createEl("button", {
				cls: "mod-warning",
				text: t("customButtonRemove"),
				attr: { type: "button" },
			}).addEventListener("click", () => {
				confirmHost.empty();
				inlineConfirm(confirmHost, {
					message: draft.label || draft.commandId,
					confirmText: t("customButtonRemove"),
					destructive: true,
					onConfirm: () => state.originalId ? this.removeCustomButton(state.originalId) : undefined,
				});
			});
		}
		actions.createEl("button", {
			text: label("复制", "Duplicate"),
			attr: { type: "button" },
		}).addEventListener("click", () => { void this.commitButtonEditor(true); });
		actions.createEl("button", {
			text: t("cancel"),
			attr: { type: "button" },
		}).addEventListener("click", () => {
			this.editingButton = null;
			this.renderSettings();
		});
		const save = actions.createEl("button", {
			cls: "mod-cta",
			text: label("保存", "Save"),
			attr: { type: "button" },
		});
		save.addEventListener("click", () => { void this.commitButtonEditor(false); });
	}

	private async commitButtonEditor(copy: boolean): Promise<void> {
		const state = this.editingButton;
		if (!state) return;
		const draft = state.draft;
		if (!draft.commandId) {
			new Notice(label("请先选择要绑定的命令", "Pick a command first"));
			return;
		}
		const command = listAppCommands(this.app).find(item => item.id === draft.commandId);
		const commandName = command?.name ?? draft.commandId;
		const next: CustomButton = {
			...draft,
			id: copy || !state.originalId ? this.buttonId() : state.originalId,
			label: (draft.label.trim() || commandName).slice(0, 40),
			icon: draft.icon.trim() || "zap",
		};
		if (copy && state.originalId) {
			next.label = ((draft.label.trim() || commandName).slice(0, 34) + label(" 副本", " copy")).slice(0, 40);
		}
		const items = this.plugin.settings.customButtons ?? (this.plugin.settings.customButtons = []);
		if (state.originalId && !copy) {
			const from = items.findIndex(button => button.id === state.originalId);
			if (from < 0) return;
			items.splice(from, 1);
		}
		const requestedTarget = copy && state.originalId ? state.target + 1 : state.target;
		const target = Math.max(0, Math.min(requestedTarget, items.length));
		items.splice(target, 0, next);
		await this.plugin.persistData();
		this.plugin.refreshCustomButtons();
		this.editingButton = null;
		this.renderSettings();
	}

	private renderFolderPicker(root: HTMLElement, mode: "excluded" | "data"): void {
		root.addClass("unreader-pref-picker");
		const head = root.createDiv("unreader-pref-picker-head");
		head.createDiv({
			cls: "unreader-panel-title",
			text: mode === "excluded" ? t("shelfExcludePick") : t("dataFolderPick"),
		});
		head.createEl("button", { text: t("cancel"), attr: { type: "button" } }).addEventListener("click", () => {
			this.folderPicker = null;
			this.renderSettings();
		});
		const search = root.createEl("input", {
			type: "search",
			cls: "unreader-picker-search",
			attr: { placeholder: label("搜索文件夹", "Search folders") },
		});
		const list = root.createDiv({ cls: "unreader-picker-list" });
		const choices: FolderChoice[] = [];
		try {
			const vault = this.app.vault;
			const folderRoot = vault.getRoot();
			const folders = vault.getAllLoadedFiles()
				.filter((item): item is TFolder => item instanceof TFolder && item !== folderRoot)
				.sort((a, b) => a.path.localeCompare(b.path));
			if (mode === "excluded") {
				const taken = new Set((this.plugin.settings.bookshelfExcludedFolders ?? []).map(excludedFolderKey));
				for (const folder of folders) {
					if (taken.has(excludedFolderKey(folder.path))) continue;
					choices.push({ path: folder.path, label: folder.path, search: folder.path });
				}
			} else {
				choices.push({
					path: null,
					label: tf("pickRootDefault", { path: `${DEFAULT_ROOT}/${DATA_DIR_NAME}` }),
					search: label("默认位置 default", "default"),
				});
				for (const folder of folders) {
					if (folder.path === UNREADER_ROOT || folder.path.startsWith(`${UNREADER_ROOT}/`)) continue;
					choices.push({
						path: normalizeDataFolder(folder.path),
						label: tf("pickRootTarget", {
							path: folder.path,
							to: dataRootOf(folder.path),
							data: DATA_DIR_NAME,
						}),
						search: folder.path,
					});
				}
			}
		} catch { /* 取不到目录时显示空状态 */ }
		const draw = (): void => {
			list.empty();
			const query = search.value.trim().toLowerCase();
			const matches = choices.filter(choice => !query || choice.search.toLowerCase().includes(query) || choice.label.toLowerCase().includes(query));
			if (!matches.length) {
				list.createDiv({
					cls: "unreader-picker-empty",
					text: label("没有可选的文件夹", "No folders available"),
				});
				return;
			}
			for (const choice of matches.slice(0, 80)) {
				const button = list.createEl("button", {
					cls: "unreader-picker-option",
					attr: { type: "button" },
				});
				button.createSpan({ text: choice.label });
				button.addEventListener("click", () => {
					if (mode === "excluded") {
						this.folderPicker = null;
						if (choice.path) void this.saveBookshelfExclusions([...(this.plugin.settings.bookshelfExcludedFolders ?? []), choice.path]);
					} else {
						this.folderPicker = null;
						this.renderSettings();
						void this.chooseDataFolder(choice.path);
					}
				});
			}
			if (matches.length > 80) {
				list.createDiv({
					cls: "unreader-command-more",
					text: label("还有更多，继续输入可缩小范围", "More matches — keep typing to narrow"),
				});
			}
		};
		draw();
		search.addEventListener("input", draw);
	}

	/** 切换数据落点：预检后在设置页内展开迁移预览，不再弹窗。 */
	private async chooseDataFolder(nextValue: string | null): Promise<void> {
		const current = normalizeDataFolder(this.plugin.settings.dataFolder);
		const next = normalizeDataFolder(nextValue);
		if (current === next) return;
		await this.plugin.whenDataReady();
		const plan = this.plugin.planDataFolder(next);
		if (plan.collisions.length) {
			const example = plan.collisions[0] ?? "";
			new Notice(tf("dataCollisionNotice", { count: plan.collisions.length, example }));
			return;
		}
		if (!plan.moves.length) {
			const result = await this.plugin.applyDataFolder(next, { migrate: true });
			this.renderSettings();
			new Notice(result.ok
				? tf("dataSetNoMigrate", { path: `${dataRootOf(next)}/${DATA_DIR_NAME}` })
				: result.error ?? t("dataSwitchFailed"));
			return;
		}
		this.migrationReview = { next, plan };
		this.folderPicker = null;
		this.renderSettings();
	}

	private renderMigrationReview(root: HTMLElement): void {
		const review = this.migrationReview;
		if (!review) return;
		const plan = review.plan;
		root.addClass("unreader-migration-review");
		root.createDiv({ cls: "unreader-panel-title", text: t("migrateModalTitle") });
		root.createDiv({
			cls: "unreader-panel-desc",
			text: tf("migrateModalLead", {
				count: plan.moves.length,
				from: plan.from,
				to: plan.to,
				data: DATA_DIR_NAME,
			}),
		});
		const bytes = plan.moves.reduce((sum, move) => {
			const file = this.app.vault.getAbstractFileByPath(move.from);
			return sum + (file instanceof TFile ? file.stat.size : 0);
		}, 0);
		root.createDiv({
			cls: "unreader-panel-meta",
			text: (bytes / 1048576).toFixed(2) + " MB · "
				+ label("书籍保留原位，不覆盖同名文件。", "Books stay put. Existing files will not be overwritten."),
		});
		const preview = plan.moves.slice(0, 12);
		if (preview.length) {
			const list = root.createEl("ul", { cls: "unreader-migration-list" });
			for (const move of preview) list.createEl("li", { text: move.from });
			if (plan.moves.length > preview.length) {
				list.createEl("li", { text: tf("migrateModalMore", { count: plan.moves.length - preview.length }) });
			}
		}
		const actions = root.createDiv({ cls: "unreader-migration-actions" });
		const cancel = actions.createEl("button", { text: t("cancel"), attr: { type: "button" } });
		const confirm = actions.createEl("button", {
			cls: "mod-cta",
			text: this.migrationBusy ? t("migrateInProgress") : t("migrateAndSwitch"),
			attr: { type: "button" },
		});
		cancel.disabled = this.migrationBusy;
		confirm.disabled = this.migrationBusy;
		cancel.addEventListener("click", () => {
			if (this.migrationBusy) return;
			this.migrationReview = null;
			this.renderSettings();
		});
		confirm.addEventListener("click", () => { void this.finishMigration(true); });

		const advanced = root.createEl("details", { cls: "unreader-migration-advanced" });
		advanced.createEl("summary", { text: label("高级选项", "Advanced") });
		advanced.createEl("p", {
			text: label("只切换目录会把已有数据留在旧位置。切换后可能看不到以前的进度和标注。", "Switching without moving leaves progress and notes behind."),
		});
		const switchHost = advanced.createDiv({ cls: "unreader-row-confirm" });
		const switchOnly = advanced.createEl("button", {
			text: t("migrateSwitchOnly"),
			attr: { type: "button" },
		});
		switchOnly.disabled = this.migrationBusy;
		switchOnly.addEventListener("click", () => {
			switchHost.empty();
			inlineConfirm(switchHost, {
				message: label("旧数据将留在原位置。", "Existing data will stay behind."),
				confirmText: t("migrateSwitchOnly"),
				destructive: true,
				onConfirm: () => this.finishMigration(false),
			});
		});
	}

	private async finishMigration(migrate: boolean): Promise<void> {
		const review = this.migrationReview;
		if (!review || this.migrationBusy) return;
		this.migrationBusy = true;
		this.renderSettings();
		const result = await this.plugin.applyDataFolder(review.next, { migrate });
		this.migrationBusy = false;
		if (!result.ok) {
			new Notice(result.error ?? (migrate ? t("dataMigrateFailed") : t("dataSwitchFailed")));
			this.renderSettings();
			return;
		}
		this.migrationReview = null;
		this.renderSettings();
		new Notice(migrate
			? tf("dataMigratedDone", {
				count: result.moved,
				path: `${dataRootOf(review.next)}/${DATA_DIR_NAME}`,
			})
			: tf("dataSetLeaveBehind", {
				path: `${dataRootOf(review.next)}/${DATA_DIR_NAME}`,
				count: review.plan.moves.length,
				from: review.plan.from,
			}));
	}

	private renderResourcePanel(root: HTMLElement, kind: SharedResourceKind): void {
		root.addClass("unreader-resource-panel-wrap");
		const panel = root.createDiv({ cls: "unreader-resource-panel" });
		panel.createDiv({
			cls: "unreader-panel-desc",
			text: label("资源随库同步；停用会保留文件，删除会清除引用。", "Resources sync with the vault. Disabling keeps files; deleting clears references."),
		});
		const listHost = panel.createDiv({ cls: "unreader-resource-list" });
		listHost.createDiv({ cls: "unreader-resource-empty", text: label("正在读取…", "Loading…") });
		const seq = ++this.resourcePanelSeq;
		void (async (): Promise<void> => {
			let resources: ManagedResource[];
			try {
				const loader = (this.plugin as unknown as {
					listManagedResources?: (kind: SharedResourceKind) => Promise<ManagedResource[]>;
				}).listManagedResources;
				resources = typeof loader === "function"
					? await loader.call(this.plugin, kind)
					: (this.plugin.resourceStore?.list(kind) ?? []).map(resource => ({ ...resource, usedBy: 0 }));
			} catch {
				if (seq !== this.resourcePanelSeq || this.resourceOpen !== kind) return;
				listHost.empty();
				listHost.createDiv({ cls: "unreader-resource-empty", text: label("读取资源失败，请重试", "Could not load resources. Try again.") });
				return;
			}
			if (seq !== this.resourcePanelSeq || this.resourceOpen !== kind) return;
			listHost.empty();
			if (!resources.length) {
				listHost.createDiv({
					cls: "unreader-resource-empty",
					text: kind === "font" ? t("resManagerEmptyFonts") : t("resManagerEmptyImages"),
				});
				return;
			}
			for (const resource of resources) this.renderResourceRow(listHost, kind, resource);
		})();
	}

	private renderResourceRow(host: HTMLElement, kind: SharedResourceKind, resource: ManagedResource): void {
		const row = host.createDiv({ cls: `unreader-resource-row${resource.enabled ? "" : " is-disabled"}` });
		if (kind === "image") {
			const thumb = row.createDiv({ cls: "unreader-resource-thumb" });
			const url = this.plugin.resourceStore?.resolve(resource.id) ?? "";
			if (url) thumb.createEl("img", { attr: { src: url, alt: resource.name, loading: "lazy", decoding: "async" } });
			else thumb.createSpan({ text: label("图片", "Image") });
		}
		const info = row.createDiv({ cls: "unreader-resource-info" });
		info.createDiv({ cls: "unreader-resource-name", text: resource.name });
		info.createDiv({
			cls: "unreader-resource-meta",
			text: resource.path + (resource.usedBy ? tf("resManagerReferenceCount", { count: resource.usedBy }) : ""),
		});
		const actions = row.createDiv({ cls: "unreader-resource-actions" });
		const toggleLabel = actions.createEl("label", { cls: "unreader-resource-toggle" });
		const toggle = toggleLabel.createEl("input", { type: "checkbox" });
		toggle.checked = resource.enabled;
		toggleLabel.createSpan({ text: resource.enabled ? t("resManagerKeep") : t("resManagerRemoved") });
		toggle.addEventListener("change", () => {
			void (async (): Promise<void> => {
				toggle.disabled = true;
				try {
					await this.plugin.setManagedResourceEnabled(kind, resource.id, toggle.checked);
					this.renderSettings();
				} catch {
					toggle.checked = !toggle.checked;
					toggle.disabled = false;
					new Notice(label("操作失败，请重试", "Something went wrong. Try again."));
				}
			})();
		});
		const deleteButton = actions.createEl("button", {
			text: t("resManagerDelete"),
			attr: { type: "button", title: t("resManagerDeleteTitle") },
		});
		const remove = async (): Promise<void> => {
			const ok = await this.plugin.removeManagedResource(kind, resource.id);
			if (!ok) {
				deleteButton.disabled = false;
				return;
			}
			new Notice(tf("resDeleted", { name: resource.name }));
			this.renderSettings();
		};
		deleteButton.addEventListener("click", () => {
			if (resource.usedBy > 0) {
				actions.empty();
				inlineConfirm(actions, {
					message: tf("resDeleteConfirmBody", { name: resource.name, count: resource.usedBy }),
					confirmText: t("resManagerDelete"),
					destructive: true,
					onConfirm: remove,
					onCancel: () => this.renderSettings(),
				});
				return;
			}
			deleteButton.disabled = true;
			void remove();
		});
	}

	private renderFeedback(root: HTMLElement): void {
		root.addClass("unreader-feedback-block");
		root.createEl("p", {
			text: t("feedbackCardDesc"),
			cls: "unreader-feedback-intro",
		});
		const feedback = root.createDiv("unreader-feedback");
		const qqItem = feedback.createDiv("unreader-feedback-item");
		qqItem.createEl("img", {
			cls: "unreader-feedback-qr",
			attr: { src: qqChannelQr, alt: t("feedbackQrAlt") },
		});
		const qqBody = qqItem.createDiv("unreader-feedback-body");
		qqBody.createDiv({ text: t("feedbackQQTitle"), cls: "unreader-feedback-title" });
		qqBody.createDiv({ text: t("feedbackQQDesc"), cls: "unreader-feedback-desc" });
		const qqBtn = qqBody.createEl("a", {
			text: t("feedbackQQJoin"),
			cls: "unreader-feedback-link",
			attr: { href: QQ_CHANNEL_URL, rel: "noopener", target: "_blank" },
		});
		qqBtn.addEventListener("click", e => {
			e.preventDefault();
			openExternalLink(QQ_CHANNEL_URL);
		});

		const mail = feedback.createDiv("unreader-feedback-row");
		mail.createDiv({ text: t("feedbackMailLabel"), cls: "unreader-feedback-label" });
		const mailLink = mail.createEl("a", {
			text: FEEDBACK_EMAIL,
			cls: "unreader-feedback-link",
			attr: { href: `mailto:${FEEDBACK_EMAIL}` },
		});
		mailLink.addEventListener("click", e => {
			e.preventDefault();
			openExternalLink(`mailto:${FEEDBACK_EMAIL}`);
		});

		const bili = feedback.createDiv("unreader-feedback-row");
		bili.createDiv({ text: t("feedbackBiliLabel"), cls: "unreader-feedback-label" });
		const biliLink = bili.createEl("a", {
			text: "Space.bilibili.com/1640219370",
			cls: "unreader-feedback-link",
			attr: { href: BILIBILI_URL, rel: "noopener", target: "_blank" },
		});
		biliLink.addEventListener("click", e => {
			e.preventDefault();
			openExternalLink(BILIBILI_URL);
		});
		const version = this.plugin.manifest?.version;
		if (version) {
			root.createDiv({ cls: "unreader-settings-version", text: "UNreader " + version });
		}
	}

	private saveReportToVault(): Promise<string> {
		return saveDebugReportToVault(this.app);
	}
}

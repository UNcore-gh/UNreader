import { Notice, Setting } from "obsidian";
import type UNreaderPlugin from "../main";
import { feedLimits, feedValue } from "../core/feedLimits";
import { getLang, t } from "../core/i18n";

export const label = (zh: string, en: string): string => getLang() === "zh" ? zh : en;

export interface InlineConfirmOptions {
	message: string
	confirmText: string
	cancelText?: string
	destructive?: boolean
	onConfirm: () => void | Promise<void>
	onCancel?: () => void
}

/** 页内确认条：替换原来的二级弹窗；失败时保留按钮供重试。 */
export function inlineConfirm(host: HTMLElement, options: InlineConfirmOptions): HTMLElement {
	const box = host.createDiv({
		cls: "unreader-inline-confirm",
		attr: { role: "group", "aria-label": options.message },
	});
	box.createDiv({ cls: "unreader-inline-confirm-text", text: options.message });
	const actions = box.createDiv("unreader-inline-confirm-actions");
	const cancel = actions.createEl("button", {
		text: options.cancelText ?? label("取消", "Cancel"),
		attr: { type: "button" },
	});
	const confirm = actions.createEl("button", {
		cls: options.destructive ? "mod-warning" : "mod-cta",
		text: options.confirmText,
		attr: { type: "button" },
	});
	let busy = false;
	cancel.addEventListener("click", () => {
		if (busy) return;
		box.remove();
		options.onCancel?.();
	});
	confirm.addEventListener("click", () => {
		void (async (): Promise<void> => {
			if (busy) return;
			busy = true;
			cancel.disabled = true;
			confirm.disabled = true;
			try {
				await options.onConfirm();
				box.remove();
			} catch {
				busy = false;
				cancel.disabled = false;
				confirm.disabled = false;
				new Notice(label("操作失败，请重试", "Something went wrong. Try again."));
			}
		})();
	});
	return box;
}

/** 本库离线缓存占用与清理：确认在缓存行内展开，不再弹窗。 */
export function usageRow(plugin: UNreaderPlugin, root: HTMLElement): void {
	const store = plugin.feedMediaStore;
	if (!store) return;
	const size = (bytes: number): string => bytes > 0 && bytes < 104858 ? "<0.1 MB" : (bytes / 1048576).toFixed(1) + " MB";

	const draw = async (): Promise<void> => {
		root.empty();
		root.addClass("unreader-cache-usage");
		let sizes: { image: number; media: number; legacy: number };
		try {
			sizes = await store.usage();
		} catch {
			root.createDiv({
				cls: "unreader-cache-usage-empty",
				text: label("无法读取本机缓存，请稍后重试", "Cannot read this device’s cache. Try again later."),
			});
			return;
		}
		root.createDiv({
			cls: "unreader-cache-usage-summary",
			text: label("本库在此设备已使用 ", "This vault on this device · ") + size(sizes.image + sizes.media),
		});
		for (const key of ["image", "media", "legacy"] as const) {
			const old = key === "legacy";
			if (old && !sizes.legacy) continue;
			const name = old
				? label("旧版共享缓存", "Legacy shared cache")
				: key === "media" ? label("播客下载", "Podcast downloads") : label("图片缓存", "Cached images");
			const clear = label("清理", "Clear");
			const row = root.createDiv({ cls: "unreader-cache-usage-row" });
			const copy = row.createDiv({ cls: "unreader-cache-usage-copy" });
			copy.createDiv({ cls: "unreader-cache-usage-name", text: name });
			copy.createDiv({ cls: "unreader-cache-usage-size", text: size(sizes[key]) });
			const button = row.createEl("button", { text: clear, attr: { type: "button" } });
			button.disabled = !sizes[key];
			button.addEventListener("click", () => {
				const message = old
					? label("旧版无法区分所属库，会清除本机所有库的旧图片和播客下载。", "This removes legacy images and podcasts shared across vaults on this device.")
					: label("只清理本库的" + name + "，离线时将无法访问。", "Only these files in this vault will be removed. Offline access will be lost.");
				row.empty();
				row.addClass("is-confirming");
				inlineConfirm(row, {
					message,
					confirmText: label("确认清理", "Clear"),
					destructive: true,
					onConfirm: async () => {
						await store.clear(key);
						plugin.refreshFeedsPanels();
						await draw();
					},
					onCancel: () => { void draw(); },
				});
			});
		}
	};
	void draw();
}

export function limitRow(plugin: UNreaderPlugin, setting: Setting, key: keyof typeof feedLimits): void {
	const { min, max } = feedLimits[key];
	const feeds = plugin.settings.feeds;
	const container = setting.controlEl;
	setting.settingEl.addClass("unreader-limit");
	const slider = container.createEl("input", { type: "range" });
	const input = container.createEl("input", { type: "number", attr: { inputmode: "numeric" } });
	const unit = key === "entryLimit" ? label("篇", "articles") : "MB";
	container.createSpan({ text: unit });
	const confirmHost = setting.settingEl.createDiv({ cls: "unreader-limit-confirm" });
	const show = (n: number): void => { slider.value = input.value = String(n); };
	const clearConfirm = (): void => { confirmHost.empty(); };
	for (const element of [slider, input]) {
		element.min = String(min);
		element.max = String(max);
		element.step = "1";
		element.setAttribute("aria-label", setting.nameEl.textContent + " · " + unit);
		element.addEventListener("change", () => {
			const value = element.valueAsNumber;
			const next = Number.isFinite(value) && value >= min && value <= max && Number.isInteger(value) ? feedValue(key, value) : feeds[key];
			if (next === feeds[key]) {
				show(feeds[key]);
				if (value !== next) new Notice(label("请输入整数 ", "Enter a whole number ") + min + "–" + max);
				return;
			}
			if (next < feeds[key]) {
				show(feeds[key]);
				clearConfirm();
				inlineConfirm(confirmHost, {
					message: label("降低上限至 ", "Reduce limit to ") + next + " " + unit + " · "
						+ (key === "entryLimit" ? t("feedEntryLimitDesc") : label("下次缓存时可能清理较早的离线文件。", "Older offline files may be removed on the next download.")),
					confirmText: label("确认", "Confirm"),
					destructive: true,
					onConfirm: async () => {
						feeds[key] = next;
						show(next);
						await plugin.persistData();
						clearConfirm();
					},
					onCancel: () => show(feeds[key]),
				});
				return;
			}
			clearConfirm();
			feeds[key] = next;
			show(next);
			void plugin.persistData();
		});
	}
	slider.addEventListener("input", () => { input.value = slider.value; });
	show(feeds[key]);
}

export const ICON_CHOICES: Record<string, string> = {
	zap: "闪电", star: "星标收藏", languages: "翻译语言", "book-open": "阅读书籍", bookmark: "书签",
	highlighter: "高亮", pencil: "笔记编辑", "message-square": "评论对话", bot: "助手", sparkles: "智能",
	copy: "复制", link: "链接", send: "发送", search: "搜索", heart: "喜欢", tag: "标签", pin: "置顶",
	check: "完成", "list-todo": "任务", "file-text": "文档", folder: "文件夹", image: "图片", mic: "语音",
	"volume-2": "朗读", headphones: "耳机", globe: "网页", share: "分享", plus: "添加", clock: "时间",
	moon: "夜间", sun: "白天", settings: "设置", bold: "加粗", italic: "斜体", quote: "引用", code: "代码",
};

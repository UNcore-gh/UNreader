import { setIcon } from "obsidian";
import type { SideNav } from "./sideNav";

/**
 * 阅读器按钮轨的共享 descriptor。
 *
 * `SideNav` 仍负责容器、定位、收边、钉住与自定义按钮；这里只收口“有哪些动作、
 * 按什么顺序出现、各自的基础图标/文案/分组”。各阅读宿主只实现能力回调
 * （搜索、书签、返回、设置……），不再自己拼一套 PDF/书/Markdown 按钮。
 */
export type ReaderRailActionId =
	| "back"
	| "toc"
	| "search"
	| "sidebar"
	| "annotations"
	| "bookmark"
	| "notePin"
	| "shot"
	| "appearance"
	| "ai"
	| "immersion"
	| "settings";

interface ReaderRailDescriptor {
	id: ReaderRailActionId
	icon: string
	fallbackIcon: string
	label: string
	group: number
	scope?: "doc" | "book" | "html"
}

export const READER_RAIL_ORDER: readonly ReaderRailDescriptor[] = [
	{ id: "back", icon: "undo-2", fallbackIcon: "undo-2", label: "回到之前阅读", group: 0 },
	{ id: "toc", icon: "list", fallbackIcon: "list", label: "打开目录", group: 1, scope: "doc" },
	{ id: "search", icon: "search", fallbackIcon: "search", label: "搜索正文与批注", group: 1, scope: "doc" },
	{ id: "sidebar", icon: "panel-left", fallbackIcon: "panel-left", label: "显示内容列表", group: 2 },
	{ id: "annotations", icon: "highlighter", fallbackIcon: "highlighter", label: "显示当前内容的标注列表", group: 2, scope: "doc" },
	{ id: "bookmark", icon: "bookmark", fallbackIcon: "bookmark", label: "添加阅读位置书签", group: 2, scope: "book" },
	{ id: "notePin", icon: "pin", fallbackIcon: "pin", label: "置顶当前笔记", group: 2 },
	{ id: "shot", icon: "scan", fallbackIcon: "scan", label: "框选截图（可批注）", group: 2 },
	{ id: "appearance", icon: "sliders-horizontal", fallbackIcon: "sliders-horizontal", label: "打开阅读外观", group: 3, scope: "doc" },
	{ id: "ai", icon: "sparkles", fallbackIcon: "bot", label: "打开 AI 助手", group: 3 },
	{ id: "immersion", icon: "maximize-2", fallbackIcon: "maximize-2", label: "进入全沉浸", group: 3, scope: "doc" },
	{ id: "settings", icon: "settings", fallbackIcon: "settings", label: "打开 UNreader 设置", group: 4 },
];

export interface ReaderRailActionState {
	label?: string
	title?: string
	icon?: string
	active?: boolean
	disabled?: boolean
	hidden?: boolean
	pressed?: boolean | null
}

export interface ReaderRailActionHandler {
	run: () => void
	state?: () => ReaderRailActionState
}

export type ReaderRailHandlers = Partial<Record<ReaderRailActionId, ReaderRailActionHandler>>;

function paintIcon(button: HTMLElement, icon: string, fallback: string): void {
	button.empty();
	const name = icon || fallback;
	setIcon(button, name);
	if (!button.querySelector("svg")) setIcon(button, fallback);
	button.setAttribute("data-icon", name);
}

/** 把动作能力映射到已经存在的统一按钮轨；不创建任何专用 DOM/CSS。 */
export class ReaderRailController {
	private readonly handles = new Map<ReaderRailActionId, HTMLElement>();
	private handlers: ReaderRailHandlers = {};
	private mounted = false;

	constructor(private readonly nav: SideNav) {}

	mount(handlers: ReaderRailHandlers): void {
		if (this.mounted) return;
		this.mounted = true;
		this.handlers = handlers;
		let previousGroup = -1;
		for (const descriptor of READER_RAIL_ORDER) {
			const handler = handlers[descriptor.id];
			if (!handler) continue;
			if (descriptor.id === "back") {
				this.handles.set("back", this.nav.backEl);
				this.nav.setBackHandler(handler.run);
				continue;
			}
			if (previousGroup >= 0 && descriptor.group !== previousGroup) this.nav.addSeparator();
			previousGroup = descriptor.group;
			const button = this.nav.addIconButton(
				descriptor.icon,
				descriptor.label,
				() => handler.run(),
			);
			if (descriptor.scope === "doc") button.addClass("is-doc-only-control");
			else if (descriptor.scope === "book") button.addClass("is-book-only-control");
			else if (descriptor.scope === "html") button.addClass("is-html-only-control");
			this.handles.set(descriptor.id, button);
			if (descriptor.id === "toc") this.nav.setTocTrigger(button);
		}
		this.sync();
	}

	get(id: ReaderRailActionId): HTMLElement | null {
		return this.handles.get(id) ?? null;
	}

	sync(): void {
		for (const descriptor of READER_RAIL_ORDER) {
			const button = this.handles.get(descriptor.id);
			const handler = this.handlers[descriptor.id];
			if (!button || !handler) continue;
			const state = handler.state?.() ?? {};
			const label = state.label ?? descriptor.label;
			const title = state.title ?? label;
			paintIcon(button, state.icon ?? descriptor.icon, descriptor.fallbackIcon);
			button.setAttribute("aria-label", label);
			button.setAttribute("title", title);
			button.toggleClass("is-active", !!state.active);
			button.toggleClass("is-disabled", !!state.disabled);
			button.toggleClass("is-hidden", !!state.hidden);
			button.setAttribute("aria-disabled", state.disabled ? "true" : "false");
			if (state.pressed === null || state.pressed === undefined) button.removeAttribute("aria-pressed");
			else button.setAttribute("aria-pressed", String(state.pressed));
			if (state.disabled) button.setAttribute("tabindex", "-1");
			else button.setAttribute("tabindex", "0");
		}
		if ("back" in this.handlers) {
			const state = this.handlers.back?.state?.() ?? {};
			this.nav.setBackEnabled(!state.disabled);
			const back = this.nav.backEl;
			if (state.label) {
				back.setAttribute("aria-label", state.label);
				back.setAttribute("title", state.title ?? state.label);
			}
		}
	}
}

import { bindSelectionAction, createSelectionIcon } from "./selectionAction";
import { openFloatingPanel, closeFloatingPanel } from "./floatingPanel";
import { placeGrowingPopover, setMeasuredStyle, watchGrowingPopover } from "./growingPopover";
import type { MobileSelectionInteractionController } from "./mobileSelectionInteraction";
import { AI_ICON_NAME } from "./aiIcon";
import { Platform, setIcon } from "obsidian";
import { HIGHLIGHT_COLORS, highlightColorOf } from "../types";
import type { AiToolEntry } from "../types";
import * as debugLog from "../core/debugLog";
import {
	occlusionCeiling,
	placeAnchoredCapsule,
	placeAnchoredPanel,
	placeFloating,
	type Bounds,
} from "./floatingPlacement";
import {
	hardBottomEdge,
	keyboardBandOverlapTop,
	nativeBarOverlapTop,
	subscribeKeyboardGeometry,
	usableBottom,
} from "./keyboardInset";
import { recordSelectionDiag } from "./selectionDiag";

/**
 * 「实测遮挡 → 抬高重排」的**阴性对照**开关（生产恒 false）。
 *
 * 关掉后浮层只按几何模型落位、不再用 `elementFromPoint` 复核 —— 于是
 * 「Obsidian 快速编辑栏迟到入场（无任何事件）把工具条压住」那一档会重新变红。
 * 只有 `test:md-kb` 会设这个键（`?break=avoid`）。
 */
function avoidOcclusionEnabled(): boolean {
	try {
		return (globalThis as unknown as Record<string, unknown>).__UR_BREAK_AVOID !== true;
	} catch {
		return true;
	}
}

/**
 * 「压字避让」的**阴性对照**开关（生产恒 false）。
 *
 * 关掉后工具条恢复 2026-11-06 之前的行为：只按 `bounds` 贴底/居中，**完全不看选区矩形**
 * —— 于是「选中屏幕下方的字、工具条正好压在上面、想拖选区手柄却点到条上」那一档重新变红。
 * 探针用 `?break=seloverlap` 注回旧行为。
 */
function selectionOverlapEnabled(): boolean {
	try {
		return (globalThis as unknown as Record<string, unknown>).__UR_BREAK_SEL_OVERLAP !== true;
	} catch {
		return true;
	}
}

/** 「叉号连带清选区」的阴性对照开关。
 *
 *  `test:md-selection` 的 `?break=sticky-bar` 要复现旧版「清选区后 pointerup
 *  又把工具条弹回来」；如果叉号仍执行今天的新逻辑（主动清选区），旧开关就
 *  无法制造原文中的故障，整组阴性断言会变成假绿。生产恒为关闭。 */
function dismissClearsSelectionEnabled(): boolean {
	try {
		return (globalThis as unknown as Record<string, unknown>).__UR_BREAK_STICKY_BAR !== true;
	} catch {
		return true;
	}
}

/**
 * 「横向滑动提示」的**阴性对照**开关（生产恒 false，只有 `test:selbar-fit` 会设）。
 * 关掉后右缘不再渐隐 —— 用来证明「has-more-right 只在真有余量时出现」这条断言自己承重。
 */
function scrollHintEnabled(): boolean {
	try {
		return (globalThis as unknown as Record<string, unknown>).__UR_BREAK_SCROLL_HINT !== true;
	} catch {
		return true;
	}
}

export function isPhoneSheet(doc: Document): boolean {
	const configured = (Platform as unknown as { isPhone?: boolean }).isPhone;
	const mobile = Platform.isMobile || doc.body?.classList.contains("is-mobile");
	return configured === true
		|| doc.body?.classList.contains("is-phone")
		|| (mobile && (doc.defaultView?.innerWidth ?? 0) <= 500);
}

export function keyboardOpen(doc: Document): boolean {
	if (doc.body?.classList.contains("keyboard-shown")) return true;
	try {
		const raw = doc.defaultView?.getComputedStyle(doc.documentElement).getPropertyValue("--keyboard-height").trim();
		const height = raw ? Number.parseFloat(raw) : 0;
		return Number.isFinite(height) && height > 40;
	} catch {
		return false;
	}
}

export function localAnchor(anchor: DOMRect | null, host: HTMLElement | null): DOMRect | null {
	if (!anchor || !host) return anchor;
	const rect = host.getBoundingClientRect();
	return new DOMRect(
		anchor.left - rect.left,
		anchor.top - rect.top,
		anchor.width,
		anchor.height,
	);
}

/** 手机 sheet 跟随宿主真实可用底边（键盘 / 原生栏之上），不依赖调用方传来的 stage 高度。 */
export function phoneSheetBounds(host: HTMLElement | null, fallback: Bounds): Bounds {
	if (!host) return fallback;
	const rect = host.getBoundingClientRect();
	const bottom = usableBottom(host);
	const width = rect.width || fallback.width;
	const height = Math.max(0, bottom - rect.top);
	return { left: fallback.left ?? 0, top: fallback.top ?? 0, width, height };
}

// 手机批注按实际换行增长，最多六行。键盘动画只更新上限，不反复清零输入高度。
const commentSizes = new WeakMap<HTMLTextAreaElement, { text: string; width: number; height: number }>();

export function bindCommentGrowth(input: HTMLTextAreaElement, refresh: () => void): void {
	let pending = false;
	input.addEventListener("input", () => {
		if (pending || !input.closest(".is-comment-open.is-phone-sheet")) return;
		pending = true;
		(input.ownerDocument.defaultView ?? window).requestAnimationFrame(() => {
			pending = false;
			if (input.isConnected && input.closest(".is-comment-open.is-phone-sheet")) refresh();
		});
	});
}

export function fitCommentPanel(panel: HTMLElement, input: HTMLTextAreaElement, available: number): void {
	if (!panel.hasClass("is-phone-sheet")) {
		input.style.removeProperty("height");
		const height = Math.max(44, Math.min(200, Math.floor(available - 60)));
		input.style.minHeight = Math.min(96, height) + "px";
		input.style.maxHeight = height + "px";
		return;
	}
	input.style.removeProperty("min-height");
	const width = input.clientWidth;
	const text = input.value;
	let size = commentSizes.get(input);
	const scrollTop = input.scrollTop;
	if (!size || text !== size.text || width !== size.width) {
		// 临时归零才能量到删字后的自然高度，测量后立即恢复。
		setMeasuredStyle(input, "height", "0px");
		size = { text, width, height: Math.min(148, Math.max(36, input.scrollHeight)) };
		commentSizes.set(input, size);
	}
	const bottom = parseFloat((panel.ownerDocument.defaultView ?? window).getComputedStyle(panel).paddingBottom) || 0;
	const space = Math.max(0, available - bottom);
	const chrome = 48 + 6 + 12; // 按钮行、输入区上方间隔、键盘上方留白。
	const limit = Math.min(space, Math.max(chrome + 36, Math.floor(space / 2)));
	const maxHeight = Math.max(0, Math.min(148, limit - chrome)) + "px";
	const height = size.height + "px";
	if (input.style.maxHeight !== maxHeight) input.style.maxHeight = maxHeight;
	if (input.style.height !== height) input.style.height = height;
	if (scrollTop && input.scrollTop !== scrollTop) input.scrollTop = scrollTop;
}

// 两个批注入口共用一条左栏。旧入口迟到的 hide 不能清除新入口的让位。
const dockedSheets = new WeakMap<HTMLElement, HTMLElement>();

export function syncPhoneSheetRail(railHost: HTMLElement | null, sheet: HTMLElement, top: number | null): void {
	const rail = railHost?.closest<HTMLElement>(".unreader-actions");
	if (!rail) return;
	if (top == null) {
		if (dockedSheets.get(rail) !== sheet) return;
		dockedSheets.delete(rail);
		rail.classList.remove("is-sheet-docked");
		rail.style.removeProperty("--ur-sheet-inset");
		return;
	}
	// 批注 top 相对正文，固定定位的工具栏相对 leaf，PDF 则相对自己的 rails。
	// 直接用排版后的顶边，避开弹出动画的缩放以及键盘、按钮栏重复计高。
	const host = rail.closest(".unreader-pdf-rails, .workspace-leaf") ?? rail.parentElement;
	const parent = sheet.parentElement;
	if (!host || !parent) return;
	const inset = host.getBoundingClientRect().bottom - parent.getBoundingClientRect().top - top;
	const value = Math.max(0, Math.ceil(inset)) + "px";
	dockedSheets.set(rail, sheet);
	if (rail.style.getPropertyValue("--ur-sheet-inset") !== value) rail.style.setProperty("--ur-sheet-inset", value);
	rail.classList.add("is-sheet-docked");
}

function rangeViewportRect(range: Range): DOMRect | null {
	try {
		const doc = range.startContainer.ownerDocument;
		const frame = doc?.defaultView?.frameElement as HTMLElement | null;
		const fr = frame?.getBoundingClientRect();
		const offsetLeft = fr?.left ?? 0;
		const offsetTop = fr?.top ?? 0;
		const rects = range.getClientRects();
		for (let i = 0; i < rects.length; i += 1) {
			const rect = rects[i];
			if (!rect || rect.width < 1 || rect.height < 1) continue;
			if (![rect.left, rect.top, rect.right, rect.bottom].every(Number.isFinite)) continue;
			return new DOMRect(
				rect.left + offsetLeft,
				rect.top + offsetTop,
				rect.width,
				rect.height,
			);
		}
	} catch {
		// 选区所在 frame 已卸载。
	}
	return null;
}

/**
 * 横滑带的「还能往右滑」提示：有余量时给右缘加渐隐（`.has-more-right`，样式见 styles.css），
 * 滑到底或本就装得下时摘掉。工具条与高亮气泡共用 —— 两处的横滑带是同一套 DOM/CSS。
 */
export function syncRowScrollHint(scrollEl: HTMLElement | null | undefined): void {
	if (!scrollEl) return;
	const more = scrollHintEnabled() && scrollEl.scrollWidth - scrollEl.clientWidth - scrollEl.scrollLeft > 1;
	scrollEl.toggleClass("has-more-right", more);
}

/**
 * 「隐藏测量」的**阴性对照**开关（生产恒 false）。
 *
 * `is-measuring` 的作用是「先量后显」—— 首次落位前工具条还没有 `left/top`，
 * 不藏起来会在默认位置闪一帧。但它的代价是 `visibility:hidden`，而 CSS 把
 * `.is-measuring` 排在 `.is-visible` **之后**（必然压住）且基础规则带着
 * `visibility 110ms` 的 transition ⇒ **每次重排都会走一遍 110ms 的淡出/淡入**。
 *
 * 键盘收敛窗口内有三个源同时在推食用 `reposition()`：
 * `subscribeKeyboardGeometry` 的 8 记收敛阶梯 + 250ms 原生栏指纹轮询 + 最多 4 轮
 * `avoidOcclusion` —— 几百毫秒里重排几十次，用户看到的就是
 * 「工具栏会闪烁好一会儿，才会显示稳定」（2026-10-12 用户逐字报障）。
 *
 * 正解：`is-measuring` **只在首次落位**用（位置已摆好后再量就无需隐藏），
 * 与 `TranslationCard.reposition()` 同一份口径。本开关注回「每次都藏」，
 * 供 `test:md-kb` 的 M 档证明「不闪烁」这条断言自己承重（`?break=measure-all`）。
 */
function measureAllBreaks(): boolean {
	try {
		return (globalThis as unknown as Record<string, unknown>).__UR_BREAK_MEASURE_ALL === true;
	} catch {
		return false;
	}
}

/**
 * 「贴底重合」的**阴性对照**开关（生产恒 false）。
 *
 * 关掉后浮层即便正贴着官方快速编辑栏，也照旧留 `placeFloating` 的 8px 呼吸位
 * ⇒ 「官方栏的上边框与工具条的下边框之间恒有 8px 缝」（用户 2026-10-13 逐字报障的
 * 症状③）。只有 `test:md-kb` 的 S 档会设这个键（`?break=snap`），用来证明
 * 「重合」这条断言自己承重，而不是搭别的机制（比如实测避让那趟 0 间隙）的便车。
 */
function snapBottomBreak(): boolean {
	try {
		return (globalThis as unknown as Record<string, unknown>).__UR_BREAK_SNAP === true;
	} catch {
		return false;
	}
}

export interface SelectionSnapshot {
	doc: Document
	text: string
}

export interface SelectionActions {
	onDismissSelection?: () => void
	onCopy: (text: string) => void
	onHighlight: (colorName: string) => void
	onComment: (text: string, comment: string, colorName: string) => void
	/** 选区翻译（M2）：readerView 负责检测 UNagent、开译文卡片；不可用时给出指引 */
	onTranslate: (text: string) => void
	/** 统一 AI 入口名单里点中某项：按 id 转给 AI 面板运行（官方与自定义工具同一条路）。
	 *  `text` = 点击那一刻工具条缓存的选中文字：iPad 触摸点按后活选区会被系统收走，
	 *  必须由这里把文本直接递到面板，不能等面板回头再读 `getSelection()`。 */
	onRunAiTool?: (id: string, text: string) => void
}

/** 划词工具栏与高亮气泡**共用**的「统一 AI 入口」（2026-09-29 用户要求两种工具条
 *  完全一致、共用一套代码）：一枚按钮 + 悬浮/点按展开的工具名单。名单内容、开合
 *  两通道与定位数学只有这一份实现，挂在哪个工具条上行为都一样。
 *  `host` = 工具条容器（定位名单时取它的父级作可用区）；`onRun` = 名单项点中回调。 */
export class SelbarAiMenu {
	readonly el: HTMLElement;
	private readonly host: HTMLElement;
	private readonly onRun: (id: string) => void;
	private readonly beforeAction: (() => void) | null;
	private entryBtn: HTMLElement | null = null;
	private menuEl: HTMLElement | null = null;
	private aiMenuOpen = false;
	private stopGrowth: (() => void) | null = null;
	/** 名单当前由「悬浮」开出（而非点按）：悬停开出的名单要吃掉紧随的那次点按，
	 *  否则鼠标下「悬浮刚展开 → 点按又关掉」就是两套开合互相打架。 */
	private aiMenuOpenedByHover = false;
	private aiMenuCloseTimer: number | null = null;
	/** 名单指纹：内容没变就**不重绘**。
	 *
	 *  为什么必须去重（2026-10-11 用户报障「选中文字的功能很卡顿」）：`setTools` 会
	 *  `el.empty()` 后整块重建（入口按钮 + 悬浮菜单 + 每行一个工具项，各自挂监听）。
	 *  而 `MdSelectionController.capture` **每次选区采集**都调 `setAiTools` —— 拖动选择时
	 *  `selectionchange` 会以 ~120ms 的节流连续触发，等于每次拖动都在重建一遍 AI 菜单
	 *  DOM。名单在会话内基本恒定，指纹一致时直接返回，重建成本归零。 */
	private toolsSig: string | null = null;

	constructor(host: HTMLElement, onRun: (id: string) => void, beforeAction?: () => void) {
		this.host = host;
		this.onRun = onRun;
		this.beforeAction = beforeAction ?? null;
		this.el = createDiv({ cls: "unreader-selbar-tools" });
		this.el.hide();
	}

	/** 设置名单（官方两枚 + 全部启用的自定义工具，见 AIPanel.selectionToolEntries）。
	 *  每次全量重绘；名单为空时整块收起。入口只有**一枚按钮**（图标即图标，不写字），
	 *  工具名走「悬浮展开」的名单 —— 2026-09-28 用户要求：原先「逐工具配图标/样式、
	 *  一工具一枚按钮」改为「统一入口 + 悬浮列出所有工具名（一行一个，超出可滚动）」。 */
	setTools(tools: AiToolEntry[]): void {
		// 名单没变 → 不重绘（拖动选择时本函数每 ~120ms 被调一次，见 toolsSig 注释）。
		const sig = tools.map(t => `${t.id}\u0000${t.name}`).join("\u0001");
		if (sig === this.toolsSig) return;
		this.toolsSig = sig;
		this.close();
		this.el.empty();
		this.entryBtn = null;
		this.menuEl = null;
		if (!tools.length) {
			this.el.hide();
			return;
		}
		this.el.show();

		const btn = this.el.createDiv({
			cls: "unreader-selbar-btn unreader-selbar-ai",
			// 形态由用户定：**只留图标**（「AI」字样与展开箭头都不要）；`title` 是唯一的
			// 文字线索（原生悬浮提示），别删。开合两通道都写进提示：触屏点按、鼠标悬浮。
			attr: {
				"aria-label": `AI 工具（${tools.length} 个）：点按或悬浮展开`,
				"aria-haspopup": "menu",
				title: `AI 工具（${tools.length} 个）：点按或悬浮展开`,
			},
		});
		setIcon(btn, AI_ICON_NAME);
		this.entryBtn = btn;

		const menu = this.el.createDiv({ cls: "unreader-selbar-ai-menu" });
		menu.hide();
		this.menuEl = menu;
		for (const tool of tools) {
			// 名单行只有名称（用户要求「没有图标，只有标题」）；一行一个，长名省略号
			const item = menu.createDiv({
				cls: "unreader-selbar-ai-item",
				text: tool.name,
				attr: { "aria-label": `运行 ${tool.name}`, title: tool.name },
			});
			item.addEventListener("click", e => {
				e.stopPropagation();
				this.beforeAction?.();
				this.close();
				this.onRun(tool.id);
			});
		}

		// 开合的两条通道（2026-09-29 用户要求「点按展开或者关闭，悬浮也是一个展开或者
		// 关闭，两者兼容不打架」）：
		//   · 触屏（手机/iPad 没有 hover）：点按开合 —— 这是手机上「点 AI 按钮没反应」
		//     报障的修复；2026-09-28 的「点按刻意不接线」只对鼠标成立，触屏必须开合。
		//   · 鼠标：悬浮照旧开合（enter 开、离开延迟收）。
		//   兼容判据 = **所有权**：悬浮把名单从关开出时记 `aiMenuOpenedByHover`，此后
		//   指针还压在按钮上的那次 click（鼠标 click 前必然先 pointerenter → 名单已被
		//   悬浮开出）被吃掉 —— 不然「悬浮刚展开、点按又关掉」就是两套开合打架（这正是
		//   前一版「点击无作用」要防的事）。名单由点按开出（触屏）时所有权不在悬浮，
		//   点按照常切换开合。悬浮在名单已开时只续期（取消延迟收起），不抢所有权。
		//   工具条本身不因这次点按收起（容器在 pointerdown 上 stopPropagation，
		//   readerView 的空白点按路径也放行）。
		bindSelectionAction(btn, () => {
			this.beforeAction?.();
			if (this.aiMenuOpen && this.aiMenuOpenedByHover) return;
			if (this.aiMenuOpen) this.close();
			else this.openAiMenu();
		});
		btn.addEventListener("pointerenter", e => {
			if ((e).pointerType === "touch") return;
			if (this.aiMenuOpen) {
				this.cancelAiMenuClose();
				return;
			}
			this.aiMenuOpenedByHover = true;
			this.openAiMenu();
		});
		btn.addEventListener("pointerleave", e => {
			if ((e).pointerType === "touch") return;
			this.scheduleAiMenuClose();
		});
		// 指针从按钮移进名单要继续保持展开（两者间有一条小缝）
		menu.addEventListener("pointerenter", () => this.cancelAiMenuClose());
		menu.addEventListener("pointerleave", () => this.scheduleAiMenuClose());
	}

	private openAiMenu(): void {
		const menu = this.menuEl;
		if (!menu || !menu.childElementCount) return;
		this.cancelAiMenuClose();
		menu.show();
		menu.addClass("is-open");
		openFloatingPanel(menu, () => this.close());
		this.aiMenuOpen = true;
		this.positionAiMenu(true);
		this.stopGrowth?.();
		this.stopGrowth = watchGrowingPopover(menu, this.entryBtn!, () => this.positionAiMenu());
	}

	/** 收起名单（换名单 / 工具条隐藏 / 展开评论编辑区时都要调）。 */
	close(): void {
		if (this.menuEl) closeFloatingPanel(this.menuEl);
		this.stopGrowth?.(); this.stopGrowth = null;
		this.cancelAiMenuClose();
		this.aiMenuOpen = false;
		this.aiMenuOpenedByHover = false;
		if (!this.menuEl) return;
		this.menuEl.removeClass("is-open");
		this.menuEl.removeClass("is-below");
		this.menuEl.style.removeProperty("left");
		this.menuEl.style.removeProperty("top");
		this.menuEl.style.removeProperty("bottom");
		this.menuEl.style.removeProperty("max-height");
		this.menuEl.hide();
	}

	private scheduleAiMenuClose(): void {
		this.cancelAiMenuClose();
		this.aiMenuCloseTimer = window.setTimeout(() => {
			this.aiMenuCloseTimer = null;
			this.close();
		}, 180);
	}

	private cancelAiMenuClose(): void {
		if (this.aiMenuCloseTimer == null) return;
		window.clearTimeout(this.aiMenuCloseTimer);
		this.aiMenuCloseTimer = null;
	}

	/** 名单与功能轨贴边；单项对齐入口按钮，增高时向空间宽裕的一侧展开。 */
	private positionAiMenu(animate = false): void {
		const menu = this.menuEl;
		const btn = this.entryBtn;
		if (!menu || !btn || !this.el) return;
		menu.removeClass("is-below");
		placeGrowingPopover(menu, btn, 260, animate);

	}
}

/**
 * 选中文字后的浮动工具条：与 UNagent 的 AnnotationAction 同一套胶囊外观。
 * 阅读器默认贴选区（桌面右上、手机左右/角落）；Markdown 仍可显式开启固定贴底模式。
 */
export class SelectionToolbar {
	readonly containerEl: HTMLElement;
	private actions: SelectionActions;
	private snapshot: SelectionSnapshot | null = null;
	/** 移动端点按会收走 live Selection；保留同一宿主中的精确 Range 供操作前复原。 */
	private selectionRange: Range | null = null;
	private barRow!: HTMLElement;
	/** 横滑带：所有可左右滑动的按钮都住在这里（见 render 的注释）。 */
	private scrollEl!: HTMLElement;
	private commentWrap!: HTMLElement;
	private commentInput!: HTMLTextAreaElement;
	/** 批注标题（「批注」/「批注 N」）。 */
	private commentTitle!: HTMLElement;
	private pickedColor = "yellow";
	private lastAnchorRect: DOMRect | null = null;
	/** 本次选区的**视口坐标**矩形（md 侧注入；阅读器/无选区时为 null）。
	 *
	 *  它**不是**定位锚点 —— 工具条仍是「贴底居中」的固定形态（`setFixed(true)`，
	 *  用户与既有回归都认这个落点，且能避开系统选区菜单的原地弹出）。
	 *  它只用来回答一个问题：**这次落点是不是正好压在选中的字上**。
	 *  是 ⇒ 抬到选区上方（或下方）去（见 `liftOffSelection`）。 */
	private obstacleRect: DOMRect | null = null;
	private lastBounds: Bounds | null = null;
	private translateBtn: HTMLElement | null = null;
	private translateDivider: HTMLElement | null = null;
	/** 「批注」按钮及其前方分隔线（md 阅读模式没有落点，需整组收起）。 */
	private commentBtn: HTMLElement | null = null;
	private commentDivider: HTMLElement | null = null;
	private commentEnabled = true;
	/** 关闭钮（住在钉住区，不随横滑移动）。 */
	private mobileInteraction: MobileSelectionInteractionController | null = null;
	setMobileInteraction(controller: MobileSelectionInteractionController): void { this.mobileInteraction = controller; }
	private closeBtn: HTMLElement | null = null;
	/** 自定义按钮槽（「命令 → 按钮」绑定）。空配置时不进 DOM（懒创建）。 */
	private customWrap: HTMLElement | null = null;
	/** 统一 AI 入口（与高亮气泡共用同一份实现，见 SelbarAiMenu）。 */
	private aiMenu: SelbarAiMenu | null = null;
	/** 固定模式：工具条固定在正文区底部居中，不跟随选区（规避系统选区菜单同位置冲突） */
	private fixed = false;
	/** 评论编辑区是否展开（只有展开时才需要「贴键盘」重排与高度压缩） */
	private commentOpen = false;
	/** bounds 现测供体（readerView 注入）：键盘弹起后容器被官方收缩，
	 *  必须按**当前**几何重算，绝不能吃展开前那份 bounds（那就是「输入框沉到键盘下面」的根因） */
	private boundsResolver: (() => Bounds) | null = null;
	/** 非评论态也跟随键盘 / 原生栏几何重排（md 视图用：source 模式键盘开着划词，
	 *  工具条出现时可能正卡在键盘动画中间态）。阅读器侧保持默认 false —— 它的工具条
	 *  生命周期与重排契约由 comment-mobile / comment-relocate 两条回归锁死，不改变。 */
	private repositionAlways = false;
	/** 贴底时是否与**实测到的官方原生栏顶边**逐像素重合（md 视图打开，见 setSnapToHardBottom）。
	 *  默认 false：阅读器侧「精确贴回可用区底边 −8px」由 `test:comment-mobile` 四条断言
	 *  钉死，不在这里一起改（改就得上牙口，见该文件的注释）。 */
	private snapToHardBottom = false;
	/** 键盘 / 原生栏几何订阅（评论编辑区展开期间，或 repositionAlways 时挂着） */
	private unwatchGeometry: (() => void) | null = null;
	/** 锚定态下跟随窗口/书页滚动重新落位；评论编辑区和轨内模式不走这条路。 */
	private viewportRaf = 0;
	private viewportBound = false;
	private readonly onViewportChange = (): void => this.scheduleViewportRefresh();
	/** 「实测遮挡 → 抬高」的 rAF 句柄（见 scheduleAvoidOcclusion） */
	private avoidRaf = 0;
	/** 首次落位 visibility 过渡（110ms）结束后的**补检**定时器：
	 *  过渡期间 occlusionCeiling 主动不检测（会穿过 hidden 的自身误命中正文），
	 *  过渡结束必须补一趟，否则真正的遮挡（迟到的官方栏）无人兜底。 */
	private transitionAvoidTimer = 0;
	/** 避让重排进行中：期间 `reposition` 不得再排队（否则自激） */
	private inAvoidPass = false;
	/** 显隐变化上报（见 `setOnVisibilityChange`） */
	private visibilityListener: ((visible: boolean, inRailMode: boolean) => void) | null = null;
	/** 选区期间暂挂的功能轨按钮槽；隐藏或进入评论输入时归回原宿主。 */
	private railHost: HTMLElement | null = null;
	private homeParent: HTMLElement | null = null;
	private railMounted = false;

	/** 订阅「工具条是否可见」的变化。
	 *
	 *  为什么要有这一枚信号：本组件的收口出口有**十几条**（关闭钮 / 取消 / Esc / 点正文空白 /
	 *  高亮完成 / 全沉浸 / 宿主主动 hide / 点别处高亮…），逐个在调用点挂钩必然漏 ——
	 *  2026-10-12 报障「手机上划词时官方快速编辑栏又冒出来压在工具条上（还会误触）」，
	 *  根因就是宿主那边的「让位窗口」在漏挂的出口上没被及时关掉。
	 *  ⇒ 只在这里上报一次**状态**，由宿主决定做什么；实现侧不再重复枚举出口。
	 *  `hide()` 的早退守卫（无状态可清时直接返回）不会走到这里 —— 那种情况本来就没有状态变化。 */
	setOnVisibilityChange(fn: ((visible: boolean, inRailMode: boolean) => void) | null): void {
		this.visibilityListener = fn;
	}

	/** 将已有操作工具条临时接入侧边功能轨；工具 DOM 只创建一次，拖动选区时不拆建。 */
	setRailHost(host: HTMLElement | null): void {
		if (host !== this.railHost) syncPhoneSheetRail(this.railHost, this.containerEl, null);
		this.railHost = host;
		this.syncRailMount();
	}

	private syncRailMount(): void {
		const shouldMount = !!this.railHost && this.visible && !this.commentOpen;
		if (shouldMount) {
			if (!this.railMounted) this.homeParent = this.containerEl.parentElement;
			if (this.containerEl.parentElement !== this.railHost) this.railHost?.appendChild(this.containerEl);
			this.containerEl.addClass("is-rail-mode");
			// 清掉浮动模式写入的坐标；轨内位置完全由 rail 的纵向布局决定。
			this.containerEl.style.removeProperty("left");
			this.containerEl.style.removeProperty("top");
			this.containerEl.style.removeProperty("transform-origin");
			this.railMounted = true;
			return;
		}
		if (!this.railMounted) return;
		this.railMounted = false;
		this.containerEl.removeClass("is-rail-mode");
		if (this.homeParent && this.containerEl.parentElement !== this.homeParent) {
			this.homeParent.appendChild(this.containerEl);
		}
	}

	private notifyVisibility(): void {
		this.syncRailMount();
		try {
			this.visibilityListener?.(this.visible, this.railMounted);
		} catch { /* 订阅方抛错不影响工具条自身 */ }
	}

	/** readerView 注入：返回正文区**当前**可用矩形（已裁掉键盘与键盘上方原生栏） */
	setBoundsResolver(fn: () => Bounds): void {
		this.boundsResolver = fn;
	}

	/** md 视图打开：工具条可见期间（非仅评论态）也订阅键盘几何并重排。 */
	setRepositionAlways(on: boolean): void {
		this.repositionAlways = on;
	}

	/** md 视图打开：可用区底边**就是一条官方原生栏**时，贴底不再留呼吸位。
	 *
	 *  为什么单独立一枚开关而不是全局改 `placeFloating` 的 `margin`（2026-10-13）：
	 *  阅读器侧的落点契约（`test:comment-mobile` 的「精确贴回可用区底边 −8px」四条断言，
	 *  含阴性档 A2）是**既有回归钉住的**，它那条 8px 是给「评论弹框贴在正文区底边」用的
	 *  桌面/通用口径。用户报障的是**笔记实时编辑**档（`.unreader-md-root`，工具条贴底居中、
	 *  正压在官方快速编辑栏上方）——那一档才需要「两条边框重合、视觉更紧凑」。
	 *  一枚具名开关 = 一条**路由**：断言可以钉在它上面，阴性档能单独关它（`?break=snap`），
	 *  不改阅读器的任何一个像素。 */
	setSnapToHardBottom(on: boolean): void {
		this.snapToHardBottom = on;
	}

	private watchGeometry(): void {
		// 已在订阅就复用：`showFor` 在拖动选择期间每 ~120ms 调一次，若每次都
		// stopWatching + 重建，会反复创建/销毁 ResizeObserver / MutationObserver 与
		// 一整串 setTimeout 收敛阶梯（见 showFor 注释）。订阅参数（parentElement）在
		// 可见期间不会变 —— 换宿主必经 detach → hide → stopWatching 这条出口。
		if (this.unwatchGeometry) return;
		this.unwatchGeometry = subscribeKeyboardGeometry(this.containerEl.parentElement, () => {
			this.replaceWithFreshBounds();
		});
	}

	private bindViewportEvents(): void {
		if (this.viewportBound) return;
		const doc = this.containerEl.ownerDocument;
		const win = doc.defaultView;
		doc.addEventListener("scroll", this.onViewportChange, { capture: true, passive: true });
		win?.addEventListener("resize", this.onViewportChange);
		win?.addEventListener("orientationchange", this.onViewportChange);
		win?.visualViewport?.addEventListener("resize", this.onViewportChange);
		win?.visualViewport?.addEventListener("scroll", this.onViewportChange);
		this.viewportBound = true;
	}

	private unbindViewportEvents(): void {
		if (!this.viewportBound) return;
		const doc = this.containerEl.ownerDocument;
		const win = doc.defaultView;
		doc.removeEventListener("scroll", this.onViewportChange, true);
		win?.removeEventListener("resize", this.onViewportChange);
		win?.removeEventListener("orientationchange", this.onViewportChange);
		win?.visualViewport?.removeEventListener("resize", this.onViewportChange);
		win?.visualViewport?.removeEventListener("scroll", this.onViewportChange);
		this.viewportBound = false;
	}

	private scheduleViewportRefresh(): void {
		if (!this.visible || this.commentOpen || this.railHost || this.fixed) return;
		const win = this.containerEl.ownerDocument?.defaultView ?? window;
		if (this.viewportRaf) win.cancelAnimationFrame(this.viewportRaf);
		this.viewportRaf = win.requestAnimationFrame(() => {
			this.viewportRaf = 0;
			this.refreshFromSelection();
		});
	}

	/** 书页滚动 / 窗口旋转 / 可视视口变化后，按当前 Range 重新贴选区；选区失效则收起。 */
	refreshFromSelection(): boolean {
		if (!this.visible || this.commentOpen || this.railHost || !this.snapshot) return true;
		const rect = this.selectionRange ? rangeViewportRect(this.selectionRange) : null;
		if (!rect) {
			this.hide();
			return false;
		}
		const hostRect = this.containerEl.parentElement?.getBoundingClientRect();
		if (hostRect && (
			rect.bottom <= hostRect.top
			|| rect.top >= hostRect.bottom
			|| rect.right <= hostRect.left
			|| rect.left >= hostRect.right
		)) {
			this.hide();
			return false;
		}
		const bounds = this.boundsResolver?.() ?? this.lastBounds;
		if (!bounds) return true;
		this.lastAnchorRect = this.fixed ? null : rect;
		this.obstacleRect = rect;
		this.lastBounds = bounds;
		this.reposition(this.lastAnchorRect, bounds);
		return true;
	}

	private stopWatching(): void {
		const fn = this.unwatchGeometry;
		this.unwatchGeometry = null;
		if (fn) fn();
		const win = this.containerEl.ownerDocument?.defaultView ?? window;
		if (this.viewportRaf) {
			win.cancelAnimationFrame(this.viewportRaf);
			this.viewportRaf = 0;
		}
		if (this.avoidRaf) {
			win.cancelAnimationFrame(this.avoidRaf);
			this.avoidRaf = 0;
		}
		if (this.transitionAvoidTimer) {
			win.clearTimeout(this.transitionAvoidTimer);
			this.transitionAvoidTimer = 0;
		}
	}

	/** 排一次「实测遮挡」复核（同一帧内合并；避让进行中或已排队时不再排）。 */
	private scheduleAvoidOcclusion(): void {
		if (!avoidOcclusionEnabled() || this.inAvoidPass || this.avoidRaf) return;
		const win = this.containerEl.ownerDocument?.defaultView ?? window;
		this.avoidRaf = win.requestAnimationFrame(() => {
			this.avoidRaf = 0;
			this.avoidOcclusion();
		});
	}

	/**
	 * 首次落位：安排 visibility 过渡（110ms）结束后**补一趟**遮挡检测。
	 *
	 * 为什么必须补：过渡期间 occlusionCeiling 因自身 computed visibility 仍是
	 * hidden 而直接返回 null（见该函数注释：不补就会穿过自身误命中正文、把工具条
	 * 往顶部抬 = 闪烁）；可过渡结束后若没有新事件，就再没人检测，真正的遮挡
	 * （迟到的官方快速编辑栏）会漏掉。120ms（略大于 110ms 过渡）后跑一趟，
	 * 无遮挡立即收敛，成本一次命中测试。
	 */
	private scheduleTransitionAvoid(): void {
		if (this.transitionAvoidTimer) return;
		const win = this.containerEl.ownerDocument?.defaultView ?? window;
		this.transitionAvoidTimer = win.setTimeout(() => {
			this.transitionAvoidTimer = 0;
			if (this.visible && !this.inAvoidPass) this.avoidOcclusion();
		}, 120);
	}

	/**
	 * 「我现在被谁压住了吗」—— **三条独立判据取最小**：
	 *   ① `occlusionCeiling`：`elementFromPoint` 命中测试（**实现相关**，但能认出**任何**
	 *      外部浮层，不限于已知选择器）；
	 *   ② `nativeBarOverlapTop`：原生栏**实测相交**（**实现无关**，只认 `.mobile-toolbar` /
	 *      `.mobile-navbar` 两条已知栏，但它不做任何「谁盖谁 / 能不能点」的前提假设）；
	 *   ③ `keyboardBandOverlapTop`：**输入法带实测相交**（同理**实现无关**）—— 量的是
	 *      `布局视口 − --keyboard-height − 键盘上方原生栏高`。输入法**不是 DOM 节点**，
	 *      命中测试物理上看不见它；而划词窗口内那条官方栏正被源头闸门收走 ⇒ ① ② 同时缺席。
	 *      （2026-10-12 用户逐字报障：「键盘展开……插件工具栏，则上边框和输入法上边框对齐，
	 *      导致刚好被输入法遮挡掉」—— 那台真机上容器底与可视视口都没缩，模型会自信地
	 *      返回容器底，② 又因为「栏不在场」而返回 null，于是**只剩输入法这一个遮挡源、
	 *      却没有任何一条判据看得见它**。）
	 *
	 * 为什么要三条（2026-10-12 **第三次**真机报障「仍然重叠」后定稿）：
	 *   ① 会被层叠上下文 / `pointer-events` / 绘制顺序骗过（我们自己的工具条正好盖住采样点、
	 *      或宿主 `.unreader-md-root` 有 `pointer-events:none` 导致命中落到别的祖先上时，
	 *      它都会返回「没被挡」）；
	 *   ② 只认已知选择器，但**不依赖任何命中测试前提** —— 矩形相交是纯几何事实；
	 *   ③ 只认「键盘带」这一个被动带宽，但同样不依赖任何前提，且是**唯一**能看见输入法的路。
	 * 任一条命中就抬；三条的阴性闸各自独立（`?break=occhit` / `?break=barrect` /
	 * `?break=kblin`），这样 `test:md-kb` 的 R 档 / S 档能把三条各自的承重分别钉住。
	 */
	private occlusionCeilingNow(
		doc: Document,
		/** 取证出口：把三条判据各自的**原始取值**带出去（`selectionDiag` 用）。
		 *  必须分开记 —— 「几何模型算错」与「三条判据同时瞎了」指向完全不同的修法。 */
		out?: { hit?: number | null; rect?: number | null; kb?: number | null },
	): number | null {
		const box = this.containerEl.getBoundingClientRect();
		const byHit = occlusionCeiling(doc, this.containerEl);
		const byRect = nativeBarOverlapTop(box, doc);
		const byKb = keyboardBandOverlapTop(box, doc);
		if (out) {
			out.hit = byHit;
			out.rect = byRect;
			out.kb = byKb;
		}
		let ceiling: number | null = null;
		for (const v of [byHit, byRect, byKb]) {
			if (v == null) continue;
			if (ceiling == null || v < ceiling) ceiling = v;
		}
		return ceiling;
	}

	/**
	 * **智能避让**：摆好之后问浏览器「这个点上是谁」—— 被压住就把可用区底边收到
	 * 遮挡物顶边之上再排一次（最多 4 轮，单调收紧、无进展即停）。
	 *
	 * 为什么不能只靠算（2026-10-12 真机二次报障）：
	 *   Obsidian 的 `.mobile-toolbar`（快速编辑栏）**由核心在编辑器聚焦时动态追加**
	 *   到 `.app-container`（并随附一条 `height:var(--mobile-toolbar-height)` 的
	 *   `.mobile-toolbar-spacer` 把 `.workspace` 顶上去），收起时整组 `detach()`；
	 *   它的落点还由 `animateToKeyboardHeight()` 用内联 `translateY` 动画补位移。
	 *   这些变更**全程不发 resize / visualViewport 事件** ⇒ 任何「按事件算一次」的
	 *   几何模型都可能与最终像素差一条栏。实测遮挡是与实现无关的兜底：
	 *   不管官方怎么摆、什么时候摆，只要它压住我，我就抬。
	 *
	 * 每轮都从 {@link boundsResolver} 取**现测** bounds 起算 —— 原生栏收走时
	 * 自动回落，不会把「被压过」这个状态粘住。
	 */
	private avoidOcclusion(): void {
		if (!this.visible || this.inAvoidPass) return;
		if (!this.boundsResolver && !this.lastBounds) return;
		const doc = this.containerEl.ownerDocument ?? document;
		this.inAvoidPass = true;
		/** 现场取证载体（见 `selectionDiag`）：把这一趟避让的**原始判据取值**留给
		 *  「快照相邻界面」命令落盘。真机没有 devtools，这是唯一能拿到「那一刻到底
		 *  谁在什么位置」的通道。纯读、零副作用。 */
		const diag: {
			hit?: number | null;
			rect?: number | null;
			kb?: number | null;
			cap?: number | null;
			rounds: number;
		} = { rounds: 0 };
		try {
			/** 视口 y → bounds 本地 y 的换算原点的**视口坐标**。
			 *  `occlusionCeiling` 给的是视口 y，而 `bounds.top` 是宿主本地坐标 —— 两套
			 *  口径混着用会整体偏掉宿主原点（阅读器在 iframe 里、md 有页首偏移时都会）。
			 *  宿主原点 = 容器当前视口顶 − 容器当前写下的本地 top。 */
			const cRect = this.containerEl.getBoundingClientRect();
			const localTop = Number.parseFloat(this.containerEl.style.top || "0");
			const hostTop = cRect.top - (Number.isFinite(localTop) ? localTop : 0);
			/** 累计收紧后的可用区底边（**视口坐标**）；null = 还没测到遮挡 */
			let cap: number | null = null;
			for (let i = 0; i < 4; i++) {
				diag.rounds = i + 1;
				const fresh = this.boundsResolver?.() ?? this.lastBounds;
				if (!fresh) break;
				let bounds = fresh;
				// 自然落位留 8px 呼吸位（桌面 / 阅读器既有契约）；
				// **被实测遮挡后收紧的那一趟要 0 间隙重合** —— 用户要的就是
				// 「插件工具条的下边框 = 官方快速编辑栏的上边框」。
				//
				// ⚠️ 旧实现在这里又减了一个 8，叠加 `placeFloating` 的 `margin:8`
				// ⇒ 抬升后工具条底边恒落在 `cap − 16`，而 `cap` 恰恰是遮挡物的**上边框**：
				// 两条边框之间永远差 16px，肉眼看得出来「没重合」（2026-10-12 逐字报障）。
				// 而既有断言（md-kb S 档）当时把容忍带放到 64px ⇒ 这条空隙一直「合法」。
				let edgeMargin = 8;
				if (cap != null) {
					const h = Math.floor(cap - hostTop - (fresh.top ?? 0));
					if (h >= fresh.height - 0.5) break;
					bounds = { ...fresh, height: Math.max(120, h) };
					edgeMargin = 0;
				}
				this.lastBounds = bounds;
				this.reposition(this.lastAnchorRect, bounds, { edgeMargin });
				const ceiling = this.occlusionCeilingNow(doc, diag);
				if (ceiling == null) break;
				const next: number = cap == null ? ceiling : Math.min(cap, ceiling);
				// 收起后遮挡物顶边没变 = 已经到极限（例如可用区下界 120px 挡住）
				if (cap != null && next >= cap - 0.5) break;
				cap = next;
				diag.cap = cap;
			}
		} finally {
			this.inAvoidPass = false;
			// 取证放在 finally：无论正常收敛、提前 break 还是抛错，**最后一帧的真实几何**
			// 都必须落进缓冲 —— 真机上这一次可能就是用户看到重叠的那一次。
			recordSelectionDiag("avoid", this.containerEl, diag);
		}
	}

	/** 用现测 bounds 重排（键盘动画期间会被多次调用，内部按帧合并） */
	private replaceWithFreshBounds(): void {
		// 评论态始终重排；非评论态只有 md 侧显式打开 repositionAlways 才跟随
		// （阅读器非评论态不订阅，这个函数根本不会被调到）。
		if (!this.commentOpen && !(this.repositionAlways && this.visible)) return;
		const bounds = this.boundsResolver?.() ?? this.lastBounds;
		if (!bounds) return;
		this.lastBounds = bounds;
		this.reposition(this.lastAnchorRect, bounds);
	}

	constructor(actions: SelectionActions) {
		this.actions = actions;
		this.containerEl = createDiv();
		this.containerEl.className = "unreader-selection-toolbar";
		this.render();
		this.hide();
		this.containerEl.addEventListener("pointerdown", e => e.stopPropagation());
	}

	private render(): void {
		this.containerEl.empty();

		// 一行两区（2026-10-14 用户：「按钮多的话会变成多行……改成可以左右滑动按钮」）：
		//   左 = `.unreader-selbar-scroll` 横滑带（按钮再多也只在带内左右滑，不换行）；
		//   右 = `.unreader-selbar-pinned` 钉住区（分隔线 + AI 入口 + 关闭钮，**不进横滑带**，
		//        滑到哪儿都在屏幕内）。
		// 钉住 AI 入口还有一个硬技术原因：它的悬浮名单（`.unreader-selbar-ai-menu`）是
		// 绝对定位、向上/下溢出工具条的浮层，而横滑带是 `overflow-x: auto` 的滚动容器
		// —— 名单住在里面会被**裁掉**。钉住区没有 overflow，浮层正常溢出。
		this.barRow = this.containerEl.createDiv({ cls: "unreader-selbar-row" });
		this.scrollEl = this.barRow.createDiv({ cls: "unreader-selbar-scroll" });

		const copyBtn = this.scrollEl.createDiv({ cls: "unreader-selbar-btn", attr: { "aria-label": "复制选中文字" } });
		setIcon(copyBtn, "copy");
		bindSelectionAction(copyBtn, () => {
			this.restoreSnapshotSelection();
			if (this.snapshot) this.actions.onCopy(this.snapshot.text);
			this.hide();
		});

		const highlightBtn = createSelectionIcon(this.scrollEl, "unreader-selbar-highlight", "高亮选中文字", "高亮");
		setIcon(highlightBtn, "highlighter");
		bindSelectionAction(highlightBtn, () => {
			this.restoreSnapshotSelection();
			if (this.snapshot) this.actions.onHighlight(this.pickedColor);
			this.hide();
		});

		// 翻译入口常驻（UNagent 未装/未配时点击给指引，见 readerView.translateSelection）：
		// 验收要求「入口可见但点击给出明确指引」，不能按可用性隐藏按钮。
		// 唯一的显隐开关是用户在 AI 面板里关掉的 translateSelection（setTranslateEnabled）。
		this.translateDivider = this.scrollEl.createDiv({ cls: "unreader-selbar-divider" });
		const translateBtn = this.scrollEl.createDiv({ cls: "unreader-selbar-btn", attr: { "aria-label": "翻译选中文字" } });
		setIcon(translateBtn, "languages");
		bindSelectionAction(translateBtn, () => {
			this.restoreSnapshotSelection();
			if (this.snapshot) this.actions.onTranslate(this.snapshot.text);
		});
		this.translateBtn = translateBtn;

		this.scrollEl.createDiv({ cls: "unreader-selbar-divider" });

		// 色板整体包一层：窄屏（换行时代）时 6 枚色点作为**一个原子组**挪走，
		// 而不是在行中段被拆成「4 枚在上、2 枚在下」（见 styles.css 的 .unreader-selbar-colors）。
		const colorGroup = this.scrollEl.createDiv({ cls: "unreader-selbar-colors" });

		for (const color of HIGHLIGHT_COLORS) {
			const dot = colorGroup.createDiv({
				cls: "unreader-selbar-dot",
				attr: { "aria-label": `高亮（${color.label}）` },
			});
			dot.style.backgroundColor = highlightColorOf(color.name).replace(/[\d.]+\)$/, "1)");
			bindSelectionAction(dot, () => {
				this.restoreSnapshotSelection();
				this.pickedColor = color.name;
				if (this.snapshot) this.actions.onHighlight(color.name);
				this.hide();
			});
		}

		this.commentDivider = this.scrollEl.createDiv({ cls: "unreader-selbar-divider" });

		const commentBtn = createSelectionIcon(this.scrollEl, "unreader-selbar-comment-entry", "批注");
		setIcon(commentBtn, "message-square-plus");
		bindSelectionAction(commentBtn, () => {
			this.openCommentEditor();
		});
		this.commentBtn = commentBtn;

		// ---- 钉住区：不进横滑带，横滑时纹丝不动 ----
		const pinned = this.barRow.createDiv({ cls: "unreader-selbar-pinned" });
		pinned.createDiv({ cls: "unreader-selbar-divider" });

		// 统一 AI 入口（一枚按钮 + 悬浮展开的工具名单，见 setAiTools）：
		// 名单为空时整个容器收起，不占位、不动原有布局。
		// 与高亮气泡共用同一份实现（SelbarAiMenu，2026-09-29 用户「共用一套代码」）。
		// 点击瞬间把当前快照文本一并递出（不能等面板回头读活选区 —— iPad 触摸点按后选区已塌）
		let aiSelectionText = "";
		this.aiMenu = new SelbarAiMenu(
			this.containerEl,
			id => this.actions.onRunAiTool?.(id, aiSelectionText),
			() => {
				aiSelectionText = this.snapshot?.text ?? "";
				this.restoreSnapshotSelection();
			},
		);
		pinned.appendChild(this.aiMenu.el);

		const closeBtn = pinned.createDiv({ cls: "unreader-selbar-btn", attr: { "aria-label": "关闭" } });
		setIcon(closeBtn, "x");
		bindSelectionAction(closeBtn, () => {
			this.mobileInteraction?.end(true);
			if (dismissClearsSelectionEnabled()) {
				try { this.snapshot?.doc.getSelection()?.removeAllRanges(); } catch { /* 已卸载的书页 */ }
				try { this.actions.onDismissSelection?.(); } finally { this.hide(); }
			} else {
				this.hide();
			}
		});
		this.closeBtn = closeBtn;

		// 横滑提示（右缘渐隐）随内容与滚动更新
		this.scrollEl.addEventListener("scroll", () => {
			this.closeAiMenu();
			this.refreshScrollHint();
		}, { passive: true });

		this.commentWrap = this.containerEl.createDiv({ cls: "unreader-selbar-comment" });
		this.commentWrap.hide();

		// 与 UNagent 同一套批注面板：标题行 + 输入区。保存/关闭都在标题行，
		// 不再展示原文引用，也不再有底部取消/保存栏。
		const head = this.commentWrap.createDiv({ cls: "unreader-comment-head" });
		const heading = head.createDiv({ cls: "unreader-comment-heading" });
		const headingIcon = heading.createSpan({ cls: "unreader-comment-heading-icon", attr: { "aria-hidden": "true" } });
		setIcon(headingIcon, "message-square");
		this.commentTitle = heading.createDiv({ cls: "unreader-comment-title", text: "批注" });
		const actions = head.createDiv({ cls: "unreader-comment-actions" });
		const saveBtn = actions.createEl("button", {
			cls: "unreader-comment-action unreader-comment-save",
			attr: { type: "button", "aria-label": "保存批注", title: "保存" },
		});
		setIcon(saveBtn, "check");
		saveBtn.addEventListener("click", e => {
			e.stopPropagation();
			this.submitComment();
		});
		const dialogCloseBtn = actions.createEl("button", {
			cls: "unreader-comment-action unreader-comment-close",
			attr: { type: "button", "aria-label": "关闭", title: "关闭" },
		});
		setIcon(dialogCloseBtn, "x");
		dialogCloseBtn.addEventListener("click", e => {
			e.stopPropagation();
			this.hide();
		});

		const ta = this.commentWrap.createEl("textarea", {
			cls: "unreader-hl-pop-comment",
			attr: {
				placeholder: "写下你的批注…",
				"aria-label": "批注内容",
			},
		});
		this.commentInput = ta;
		bindCommentGrowth(ta, () => this.replaceWithFreshBounds());
		ta.addEventListener("keydown", e => {
			e.stopPropagation();
			if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) this.submitComment();
			if (e.key === "Escape") {
				e.preventDefault();
				this.hide();
			}
		});

		// 重复 render 时把「评论按钮显隐」的既有状态补回来（render 只由构造函数调用，
		// 这行是防御性的：将来若新增重渲染入口，状态不会丢）
		this.syncCommentButton();
	}

	private openCommentEditor(): void {
		// 与高亮同样先刷新本宿主定位，避免紧接拖动时给上一段文字添加评论。
		this.restoreSnapshotSelection();
		this.closeAiMenu();
		this.commentOpen = true;
		// 评论编辑卡仍用原来的键盘避让定位；它独立浮在正文上，阅读工具轨恢复原状。
		this.syncRailMount();
		this.notifyVisibility();
		// 批注态：桌面上容器本身就是 320px 浮层，手机上则是全宽底部 sheet。
		this.containerEl.addClass("is-comment-open");
		this.containerEl.setAttribute("role", "dialog");
		this.containerEl.setAttribute("aria-label", "批注");
		this.commentTitle.setText("批注");
		this.syncCommentPresentation();
		this.commentWrap.show();
		this.barRow.addClass("is-hidden");
		// 先在「展开态 + 当前 bounds」下排一次（reposition 内会读 offsetHeight 强制布局，尺寸已就绪），
		// 再挂键盘订阅：输入框 focus 会拉起键盘 → 官方把 .app-container 收缩到
		// `100vh - --keyboard-height`，之后每次几何变化都必须重排，
		// 否则编辑区会停在键盘下面、被 .unreader-body 的 overflow:hidden 裁掉。
		this.replaceWithFreshBounds();
		const input = this.commentInput;
		const win = input.ownerDocument.defaultView ?? window;
		const focusIfOpen = () => {
			if (this.commentOpen && this.commentInput === input && input.isConnected && input.ownerDocument.activeElement !== input) {
				input.focus({ preventScroll: true });
			}
		};
		// 在当前点按内聚焦，让系统键盘跟这一次手势一起启动。
		focusIfOpen();
		win.requestAnimationFrame(() => {
			if (!this.commentOpen || this.commentInput !== input || !input.isConnected) return;
			this.replaceWithFreshBounds();
			focusIfOpen();
		});
		// 原生选区结束后焦点可能被书页接走，仅在这个编辑框仍打开时补一次。
		win.setTimeout(focusIfOpen, 30);
		this.watchGeometry();
		this.bindViewportEvents();
	}

	private syncCommentPresentation(): void {
		const doc = this.containerEl.ownerDocument;
		const phone = isPhoneSheet(doc);
		this.containerEl.toggleClass("is-phone-sheet", phone);
		this.containerEl.toggleClass("is-keyboard-open", phone && keyboardOpen(doc));
		if (this.commentInput) {
			const rows = phone ? 1 : 4;
			if (this.commentInput.rows !== rows) this.commentInput.rows = rows;
			if (!this.commentInput.placeholder) this.commentInput.placeholder = "写下你的批注…";
		}
	}

	/** 清掉 `fitCommentPanel` 写下的内联尺寸（收起 / 重投编辑态时回到 CSS 口径）。 */
	private resetCommentMetrics(): void {
		syncPhoneSheetRail(this.railHost, this.containerEl, null);
		this.commentInput?.style.removeProperty("height");
		this.commentInput?.style.removeProperty("min-height");
		this.commentInput?.style.removeProperty("max-height");
	}

	/**
	 * @param opts.edgeMargin 传给 `placeFloating` 的边距。**只有「被实测遮挡后收紧」
	 *   的那一趟传 0** —— 用户要求「插件工具条的下边框与官方快速编辑栏的上边框
	 *   **重合**」（2026-10-12 逐字报障）。自然落位恒为 8px：那是桌面 / 阅读器的既有
	 *   回归契约（`test:comment-mobile` 的「精确贴回可用区底边 −8px」），不许一起改。
	 */
	private reposition(anchorRect: DOMRect | null, bounds: Bounds, opts?: { edgeMargin?: number }): void {
		if (this.railHost && !this.commentOpen) {
			this.containerEl.addClass("is-rail-mode");
			this.containerEl.addClass("is-visible");
			this.syncRailMount();
			return;
		}
		// 「隐藏测量」只在**首次落位**用：工具条还没写 left/top，不藏会在默认位置闪一帧。
		// 之后每次重排都 add/remove 的话，CSS 的 `.is-measuring{visibility:hidden}`
		// （排在 `.is-visible` 之后 ⇒ 必然压住）配合 `visibility 110ms` 的 transition，
		// 会把每一次几何微调都放大成一次淡出/淡入 —— 键盘收敛窗口内重排几十次，
		// 用户看到的就是「工具栏闪烁好一会儿才稳定」（2026-10-12 逐字报障）。
		// 已经摆好位置后再量无需隐藏，口径与 `TranslationCard.reposition()` 逐字同源。
		const firstPlacement = !this.containerEl.hasClass("is-visible");
		if (firstPlacement || measureAllBreaks()) this.containerEl.addClass("is-measuring");
		this.containerEl.addClass("is-visible");
		const doc = this.containerEl.ownerDocument;
		const phone = isPhoneSheet(doc);
		const host = this.containerEl.parentElement;
		const layoutBounds = this.commentOpen && phone && avoidOcclusionEnabled()
			? phoneSheetBounds(host, bounds)
			: bounds;
		if (this.commentOpen) {
			this.syncCommentPresentation();
			fitCommentPanel(this.containerEl, this.commentInput, layoutBounds.height);
		}
		const tw = this.containerEl.offsetWidth || 240;
		let th = this.containerEl.offsetHeight || 44;
		this.containerEl.removeClass("is-measuring");
		const anchor = localAnchor(anchorRect, host);
		let placed;
		if (this.commentOpen) {
			if (phone) {
				// 手机批注：全宽贴底 sheet。宽度跟可用区走，位置贴住键盘上沿；
				// 底部安全区由 CSS 的 padding + ::after 底面承担。
				const width = Math.max(0, layoutBounds.width);
				this.containerEl.style.width = `${width}px`;
				placed = {
					left: layoutBounds.left ?? 0,
					top: (layoutBounds.top ?? 0) + Math.max(0, layoutBounds.height - th),
					origin: "center bottom",
				};
			} else {
				this.containerEl.style.removeProperty("width");
				placed = placeAnchoredPanel(anchor, { width: tw, height: th }, bounds, {
					gap: 8,
					margin: 8,
				});
			}
		} else if (this.fixed) {
			this.containerEl.style.removeProperty("width");
			placed = placeFloating(anchorRect, { width: tw, height: th }, bounds, {
				margin: opts?.edgeMargin ?? 8,
				gap: 8,
				vertical: "bottom",
			});
		} else {
			this.containerEl.style.removeProperty("width");
			placed = anchor
				? placeAnchoredCapsule(anchor, { width: tw, height: th }, bounds, { phone })
				: placeFloating(anchorRect, { width: tw, height: th }, bounds, {
					margin: opts?.edgeMargin ?? 8,
					gap: 8,
					vertical: "center",
				});
		}
		const left = placed.left;
		let top = placed.top;
		const origin = placed.origin;
		// **贴底重合**（症状③，2026-10-13 用户逐字报障）：
		// 「obsidian 工具栏显示后，工具栏的上边框和插件工具栏的下边框没有重合，
		//   这个要智能检测，然后重合，这样视觉效果更佳紧凑」。
		//
		// 「智能检测」= `hardBottomEdge`：它**实测**官方原生栏的顶边（`getBoundingClientRect`，
		// 与谁盖谁、能不能点无关），而不是拿我们自己的模型自证。判据三条，缺一不可：
		//   ① 宿主显式打开了这枚开关（md 视图；阅读器的 8px 契约不动）；
		//   ② 真的**量到**一条在场原生栏（不在场时返回 null ⇒ 保留呼吸位，绝不对着
		//      「键盘带」这个模型贴死 —— 那会在栏回来之前先留出一整条 52px 空洞）；
		//   ③ 可用区底边**就是**那条栏的顶边（差 >1.5px 说明定住底边的是容器 / 键盘，
		//      不是那条栏，此时贴死没有对象）。
		// 阴性对照 `?break=snap` 注回旧行为（恒留 8px）⇒ S 档「0 间隙」那条必须变红。
		if (this.fixed && this.snapToHardBottom && !snapBottomBreak()) {
			const hard = hardBottomEdge(this.containerEl.ownerDocument ?? document);
			if (hard != null) {
				// 换算口径：`bounds` 是**宿主本地坐标**（原点 = 宿主 box 左上），
				// 加回宿主原点才是视口 y（与 `avoidOcclusion` 里那套算法同源）。
				const hostTop = this.containerEl.parentElement?.getBoundingClientRect().top ?? 0;
				const bottomVp = hostTop + (bounds.top ?? 0) + bounds.height;
				if (Math.abs(bottomVp - hard) <= 1.5) {
					top = Math.max(bounds.top ?? 0, (bounds.top ?? 0) + bounds.height - th);
				}
			}
		}
		// 压字避让：**相交才让**（见 liftOffSelection）。不相交时 top 原值返回，
		// 既有的「贴回可用区底边 / 与官方栏重合」断言因此逐像素不变。
		if (this.fixed) top = this.liftOffSelection(left, top, tw, th);
		this.containerEl.style.left = `${left}px`;
		this.containerEl.style.top = `${top}px`;
		if (this.commentOpen) syncPhoneSheetRail(this.railHost, this.containerEl, phone ? top : null);
		this.containerEl.style.transformOrigin = origin;
		this.containerEl.addClass("is-visible");
		// 几何模型给出的落点只是「预算」，落位后再实测一次遮挡（见 avoidOcclusion）。
		// 官方快速编辑栏的追加/位移全程无事件，这是唯一与实现无关的兜底。
		this.scheduleAvoidOcclusion();
		// 首次落位：紧接着的这趟检测会落在 visibility 过渡中（occlusionCeiling 主动
		// 返回 null，不误判），再安排过渡（110ms）结束后补一趟真正的检测。
		if (firstPlacement) this.scheduleTransitionAvoid();
	}

	/** 压字避让：默认落点一动不动，**只有**工具条矩形真的压在选中的字上时才抬走。
	 *
	 *  为什么不直接改成「锚定选区」（像桌面浮层那样贴到选区上方 8px）：
	 *  ① md 侧是 `setFixed(true)` 的贴底形态，落点被 `test:comment-mobile` 与
	 *     `test:md-kb` 那组「贴回可用区底边 −8px / 与官方栏重合」断言逐像素钉着；
	 *  ② iOS 的系统选区菜单（拷贝 / 查询 气泡）就在选区正上方，贴上去会撞。
	 *  所以只加一条**局部规则**：相交才让，不相交时 top 原值返回（既有断言全绿）。
	 *
	 *  候选顺序：选区上方 → 选区下方 → 保持原样（宁可压字也不能跑到可用区外）。
	 *  阴性对照 `?break=seloverlap` 注回旧行为（恒不动）。 */
	private liftOffSelection(left: number, top: number, tw: number, th: number): number {
		if (this.commentOpen) return top; // 评论态是弹框，跟着键盘走，不许挪
		if (!selectionOverlapEnabled()) return top;
		const sel = this.obstacleRect;
		if (!sel || !(sel.width > 0) || !(sel.height > 0)) return top;
		const bounds = this.lastBounds;
		if (!bounds) return top;
		// 统一换到**视口**坐标再比：sel 是 `getBoundingClientRect()` 的原始口径，
		// 而 left/top 是宿主本地坐标（宿主原点 = 容器定位原点）。
		const host = this.containerEl.parentElement?.getBoundingClientRect();
		const hostTop = host?.top ?? 0;
		const hostLeft = host?.left ?? 0;
		const vpTop = hostTop + top;
		const vpLeft = hostLeft + left;
		const intersects = vpTop < sel.bottom && vpTop + th > sel.top
			&& vpLeft < sel.right && vpLeft + tw > sel.left;
		if (!intersects) return top;
		const gap = 8;
		const minTop = bounds.top ?? 0;
		const maxTop = minTop + bounds.height - th;
		const above = sel.top - hostTop - th - gap;
		const below = sel.bottom - hostTop + gap;
		const fits = (v: number): boolean => v >= minTop && v <= maxTop;
		if (fits(above)) return above;
		if (fits(below)) return below;
		debugLog.info("[selbar] 压字避让无解（上下都放不下），保持原落点", JSON.stringify({ top, above, below }));
		return top;
	}

	private submitComment(): void {
		if (!this.snapshot) return;
		this.actions.onComment(this.snapshot.text, this.commentInput.value.trim(), this.pickedColor);
		this.hide();
	}

	showFor(
		snapshot: SelectionSnapshot,
		anchorRect: DOMRect | null,
		bounds: Bounds,
		/** 本次选区的**视口坐标**矩形：只用于「别压住选中的字」，不作定位锚点（见 obstacleRect） */
		obstacleRect?: DOMRect | null,
	): void {
		// 新一次显示不该带着上一次悬浮留下的 AI 名单（它不是编辑态，收起无副作用）
		this.closeAiMenu();
		// 新一次划词从横滑带**最左**开始（上次滑到哪与这次无关）。只在「由隐到显」那一拍复位：
		// md 侧拖动选择时 showFor 每 ~120ms 被调一次，无条件复位会把用户正滑到一半的带子拽回去。
		if (!this.visible && this.scrollEl) this.scrollEl.scrollLeft = 0;
		// 评论编辑区展开期间，**选区事件重投**不得重置编辑态（2026-09-19 真机回归的第二条路径）。
		//
		// 移动端软键盘弹起会让官方收缩 `.app-container` → 书页回流，浏览器常把同一段选区
		// **重新上报一次**（`pointerup` 的 `setTimeout(0)` 与 `selectionchange` 的 260ms 去抖
		// 两条路）。此刻选区仍是**非空**的，所以走不到「选区被系统收走」那条守卫，会一路
		// 落到这里。旧实现无条件执行下面那串重置：
		//   `commentOpen = false` + `commentWrap.hide()`（= `display:none`）
		//   → 输入框立刻 blur（已用 Chromium 实测：`display:none` / `visibility:hidden`
		//     都会让聚焦中的 textarea 失焦）→ 软键盘刚弹起就被系统压回去；
		//   并且 `commentInput.value = ""` 把用户已经打好的评论一起清掉。
		//
		// 判据为什么可以只看 `commentOpen`：**任何**「用户重新划选另一段」的意图，其起点
		// 必然是书页 iframe 或正文空白上的 `pointerdown`，而那条路一律先经
		// `dismissFloatingOnBlankClick()` → `hide()`（编辑区已关，`commentOpen === false`）。
		// 所以编辑区还开着时收到的选区事件，只可能是同一次划选的重投，不是新意图。
		if (this.commentOpen) {
			this.snapshot = snapshot;
			this.captureSnapshotSelection(snapshot);
			this.lastAnchorRect = this.fixed ? null : anchorRect;
			this.obstacleRect = obstacleRect ?? null;
			const freshBounds = this.boundsResolver?.() ?? bounds;
			this.lastBounds = freshBounds;
			this.reposition(this.lastAnchorRect, freshBounds);
			debugLog.info("[comment] 选区事件重投已让路（评论编辑区保持展开、已输入文字保留）",
				JSON.stringify(snapshot.text.slice(0, 24)));
			return;
		}
		this.snapshot = snapshot;
		this.captureSnapshotSelection(snapshot);
		this.lastAnchorRect = this.fixed ? null : anchorRect;
		this.obstacleRect = obstacleRect ?? null;
		this.commentOpen = false;
		this.containerEl.removeClass("is-comment-open");
		this.containerEl.removeClass("is-phone-sheet");
		this.containerEl.removeClass("is-keyboard-open");
		this.containerEl.removeAttribute("role");
		this.containerEl.removeAttribute("aria-label");
		this.containerEl.style.removeProperty("width");
		// 只有「订阅之后不会马上重建」时才退订（阅读器非评论态：不再跟随几何）。
		// md 侧（repositionAlways）下面会 watchGeometry 复用同一份订阅 —— 那里每 ~120ms
		// 被 showFor 调一次，先摘后建等于每次拖动都重建 ResizeObserver/MutationObserver
		// 和一串 setTimeout 收敛阶梯（用户报障「选中文字很卡顿」的直接来源）。
		if (!this.repositionAlways) this.stopWatching();
		this.pickedColor = "yellow";
		this.commentInput.value = "";
		this.resetCommentMetrics();
		this.commentWrap.hide();
		this.barRow.removeClass("is-hidden");

		// 有供体就用现测值（选中时传入的 bounds 是当次快照，展开评论时可能已过期）
		const fresh = this.boundsResolver?.() ?? bounds;
		this.lastBounds = fresh;
		this.reposition(this.lastAnchorRect, fresh);
		// md 侧（repositionAlways）：键盘动画 / 原生栏迟到期间工具条跟着重排，
		// 否则 capture 那一刻的 bounds 会把它钉在旧位置。hide() 里统一退订。
		if (this.repositionAlways || !this.fixed) this.watchGeometry();
		if (!this.fixed) this.bindViewportEvents();
		this.notifyVisibility();
		this.refreshScrollHint();
	}

	/** 切换固定定位模式：固定后工具条不跟随选区，固定在正文区底部居中 */
	setFixed(fixed: boolean): void {
		this.fixed = fixed;
	}

	/** 「翻译」按钮显隐开关（AI 面板的选区翻译开关驱动）。连同它前面的分隔线一起
	 *  收起，避免留下两根相邻的竖线。 */
	setTranslateEnabled(enabled: boolean): void {
		if (!this.translateBtn) return;
		if (enabled) {
			this.translateBtn.show();
			this.translateDivider?.show();
		} else {
			this.translateBtn.hide();
			this.translateDivider?.hide();
		}
		this.refreshScrollHint();
	}

	/** 「批注」按钮显隐开关。**md 阅读模式必须关掉**：那里的高亮直接落成
	 *  官方 `==` 语法、没有旁车笔记，评论无处安放。连同它前面的分隔线一起收起，
	 *  避免留下一根孤零零的竖线（与 setTranslateEnabled 同款口径）。 */
	setCommentEnabled(enabled: boolean): void {
		this.commentEnabled = enabled;
		this.syncCommentButton();
	}

	private syncCommentButton(): void {
		if (!this.commentBtn) return;
		if (this.commentEnabled) {
			this.commentBtn.show();
			this.commentDivider?.show();
		} else {
			this.commentBtn.hide();
			this.commentDivider?.hide();
		}
		this.refreshScrollHint();
	}

	/** 设置划词工具条上的**自定义命令按钮**（数据见 settings.customButtons 中
	 *  showInSelbar 的项）。空数组 → 整个槽（含分隔线）摘除，DOM 回到零配置形态。
	 *
	 *  槽本身**不再自带滚动**（2026-10-14 改）：按钮挂进横滑带 `.unreader-selbar-scroll`
	 *  的末尾，与外层一起左右滑动 —— 嵌套两条横滑带时手指落在里面先滚内层、落在外层
	 *  滚外层，用户只会觉得「有时候滑不动」。按钮点击**不**统一收起工具条 ——
	 *  大多数命令（高亮/加粗等）自己会收口选区；是否隐藏交给命令本身。
	 *  `commandExists` 由视图层注入（组件不直接依赖 app.commands），返回 false 时置灰。 */
	setCustomButtons(
		buttons: Array<{ id: string; commandId: string; label: string; icon: string }>,
		onRun: (commandId: string) => void,
		commandExists?: (commandId: string) => boolean,
	): void {
		this.customWrap?.remove();
		this.customWrap = null;
		if (!buttons.length || !this.scrollEl) return;
		const wrap = this.scrollEl.createDiv({ cls: "unreader-selbar-custom-wrap" });
		wrap.createDiv({ cls: "unreader-selbar-divider" });
		const strip = wrap.createDiv({ cls: "unreader-selbar-custom" });
		for (const b of buttons) {
			const exists = commandExists ? commandExists(b.commandId) : true;
			const btn = strip.createDiv({
				cls: `unreader-selbar-btn is-custom${exists ? "" : " is-disabled"}`,
				attr: {
					"aria-label": exists ? (b.label || b.commandId) : `${b.label || b.commandId}（命令不可用）`,
					title: exists ? (b.label || b.commandId) : `命令不可用：${b.commandId}`,
					"aria-disabled": exists ? "false" : "true",
				},
			});
			setIcon(btn, b.icon || "zap");
			if (!btn.querySelector("svg")) setIcon(btn, "zap");
			btn.addEventListener("click", e => {
				e.stopPropagation();
				if (!exists) return;
				this.restoreSnapshotSelection();
				onRun(b.commandId);
			});
		}
		// 追加到横滑带末尾：自定义按钮始终位于「内置动作」之后、钉住的关闭钮之前
		this.scrollEl.appendChild(wrap);
		this.customWrap = wrap;
		this.refreshScrollHint();
	}

	/** 内容变了（按钮增减）或刚显示时重算「还能往右滑」的提示。宽度要到下一帧才落定，
	 *  所以统一走 rAF；重复排队无副作用（幂等 class 切换）。 */
	private refreshScrollHint(): void {
		window.requestAnimationFrame(() => syncRowScrollHint(this.scrollEl));
	}

	/** 设置划词工具栏上的**统一 AI 入口**名单（官方两枚 + 全部启用的自定义工具，见
	 *  AIPanel.selectionToolEntries）。实现与高亮气泡共用同一份（SelbarAiMenu）：
	 *  名单内容、开合两通道（悬浮 + 点按）与定位数学完全一致 —— 点已有高亮弹出的
	 *  工具条与划词工具条从此是同一套 AI 入口（2026-09-29 用户「共用一套代码」）。 */
	setAiTools(tools: AiToolEntry[]): void {
		this.aiMenu?.setTools(tools);
		// 入口出现/消失都会改变横滑带的余量
		this.refreshScrollHint();
	}

	private closeAiMenu(): void {
		this.aiMenu?.close();
	}

	/** 点击外置工具前恢复本次快照对应的原 Range；只在原文档里操作，不跟随全局活动窗口。 */
	private restoreSnapshotSelection(): void {
		if (this.mobileInteraction?.enabled) { this.mobileInteraction.prepareAction(); return; }
		const snapshot = this.snapshot;
		const range = this.selectionRange;
		if (!snapshot || !range) return;
		try {
			if (range.startContainer.ownerDocument !== snapshot.doc || range.endContainer.ownerDocument !== snapshot.doc) return;
			const selection = snapshot.doc.getSelection();
			if (!selection) return;
			const normalize = (value: string): string => value.replace(/\s+/g, " ").trim();
			if (!selection.isCollapsed && normalize(selection.toString()) === normalize(snapshot.text)) return;
			selection.removeAllRanges();
			selection.addRange(range.cloneRange());
		} catch { /* 书页 frame 已卸载时仍可使用冻结文本与宿主定位快照 */ }
	}

	private captureSnapshotSelection(snapshot: SelectionSnapshot): void {
		try {
			const selection = snapshot.doc.getSelection();
			this.selectionRange = selection && !selection.isCollapsed && selection.rangeCount
				? selection.getRangeAt(0).cloneRange()
				: null;
		} catch { this.selectionRange = null; }
	}

	hide(): void {
		// relocate 每帧调用：已经收干净时直接返回。下面每个 removeClass/removeProperty 都会
		// 碰样式或 class，空转时纯噪声（guard 不改变任何可观察状态：三个条件覆盖了 hide 的全部副作用）。
		if (!this.snapshot && !this.commentOpen && !this.visible) return;
		// 工具条一收，悬浮 AI 名单必须一起收：它是工具条的子元素，留下会浮在正文上
		this.closeAiMenu();
		// 取证：只有在**编辑区还开着**的时候收起才算故障路径 —— 它会 `visibility:hidden`
		// 掉承载输入框的容器，移动端软键盘随即被系统收走。带上调用栈，真机日志可直接指认
		// 是哪条路径动的手（正常出口：取消 / 关闭 / Esc / 点正文空白 / 点别处高亮 / 全沉浸）。
		if (this.commentOpen) debugLog.info("[comment] hide() 在编辑评论期间收起工具条 ←", new Error("fold"));
		this.snapshot = null;
		this.selectionRange = null;
		this.lastAnchorRect = null;
		this.lastBounds = null;
		this.commentOpen = false;
		this.containerEl.removeClass("is-comment-open");
		this.containerEl.removeClass("is-phone-sheet");
		this.containerEl.removeClass("is-keyboard-open");
		this.containerEl.removeAttribute("role");
		this.containerEl.removeAttribute("aria-label");
		this.stopWatching();
		this.unbindViewportEvents();
		if (this.commentInput) {
			this.commentInput.value = "";
			this.resetCommentMetrics();
		}
		this.commentWrap?.hide();
		this.barRow?.removeClass("is-hidden");
		this.containerEl.removeClass("is-visible");
		this.containerEl.style.removeProperty("transform-origin");
		this.containerEl.style.removeProperty("width");
		this.notifyVisibility();
	}

	get visible(): boolean {
		return this.containerEl.hasClass("is-visible");
	}

	/** 评论编辑区是否展开（其间用户可能正在打字、软键盘可能正弹着）。
	 *
	 *  readerView 的「背景活动」路径（relocate / 书页滚动 / 选区被系统收走）据此让路：
	 *  收起容器会把正在编辑的输入框一起 blur 掉 —— 移动端表现为软键盘弹起又立刻被压回去
	 *  （用户报的「划线时键盘闪一下就没法标注了」）。 */
	get isCommentOpen(): boolean {
		return this.commentOpen;
	}
}

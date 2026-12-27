import { bindSelectionAction, createSelectionIcon } from "./selectionAction";
import { setIcon, Notice } from "obsidian";
import { HIGHLIGHT_COLORS, highlightColorOf } from "../types";
import type { AiToolEntry } from "../types";
import * as debugLog from "../core/debugLog";
import {
	isPhoneSheet,
	keyboardOpen,
	localAnchor,
	bindCommentGrowth,
	fitCommentPanel,
	phoneSheetBounds,
	SelbarAiMenu,
	syncPhoneSheetRail,
	syncRowScrollHint,
} from "./selectionToolbar";
import {
	placeAnchoredCapsule,
	placeAnchoredPanel,
	placeFloating,
	type Bounds,
} from "./floatingPlacement";
import { nativeBarOverlapTop, subscribeKeyboardGeometry } from "./keyboardInset";

export interface HighlightPopoverTarget {
	id: number
	anchor: string
	text: string
	color: string
	comment: string
}

export interface HighlightPopoverActions {
	avoidNativeBars?: boolean
	onColor: (id: number, colorName: string) => void
	onDelete: (id: number) => void
	onComment: (id: number, comment: string) => void | Promise<boolean>
	/** 统一 AI 入口名单里点中某项：按 id 转给 AI 面板运行（与划词工具栏同一条路）。
	 *  点高亮时 readerView 已自动选中整块高亮文本（handleAnnotationClick），选区作用域
	 *  的工具照常能拿到文字。 */
	/** 第二参 = 高亮文本本身：iPad 触摸点按后活选区会塌，直接把气泡缓存的文本递到面板。 */
	onRunAiTool?: (id: string, text: string) => void
}

/**
 * 点击已有高亮后弹出的浮窗：与 SelectionToolbar 保持完全一致的工具条形态与定位。
 * - 不展示高亮原文（与正文重复，且会导致浮窗过高）
 * - 结构与 SelectionToolbar 对齐：复制 + 统一 AI 入口（共用 SelbarAiMenu）+ 颜色点 +
 *   评论/删除，评论为可展开输入区
 * - 定位与划词工具条共用 UNagent 胶囊数学：桌面贴选区右上，手机左右优先、
 *   放不下才落角落；批注面板桌面贴选区，手机改为全宽底部 sheet。
 */
export class HighlightPopover {
	readonly containerEl: HTMLElement;
	private actions: HighlightPopoverActions;
	private target: HighlightPopoverTarget | null = null;
	private barRow!: HTMLElement;
	/** 横滑带（与划词工具条同一套形态，见 render 的注释） */
	private scrollEl!: HTMLElement;
	/** 统一 AI 入口（与划词工具栏共用同一份实现，见 SelbarAiMenu） */
	private aiMenu: SelbarAiMenu | null = null;
	/** 阴性对照（`?legacy-no-ai-popover=1`）：高亮气泡不挂 AI 入口 = 本特性之前的形态，
	 *  「气泡带 AI 入口」的探针断言在阴性档必须变红（接缝先例 = aiPanel 的 legacy 档）。 */
	private readonly aiDisabled = typeof window !== "undefined"
		&& new URLSearchParams(window.location.search).has("legacy-no-ai-popover");
	private commentWrap!: HTMLElement;
	private commentInput!: HTMLTextAreaElement;
	/** 批注标题（「批注 N」）。 */
	private commentTitle!: HTMLElement;
	private commentBtn!: HTMLElement;
	private lastAnchorRect: DOMRect | null = null;
	private lastBounds: Bounds | null = null;
	/** 评论编辑区是否展开（只有展开时才需要「贴键盘」重排与高度压缩） */
	private commentOpen = false;
	private savingComment = false;
	/** bounds 现测供体（readerView 注入）。与 SelectionToolbar 同因：键盘弹起时官方收缩
	 *  `.app-container`，用展开前的旧 bounds 定位会让编辑区停在键盘下面被裁掉。 */
	private boundsResolver: (() => Bounds) | null = null;
	private unwatchGeometry: (() => void) | null = null;
	/** 选区期间共用左缘功能轨的挂载槽（与 SelectionToolbar 同构：
	 *  按钮全部纵向排进轨内，正文上不再浮任何工具条）。 */
	private railHost: HTMLElement | null = null;
	private homeParent: HTMLElement | null = null;
	private railMounted = false;
	/** 显隐上报（`(visible, inRailMode)`）。宿主据此切换功能轨的选区模式 ——
	 *  与划词工具条共用同一条 `sideNav.setSelectionMode` 口径。 */
	private visibilityListener: ((visible: boolean, inRailMode: boolean) => void) | null = null;

	/** 把高亮编辑工具条接入侧边功能轨。DOM 只创建一次，显示期间挂进轨内、收起后归位。 */
	setRailHost(host: HTMLElement | null): void {
		if (host !== this.railHost) syncPhoneSheetRail(this.railHost, this.containerEl, null);
		this.railHost = host;
		this.syncRailMount();
	}

	setOnVisibilityChange(fn: ((visible: boolean, inRailMode: boolean) => void) | null): void {
		this.visibilityListener = fn;
	}

	private syncRailMount(): void {
		// 评论编辑卡不挂轨：轨宽只有一枚按钮，塞不进输入框。编辑卡独立浮在正文上，
		// 轨本身恢复原按钮组（与 SelectionToolbar.openCommentEditor 的注释同款）。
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

	/** 设置**统一 AI 入口**名单（官方两枚 + 全部启用的自定义工具，见
	 *  AIPanel.selectionToolEntries）。实现与划词工具栏共用同一份（SelbarAiMenu）：
	 *  点已有高亮弹出的工具条与划词工具条是同一套入口、同一套行为。名单为空整块收起。 */
	setAiTools(tools: AiToolEntry[]): void {
		if (this.aiDisabled) return;
		this.aiMenu?.setTools(tools);
		// 入口出现/消失都会改变横滑带的余量
		window.requestAnimationFrame(() => syncRowScrollHint(this.scrollEl));
	}

	private watchGeometry(): void {
		this.stopWatching();
		this.unwatchGeometry = subscribeKeyboardGeometry(this.containerEl.parentElement, () => {
			this.replaceWithFreshBounds();
		});
	}

	private stopWatching(): void {
		const fn = this.unwatchGeometry;
		this.unwatchGeometry = null;
		if (fn) fn();
	}

	/** 用现测 bounds 重排（键盘动画期间会被多次调用，内部按帧合并） */
	private replaceWithFreshBounds(): void {
		if (!this.commentOpen && !this.visible) return;
		const bounds = this.boundsResolver?.() ?? this.lastBounds;
		if (!bounds) return;
		this.reposition(this.lastAnchorRect, bounds);
	}

	constructor(actions: HighlightPopoverActions) {
		this.actions = actions;
		this.containerEl = createDiv();
		this.containerEl.className = "unreader-highlight-popover";
		this.render();
		this.hide();
		this.containerEl.addEventListener("pointerdown", e => e.stopPropagation());
	}

	private render(): void {
		this.containerEl.empty();

		// 与划词工具条同一套形态（2026-10-14）：一行两区 —— 左 = 横滑带
		// `.unreader-selbar-scroll`（按钮多了左右滑，不换行），右 = `.unreader-selbar-pinned`
		// 钉住区（分隔线 + AI 入口 + 关闭钮）。AI 入口钉住还有一个技术原因：它的悬浮名单
		// 是向上/下溢出工具条的浮层，而横滑带是滚动容器，住进去会被裁掉。
		this.barRow = this.containerEl.createDiv({ cls: "unreader-selbar-row" });
		this.scrollEl = this.barRow.createDiv({ cls: "unreader-selbar-scroll" });

		const copyBtn = this.scrollEl.createDiv({
			cls: "unreader-selbar-btn",
			attr: { "aria-label": "复制高亮文字" },
		});
		setIcon(copyBtn, "copy");
		bindSelectionAction(copyBtn, () => {
			if (!this.target?.text) {
				new Notice("无可复制的文本");
				return;
			}
			void navigator.clipboard
				.writeText(this.target.text)
				.then(() => new Notice("已复制"))
				.catch(() => new Notice("复制失败"));
		});

		this.scrollEl.createDiv({ cls: "unreader-selbar-divider" });

		for (const c of HIGHLIGHT_COLORS) {
			const dot = this.scrollEl.createDiv({
				cls: "unreader-selbar-dot",
				attr: { "aria-label": `高亮（${c.label}）`, "data-color": c.name },
			});
			dot.style.backgroundColor = highlightColorOf(c.name).replace(/[\d.]+\)$/, "1)");
			bindSelectionAction(dot, () => {
				if (!this.target || this.target.color === c.name) return;
				this.target.color = c.name;
				this.barRow.querySelectorAll(".unreader-selbar-dot.is-active").forEach(el => el.removeClass("is-active"));
				dot.addClass("is-active");
				this.actions.onColor(this.target.id, c.name);
			});
		}

		this.scrollEl.createDiv({ cls: "unreader-selbar-divider" });

		const commentBtn = createSelectionIcon(this.scrollEl, "unreader-selbar-comment-entry", "批注");
		setIcon(commentBtn, "message-square-plus");
		bindSelectionAction(commentBtn, () => {
			this.openCommentEditor();
		});
		this.commentBtn = commentBtn;

		const deleteBtn = this.scrollEl.createDiv({
			cls: "unreader-selbar-btn",
			attr: { "aria-label": "删除高亮" },
		});
		setIcon(deleteBtn, "trash-2");
		deleteBtn.addEventListener("click", e => {
			e.stopPropagation();
			if (this.target) this.actions.onDelete(this.target.id);
			this.hide();
		});

		// ---- 钉住区：不进横滑带，横滑时纹丝不动 ----
		const pinned = this.barRow.createDiv({ cls: "unreader-selbar-pinned" });
		pinned.createDiv({ cls: "unreader-selbar-divider" });

		// 统一 AI 入口：与划词工具栏共用同一份实现（SelbarAiMenu）——点已有高亮弹出的
		// 工具条也要有 AI 入口（2026-09-29 用户报「高亮点击之后不会出现那个 AI 工具栏，
		// 又是一个不一致的点」）。名单为空时整块收起，与划词工具条行为一致。
		if (!this.aiDisabled) {
			// 点击瞬间读取当前高亮文本（this.target 在点击时仍是本次气泡的目标）
			this.aiMenu = new SelbarAiMenu(this.containerEl, id => this.actions.onRunAiTool?.(id, this.target?.text ?? ""));
			pinned.appendChild(this.aiMenu.el);
		}

		const closeBtn = pinned.createDiv({ cls: "unreader-selbar-btn", attr: { "aria-label": "关闭" } });
		setIcon(closeBtn, "x");
		bindSelectionAction(closeBtn, () => {
			this.hide();
		});

		this.scrollEl.addEventListener("scroll", () => {
			this.aiMenu?.close();
			syncRowScrollHint(this.scrollEl);
		}, { passive: true });

		this.commentWrap = this.containerEl.createDiv({ cls: "unreader-selbar-comment" });
		this.commentWrap.hide();

		// 与 UNagent 同一套标题行 + 输入区：保存 / 删除 / 关闭都在标题行。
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
		const headerDeleteBtn = actions.createEl("button", {
			cls: "unreader-comment-action unreader-comment-delete",
			attr: { type: "button", "aria-label": "删除批注", title: "删除" },
		});
		setIcon(headerDeleteBtn, "trash-2");
		headerDeleteBtn.addEventListener("click", e => {
			e.stopPropagation();
			if (this.target) this.actions.onDelete(this.target.id);
			this.hide();
		});
		const dialogCloseBtn = actions.createEl("button", {
			cls: "unreader-comment-action unreader-comment-close",
			attr: { type: "button", "aria-label": "关闭", title: "关闭" },
		});
		setIcon(dialogCloseBtn, "x");
		dialogCloseBtn.addEventListener("click", e => {
			e.stopPropagation();
			this.closeCommentEditor();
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
				this.closeCommentEditor();
			}
		});
	}

	private syncDots(): void {
		if (!this.target || !this.barRow) return;
		this.barRow.querySelectorAll(".unreader-selbar-dot").forEach(el => {
			const name = (el as HTMLElement).getAttribute("data-color");
			el.toggleClass("is-active", name === this.target!.color);
		});
		const hasComment = !!this.target.comment.trim();
		setIcon(this.commentBtn, hasComment ? "message-square-text" : "message-square-plus");
		const label = hasComment ? "查看批注" : "批注";
		this.commentBtn.setAttribute("aria-label", label);
		this.commentBtn.setAttribute("title", label);
	}

	private openCommentEditor(): void {
		if (!this.target) return;
		// 展开批注面板前收起 AI 名单（与 SelectionToolbar.openCommentEditor 同款）：
		// 名单浮在面板之上会挡住标题行。
		this.aiMenu?.close();
		this.commentInput.value = this.target.comment ?? "";
		// 批注态：桌面 320px 贴选区浮层，手机全宽底部 sheet。
		this.containerEl.addClass("is-comment-open");
		this.containerEl.setAttribute("role", "dialog");
		this.containerEl.setAttribute("aria-label", "批注");
		this.commentTitle.setText(`批注 ${this.target.id}`);
		this.commentOpen = true;
		this.syncCommentPresentation();
		// 评论卡要宽度，退出轨内：先摘回原宿主并让轨恢复原按钮组，再按浮动态定位。
		this.syncRailMount();
		this.notifyVisibility();
		this.commentWrap.show();
		this.barRow.addClass("is-hidden");
		const place = (): void => {
			const bounds = this.boundsResolver?.() ?? this.lastBounds;
			if (!bounds) return;
			this.reposition(this.lastAnchorRect, bounds);
		};
		// 先按展开态排一次，再挂键盘订阅：focus 会拉起键盘 → 官方收缩容器 → 必须跟着重排
		place();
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

	/** 清掉 `fitCommentPanel` 写下的内联尺寸。 */
	private resetCommentMetrics(): void {
		syncPhoneSheetRail(this.railHost, this.containerEl, null);
		this.commentInput?.style.removeProperty("height");
		this.commentInput?.style.removeProperty("min-height");
		this.commentInput?.style.removeProperty("max-height");
	}

	private closeCommentEditor(): void {
		this.commentOpen = false;
		this.containerEl.removeClass("is-comment-open");
		this.containerEl.removeClass("is-phone-sheet");
		this.containerEl.removeClass("is-keyboard-open");
		this.containerEl.removeAttribute("role");
		this.containerEl.removeAttribute("aria-label");
		this.containerEl.style.removeProperty("width");
		this.stopWatching();
		this.commentWrap.hide();
		this.barRow.removeClass("is-hidden");
		this.resetCommentMetrics();
		const bounds = this.boundsResolver?.() ?? this.lastBounds;
		if (bounds) this.reposition(this.lastAnchorRect, bounds);
		this.notifyVisibility();
	}

	private submitComment(): void {
		const target = this.target;
		if (!target || this.savingComment) return;
		const next = this.commentInput.value.trim();
		const save = this.actions.onComment(target.id, next);
		const finish = () => {
			if (this.target !== target || !this.commentOpen) return;
			target.comment = next;
			this.closeCommentEditor();
		};
		if (!save) { finish(); return; }
		this.savingComment = true;
		void save.then(ok => { if (ok) finish(); })
			.catch(() => new Notice("评论未保存，请重试"))
			.finally(() => { this.savingComment = false; });
	}

	private reposition(anchorRect: DOMRect | null, bounds: Bounds): void {
		// 轨内模式：位置交给功能轨的纵向布局，这里一个像素都不算。
		// 与 SelectionToolbar.reposition 的早退同源 —— 两条工具条共用同一枚挂载槽。
		if (this.railHost && !this.commentOpen) {
			this.containerEl.addClass("is-rail-mode");
			this.containerEl.addClass("is-visible");
			this.syncRailMount();
			return;
		}
		if (!this.containerEl.hasClass("is-visible")) this.containerEl.addClass("is-measuring");
		this.containerEl.addClass("is-visible");
		const doc = this.containerEl.ownerDocument;
		const phone = isPhoneSheet(doc);
		const hostEl = this.containerEl.parentElement;
		const layoutBounds = this.commentOpen && phone
			? phoneSheetBounds(hostEl, bounds)
			: bounds;
		if (this.commentOpen) {
			this.syncCommentPresentation();
			fitCommentPanel(this.containerEl, this.commentInput, layoutBounds.height);
		}
		const tw = this.containerEl.offsetWidth || 260;
		let th = this.containerEl.offsetHeight || 44;
		this.containerEl.removeClass("is-measuring");
		const anchor = localAnchor(anchorRect, hostEl);
		const place = (): { left: number; top: number; origin: string } => {
			if (this.commentOpen) {
				if (phone) {
					const width = Math.max(0, layoutBounds.width);
					this.containerEl.style.width = `${width}px`;
					return {
						left: layoutBounds.left ?? 0,
						top: (layoutBounds.top ?? 0) + Math.max(0, layoutBounds.height - th),
						origin: "center bottom",
					};
				}
				this.containerEl.style.removeProperty("width");
				return placeAnchoredPanel(anchor, { width: tw, height: th }, bounds, { gap: 8, margin: 8 });
			}
			this.containerEl.style.removeProperty("width");
			return anchor
				? placeAnchoredCapsule(anchor, { width: tw, height: th }, bounds, { phone })
				: placeFloating(anchorRect, { width: tw, height: th }, bounds, {
					margin: 8,
					gap: 8,
					vertical: "bottom",
				});
		};
		let placement = place();
		const host = hostEl?.getBoundingClientRect();
		if (this.commentOpen && !phone && this.actions.avoidNativeBars && host) {
			// 悬浮底栏可能没有贴住宿主底边；按评论卡的真实落点检查是否相交。
			const left = host.left + placement.left;
			const top = host.top + placement.top;
			const ceiling = nativeBarOverlapTop({
				left, top, right: left + tw, bottom: top + th,
			}, this.containerEl.ownerDocument);
			if (ceiling !== null) {
				const height = Math.max(0, Math.min(bounds.height, ceiling - host.top - (bounds.top ?? 0)));
				fitCommentPanel(this.containerEl, this.commentInput, height);
				th = this.containerEl.offsetHeight || th;
				placement = placeAnchoredPanel(anchor, { width: tw, height: th }, { ...bounds, height }, { gap: 8, margin: 8 });
			}
		}
		this.containerEl.style.left = `${placement.left}px`;
		this.containerEl.style.top = `${placement.top}px`;
		if (this.commentOpen) syncPhoneSheetRail(this.railHost, this.containerEl, phone ? placement.top : null);
		this.containerEl.style.transformOrigin = placement.origin;
		this.containerEl.addClass("is-visible");
	}

	showFor(
		target: HighlightPopoverTarget,
		anchorRect: DOMRect | null,
		bounds: Bounds,
		focusComment = false,
	): void {
		// 新一次显示不该带着上一次悬浮留下的 AI 名单（它不是编辑态，收起无副作用）
		this.aiMenu?.close();
		// 评论编辑区展开期间，**同一条高亮的选区/定位事件重投**不得重置编辑态
		// （机理与判据同 `SelectionToolbar.showFor`：重置会 `commentWrap.hide()` =
		// `display:none` → 输入框 blur → 移动端软键盘刚弹起就被压回去，且已输入文字被清）。
		// `focusComment` 显式要求（重新）展开编辑区时一律放行 —— 那是调用方的明确意图。
		if (!focusComment && this.commentOpen && this.target && this.target.id === target.id) {
			this.target = { ...target };
			this.lastAnchorRect = anchorRect;
			const freshBounds = this.boundsResolver?.() ?? bounds;
			this.lastBounds = freshBounds;
			this.reposition(anchorRect, freshBounds);
			debugLog.info("[comment] 高亮浮窗的选区事件重投已让路（评论编辑区保持展开）", String(target.id));
			return;
		}
		this.target = { ...target };
		if (!this.barRow) this.render();
		this.syncDots();
		// 上一次留下的评论态（is-comment-open / 输入框内联尺寸）必须先清干净：
		// 带着它进轨会被 syncRailMount 挡在轨外，工具条就变成「点了高亮却什么都不出现」。
		this.commentOpen = false;
		this.containerEl.removeClass("is-comment-open");
		this.containerEl.removeClass("is-phone-sheet");
		this.containerEl.removeClass("is-keyboard-open");
		this.containerEl.removeAttribute("role");
		this.containerEl.removeAttribute("aria-label");
		this.containerEl.style.removeProperty("width");
		this.stopWatching();
		this.commentWrap.hide();
		this.barRow.removeClass("is-hidden");
		this.commentInput.value = this.target.comment ?? "";
		this.resetCommentMetrics();

		this.lastAnchorRect = anchorRect;
		// 有供体就用现测值：侧栏触发 / 展开评论时键盘已经弹起，传入的 bounds 可能已过期
		const fresh = this.boundsResolver?.() ?? bounds;
		this.lastBounds = fresh;
		this.reposition(anchorRect, fresh);
		this.watchGeometry();
		// 落位后立刻上报一次：宿主据此把功能轨切进选区模式（或从评论卡回来时切回轨内）
		this.notifyVisibility();
		// 横滑提示随内容/宽度落定后再算一次（与划词工具条同一份实现）
		window.requestAnimationFrame(() => syncRowScrollHint(this.scrollEl));

		if (focusComment) this.openCommentEditor();
	}

	hide(): void {
		// 同 SelectionToolbar.hide：relocate 每帧调用，已经收干净时直接返回（三个条件覆盖全部副作用）。
		if (!this.target && !this.commentOpen && !this.visible) return;
		// 工具条一收，悬浮 AI 名单必须一起收：它是工具条的子元素，留下会浮在正文上
		this.aiMenu?.close();
		// 取证同 SelectionToolbar.hide：编辑区还开着时被后台路径收起 = 软键盘被压回去的真凶。
		if (this.commentOpen) debugLog.info("[comment] hide() 在编辑评论期间收起高亮浮窗 ←", new Error("fold"));
		this.target = null;
		this.lastAnchorRect = null;
		this.lastBounds = null;
		this.commentOpen = false;
		this.containerEl.removeClass("is-comment-open");
		this.containerEl.removeClass("is-phone-sheet");
		this.containerEl.removeClass("is-keyboard-open");
		this.containerEl.removeAttribute("role");
		this.containerEl.removeAttribute("aria-label");
		this.stopWatching();
		if (this.commentInput) {
			this.commentInput.value = "";
			this.resetCommentMetrics();
		}
		this.commentWrap?.hide();
		this.barRow?.removeClass("is-hidden");
		this.containerEl.removeClass("is-visible");
		this.containerEl.style.removeProperty("transform-origin");
		this.containerEl.style.removeProperty("width");
		// 收起 = 离开轨内：宿主据此让功能轨回到原按钮组
		this.notifyVisibility();
	}

	get visible(): boolean {
		return this.containerEl.hasClass("is-visible");
	}

	/** 当前正在编辑的高亮 anchor（气泡没开时为 null）。
	 *
	 *  宿主用它区分两种「气泡可见时的选区变化」：
	 *  - 选区仍落在**这条高亮自身**上（点高亮时自动选中整块触发的 selectionchange）
	 *    → 气泡优先，划词工具条必须让路；
	 *  - 选区落在**别处**（用户划了新词）→ 那是新的一次标注动作，先收气泡再出划词工具条。 */
	get currentAnchor(): string | null {
		return this.target?.anchor ?? null;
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

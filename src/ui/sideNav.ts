import { openFloatingPanel, closeFloatingPanel } from "./floatingPanel";
import { placeGrowingPopover, watchGrowingPopover, resetPopoverPlacement } from "./growingPopover";
import { floatingBottomInset, isKeyboardOpen, subscribeKeyboardGeometry } from "./keyboardInset";
import { setIcon, Platform } from "obsidian";

import type { NavEntryModel } from "../core/engineAdapter";
import { ownerDocumentOf } from "../core/domRealm";

/**
 * 左右双轨导航：
 * - navEl：右缘章节轨 —— 一条短横对应一章（从右缘向左生长，长度编码层级、
 *   间距固定、整体半透明），悬停 / 触屏点按弹出全量章节面板；悬停某条短横时
 *   面板里对应行同步高亮并滚到中央。条数超出「阅读区高度 3/4」时轨道内部滚动，
 *   当前章短横按「先下移、能居中后固定居中、到边缘再继续下移」的规则跟随。
 * - actionsEl：左下功能轨 —— 目录 / 返回 / 标记 / 外观等图标按钮。
 * - backEl：右下角返回按钮（智能显隐）
 */
export class SideNav {
	readonly navEl: HTMLElement;
	readonly actionsEl: HTMLElement;
	readonly backEl: HTMLElement;
	private backEnabled?: boolean;

	private nodesEl!: HTMLElement;
	private stopGrowth: (() => void) | null = null;
	private clusterEl!: HTMLElement;
	/** 悬停通路桥：短横轨与目录面板之间那条 22u 宽的缝（见 styles.css 该段）。
	 *  只为「鼠标从短横平移到面板」保留 hover，不承载任何交互。 */
	private bridgeEl!: HTMLElement;
	/** 当前设备是否有 hover 能力（构造时读一次）。触屏走「短横 = 激活 + 划动预览」，
	 *  hover 设备走「短横 = 悬停预览 / 点击直接跳转」。 */
	private hoverable = false;
	/** 最近一次 pointer 输入的真实类型。iPad 外接鼠标/触控板时，系统的 primary
	 *  pointer 仍是手指（`matchMedia("(hover: hover)")` 为 false），但鼠标悬停与
	 *  点击会照常派发 `pointerType === "mouse"`。悬停开面板、短横点击语义都必须
	 *  按这个真实输入判断，不能只信构造时那一次设备能力探测。 */
	private lastPointerType: string | null = null;
	/** 触屏正在划动短横轨（pointerdown→pointerup 之间） */
	private touchScrub = false;
	private chapterNodes: HTMLElement[] = [];
	private panelRows: HTMLElement[] = [];
	private previewRow: HTMLElement | null = null;
	private panelEl: HTMLElement | null = null;
	private panelListenerDoc: Document | null = null;
	private actionsListenerDoc: Document | null = null;
	private actionsPanel!: HTMLElement;
	private pinTrigger!: HTMLElement;

	private entries: NavEntryModel[] = [];
	private onSelect: ((entry: NavEntryModel) => void) | null = null;
	private activeIndex = -1;
	/** navKey → 条目下标缓存（relocate 每帧走 setActive，原实现每帧 findIndex 一遍 O(N)） */
	private activeLookup: Map<number, number> | null = null;
	/** 当前挂着 is-active / --p 的节点。任何时刻至多一个，改活跃章时只动这两处引用，
	 *  不再每帧 querySelectorAll 全量节点（长书几百个节点时这是实打实的每帧开销）。 */
	private activeNodeEl: HTMLElement | null = null;
	private progressNodeEl: HTMLElement | null = null;
	private open = false;
	private buttonPinned = false;
	/** 右缘章节短横轨显隐（随外观/预设；隐藏时目录面板仍可由按钮/命令唤起） */
	private railVisible = true;
	private counts = new Map<number, number>();
	// 目录面板锚点：rail=右缘章节轨旁（悬停/命令/自动展开），actions=左缘功能按钮排旁（按钮唤出）
	private panelAnchor: "rail" | "actions" = "rail";
	private tocTrigger: HTMLElement | null = null;
	/** 当前章内部阅读进度 0-1，显示为**当前章短横内部的填充**（替代原全宽底部细条） */
	private chapterProgress = 0;
	/** 「章节进度」外观开关（关掉则当前章短横退回纯高亮，不显示填充） */
	private chapterProgressOn = true;

	/** 目录面板开 / 合（含换锚）回调：宿主用它同步功能轨上「目录」按钮的「作用中」高亮。
	 *  挂在面板内部而不是宿主各调用点 —— `syncPanelOpenState` 是开合的唯一收口
	 *  （hover 展开、按钮唤出、行点击、点外面关闭都汇到它）。 */
	onPanelOpenChange: ((open: boolean) => void) | null = null;

	private hostPanelOpen = false;
	private modalOpen = false;
	private modalObserver: MutationObserver | null = null;
	private pinStorageKey: string | null = null;

	constructor() {
		this.navEl = createDiv();
		this.navEl.className = "unreader-nav is-empty";
		// 右缘章节短横轨默认显示，随「浮动目录条」开关（is-rail-off）显隐
		try {
			if (Platform.isMobile || Platform.isIosApp || Platform.isAndroidApp) {
				this.navEl.addClass("is-mobile");
			}
		} catch { /* ignore */ }

		// **原生 swipe 的官方退出开关**（obsidian.asar 的 `Rm` 识别器：touchstart 时从
		// targetNode 往上逐级找祖先，任一元素带 `data-ignore-swipe` 就整条手势不认）。
		// 右缘浮动目录轨上「按住下滑/上滑」是插件自己的划动预览，若不退出，Obsidian 的
		// 原生下滑手势会同时触发（用户报的「按住浮动目录向下时，面板跟着预览，但原生
		// 下滑快速打开目录也一起叠加」）。轨只有 32u 宽、且那一片区域本就是本插件的独占
		// 交互面（点按/划动/预览全在这里），退出原生手势没有副作用 —— 而**不能**把这条
		// 属性挂到 .unreader-root 上：那会把「正文区横滑开侧栏」的原生手势一并废掉。
		this.nodesEl = this.navEl.createDiv({
			cls: "unreader-nav-nodes",
			attr: { "data-ignore-swipe": "true" },
		});
		// 悬停开/关面板按 **pointerType** 判断，而不是只看 `(hover: hover)`：
		// iPad 外接鼠标/触控板时媒体查询仍可能报「无 hover」，但鼠标会正常派发
		// `pointerenter/leave`（pointerType=mouse）。触屏合成的 enter/leave 带
		// pointerType=touch，在这里被忽略 —— 手指仍走「点一下开 / 点外面关」，
		// 不会出现面板刚打开就被合成 mouseleave 关掉的问题。
		try { this.hoverable = window.matchMedia?.("(hover: hover)")?.matches ?? false; } catch { this.hoverable = false; }
		this.nodesEl.addEventListener("pointerenter", e => {
			this.lastPointerType = e.pointerType;
			if (e.pointerType !== "mouse") return;
			if (!this.railVisible) return;
			this.openPanel();
		});
		this.nodesEl.addEventListener("pointerleave", e => {
			if (e.pointerType !== "mouse") return;
			this.setPanel(false);
		});
		this.nodesEl.addEventListener("contextmenu", e => e.preventDefault());
		this.nodesEl.addEventListener("pointerdown", e => {
			this.lastPointerType = e.pointerType;
			if (e.pointerType !== "touch") return;
			const target = e.target as HTMLElement;
			if (target.closest(".unreader-nav-panel")) return;
			if (target.closest(".unreader-nav-bridge")) return;
			this.openAtRail();
			if (!this.hoverable) {
				// 触屏：按下即「激活面板 + 把摸到的那条带进面板」。
				// 触屏没有 hover 可以二次确认，短横离面板又只有十几像素，
				// 直接跳转太容易误触 —— 跳转只能点面板里的行（用户 2026-09-13 的报点）。
				this.touchScrub = true;
				this.previewTouchAt(e.clientX, e.clientY);
			}
		});
		// 划动短横轨 = 桌面「悬停 + 上下移动」：面板预览跟着指尖走，同样不跳转。
		// 触屏指针有**隐式捕获**，指尖划出轨道后 pointermove 仍会派发到这里，
		// 所以只需按坐标判「指尖下是不是一条短横」，划出去就保持上一个预览。
		if (!this.hoverable) {
			this.nodesEl.addEventListener("pointermove", e => {
				if (e.pointerType !== "touch" || !this.touchScrub) return;
				this.previewTouchAt(e.clientX, e.clientY);
			});
			const endScrub = (e: PointerEvent): void => {
				if (e.pointerType === "touch") this.touchScrub = false;
			};
			this.nodesEl.addEventListener("pointerup", endScrub);
			this.nodesEl.addEventListener("pointercancel", endScrub);
		}

		// 章节短横轨：只有「一章一短横」，不再挂载上下步进箭头
		// （原 up/down step 按钮已按设计移除，逐章步进改由目录面板点击完成）
		// —— 悬停通路桥：补在短横轨与目录面板之间那条缝上（见 styles.css 该段）。
		// DOM 上必须排在 cluster **之前**：两者都是定位元素、z-index 同为 auto，
		// 命中顺序按 DOM 顺序走 —— 短横的命中盒（含 ::before 外扩 3u）必须压在桥上，
		// 否则面板一开、桥一激活，短横的悬停联动与点按跳转就被桥吞掉。
		// 激活态由 nodesEl 上的 is-panel-live 收口（面板未开时它完全隐形）。
		this.bridgeEl = this.nodesEl.createDiv({ cls: "unreader-nav-bridge" });
		this.bridgeEl.setAttribute("aria-hidden", "true");
		this.clusterEl = this.nodesEl.createDiv({ cls: "unreader-nav-cluster" });

		this.actionsEl = createDiv();
		this.actionsEl.className = "unreader-actions";
		this.actionsPanel = this.actionsEl.createDiv({ cls: "unreader-actions-panel" });
		const trigger = this.actionsEl.createDiv({ cls: "unreader-actions-trigger", attr: { "aria-label": "展开阅读工具按钮组", title: "展开阅读工具按钮组" } });
		setIcon(trigger, "ellipsis");
		trigger.addEventListener("click", e => {
			e.stopPropagation();
			this.actionsEl.toggleClass("is-expanded", !this.actionsEl.hasClass("is-expanded"));
		});

		this.actionsEl = createDiv();
		this.actionsEl.className = "unreader-actions";
		// 功能轨服务的是书签、侧栏、外观、AI 等操作，不依赖这本书有没有目录。
		// `renderEntries([])` 只代表没有章节短横，不能因此把整组操作按钮藏掉。
		this.actionsEl.addClass("is-visible");
		this.actionsPanel = this.actionsEl.createDiv({ cls: "unreader-actions-panel" });
		this.pinTrigger = this.actionsEl.createDiv({ cls: "unreader-actions-trigger", attr: { "aria-label": "钉住按钮组（保持显示）", title: "钉住按钮组（保持显示）" } });
		setIcon(this.pinTrigger, "pin");
		this.pinTrigger.addEventListener("click", e => {
			e.stopPropagation();
			this.toggleActionsPin();
		});
		// 与右缘轨道悬停行为统一：鼠标离开「按钮框 + 目录面板」区域后
		// 自动关闭面板，按钮框随之回到半隐藏待悬停态。
		// 面板是按钮框的子元素，在两者之间移动不会触发 mouseleave；
		// 触屏无 mouseleave，仍由点书页/点外部关闭。
		this.actionsEl.addEventListener("mouseleave", () => {
			if (this.open && this.panelAnchor === "actions") this.closePanel();
		});
		// 触屏没有 hover：半隐藏态（只露 6px 细条 + ::after 透明热区）下，鼠标设备
		// 靠 :hover 整条滑入，触屏却**没有任何入口**能把它拉开 —— 旧实现里 is-expanded
		// 只有上方那个从未挂载的孤儿 trigger 会设，真实 DOM 中永远不出现，手机上露出的
		// 细条点了毫无反应，观感就是「半隐藏直接变成全隐藏」。这里补上：触屏在轨道
		// 自身（含 ::after 热区；点内部按钮时 target 是按钮，不在此列）按下即整条滑出。
		this.actionsEl.addEventListener("pointerdown", e => {
			if (e.pointerType === "mouse") return;
			if (this.isActionsFullyShown()) return;
			// peek 态可点到的右缘 6px 在布局上多属 actionsPanel（width:100%）的空白区，
			// ::after 热区的 target 则是 actionsEl 自身；具体按钮 / pin trigger 是更深的
			// 子节点，落在它们身上（理论上 peek 态也点不到）就不抢。
			const t = e.target;
			if (t === this.actionsEl || t === this.actionsPanel) this.setActionsExpanded(true);
		});

		// 回到之前阅读迁入左侧工具栏，避免与底部播客条争夺右下角空间。
		this.backEl = this.actionsPanel.createDiv();
		this.backEl.className = "unreader-nav-action unreader-back-btn";
		this.backEl.setAttr("aria-label", "回到之前阅读");
		setIcon(this.backEl, "undo-2");
		// 官方设置等模态页挂在 body 下；只观察这一级，不扫描正文子树。
		const doc = this.actionsEl.ownerDocument;
		this.modalObserver = new MutationObserver(() => {
			const opened = !!doc.querySelector(".modal-container");
			if (opened && !this.modalOpen && !this.isActionsFullyShown() && !this.actionsEl.matches(":hover, :focus-within")) return;
			this.modalOpen = opened;
			this.syncActionsRetention();
		});
		this.modalObserver.observe(doc.body, { childList: true });
	}

	/** 各宿主可指定自己的钉住偏好键；组件内部仍只有一套读写实现。 */
	setPinStorageKey(key: string | null): void {
		this.pinStorageKey = key;
		if (!key) return;
		try {
			if (window.localStorage.getItem(key) === "1") this.setActionsPinned(true);
		} catch { /* 隐私模式/配额满：只丢本机钉住偏好 */ }
	}

	/** 在功能按钮排中添加一枚图标按钮。 */
	addIconButton(icon: string, label: string, onClick: () => void): HTMLElement {
		const btn = createDiv();
		btn.className = "unreader-nav-action";
		btn.setAttribute("aria-label", label);
		btn.setAttribute("title", label);
		btn.setAttribute("role", "button");
		btn.tabIndex = 0;
		setIcon(btn, icon);
		btn.addEventListener("click", e => {
			e.stopPropagation();
			onClick();
		});
		btn.addEventListener("keydown", e => {
			if (e.key !== "Enter" && e.key !== " ") return;
			e.preventDefault();
			e.stopPropagation();
			onClick();
		});
		this.actionsPanel.appendChild(btn);
		return btn;
	}

	/** 在功能按钮排中插入一条分隔线。 */
	addSeparator(): void {
		this.actionsPanel.createDiv({ cls: "unreader-nav-sep" });
	}

	/** 选区工具条共用功能轨原位；工具条组件自行在显示期间挂入此槽并在收起时归位。 */
	getSelectionToolbarHost(): HTMLElement {
		return this.actionsPanel;
	}

	/** 选区出现时由 CSS 暂时替换功能轨内容，收起后只移除此态，不改原显隐/钉住状态。 */
	setSelectionMode(active: boolean): void {
		this.actionsEl.toggleClass("is-selection-mode", active);
	}

	/** 自定义按钮槽（「命令 → 按钮」绑定，数据见 settings.customButtons）。
	 *  挂在功能轨**末尾**（内置按钮全部加完之后），空配置时不进 DOM ——
	 *  既有按钮顺序与探针计数零影响。纵向滚动由 actionsPanel 现有的
	 *  overflow-y:auto 承担（见 styles.css），按钮再多也只是槽内滚动。
	 *  wrapper 内**首子元素固定是一条分隔线**，重建时整体摘挂，不会留残线。 */
	private customWrap: HTMLElement | null = null;

	/** 全量重建自定义按钮。buttons = 配置项；onRun 回传 commandId（由插件层执行，
	 *  这样组件不依赖 app/commands，探针里可直接断言回调收到的 id）。
	 *  按钮复用 `.unreader-nav-action` 的全部现成样式，额外挂 `is-custom`。 */
	setCustomButtons(
		buttons: Array<{ id: string; commandId: string; label: string; icon: string }>,
		onRun: (commandId: string) => void,
		commandExists?: (commandId: string) => boolean,
	): void {
		this.customWrap?.remove();
		this.customWrap = null;
		if (!buttons.length) return;
		const wrap = this.actionsPanel.createDiv({ cls: "unreader-nav-custom-wrap" });
		wrap.createDiv({ cls: "unreader-nav-sep" });
		const group = wrap.createDiv({ cls: "unreader-nav-custom" });
		for (const b of buttons) {
			const exists = commandExists ? commandExists(b.commandId) : true;
			const label = b.label || b.commandId;
			const btn = group.createDiv({
				cls: `unreader-nav-action is-custom${exists ? "" : " is-disabled"}`,
				attr: {
					"aria-label": exists ? label : `${label}（命令不可用）`,
					title: exists ? label : `命令不可用：${b.commandId}`,
					"aria-disabled": exists ? "false" : "true",
					role: "button",
					tabindex: exists ? "0" : "-1",
				},
			});
			setIcon(btn, b.icon || "zap");
			// 取不到的新 lucide 图标名 setIcon 会静默留白：用通用图标兜底，避免空白圆钮
			if (!btn.querySelector("svg")) setIcon(btn, "zap");
			btn.addEventListener("click", e => {
				e.stopPropagation();
				if (!exists) return;
				onRun(b.commandId);
			});
			btn.addEventListener("keydown", e => {
				if (e.key !== "Enter" && e.key !== " ") return;
				e.preventDefault();
				e.stopPropagation();
				if (exists) onRun(b.commandId);
			});
		}
		this.customWrap = wrap;
	}

	/** 挂载方显式控制功能轨显隐。目录条目更新不再控制功能轨：即使没有章节标题，
	 *  书签、侧栏、外观和 AI 等操作仍然可用。 */
	setActionsVisible(visible: boolean): void {
		this.actionsEl.toggleClass("is-visible", visible);
	}

	/** 钉住按钮：切换按钮排是否自动隐藏 */
	toggleActionsPin(): void {
		this.setActionsPinned(!this.actionsEl.hasClass("is-pinned"));
	}

	/** 设置按钮排钉住态（常显、不自动隐藏）。类名与触发钮图标一并同步：
	 *  外部路径（如非沉浸模式点按「快速关闭工具栏」）改钉住态时必须走这里，
	 *  只 toggleClass 会让图标停留在旧态，表现为「明明取消了钉住，按钮还显示已钉住」。 */
	setActionsPinned(pinned: boolean): void {
		if (this.actionsEl.hasClass("is-pinned") === pinned) return;
		this.actionsEl.toggleClass("is-pinned", pinned);
		this.actionsEl.toggleClass("is-pinned-active", pinned);
		if (this.pinStorageKey) {
			try {
				if (pinned) window.localStorage.setItem(this.pinStorageKey, "1");
				else window.localStorage.removeItem(this.pinStorageKey);
			} catch { /* 只丢本机偏好 */ }
		}
		try {
			this.pinTrigger.empty();
			setIcon(this.pinTrigger, pinned ? "pin-off" : "pin");
		} catch { /* ignore */ }
		const label = pinned ? "取消钉住按钮组（恢复自动隐藏）" : "钉住按钮组（保持显示）";
		this.pinTrigger.setAttribute("aria-label", label);
		this.pinTrigger.setAttribute("title", label);
	}

	/** 功能轨是否已完整展示（展开/钉住）：沉浸模式点按语义里视为「已显示」。
	 *  半隐藏待悬停态（默认滑出留 6px）不算——触屏无 hover，点按要负责把它完整滑出 */
	isActionsFullyShown(): boolean {
		return this.actionsEl.hasClass("is-panel-open")
			|| this.actionsEl.hasClass("is-selection-mode")
			|| this.actionsEl.hasClass("is-expanded")
			|| this.actionsEl.hasClass("is-pinned");
	}

	/** 触屏点按 6px peek 条后的整条滑出（is-expanded）；展开后点轨道外面收回。
	 *  与 hover 设备的 :hover 滑入同一条 CSS 规则，只是状态类由 JS 维持（触屏没有
	 *  可依赖的 hover）。钉住态不参与（它自己常显）。 */
	setActionsExpanded(expanded: boolean): void {
		if (this.actionsEl.hasClass("is-pinned")) return;
		this.actionsEl.toggleClass("is-expanded", expanded);
		const doc = ownerDocumentOf(this.actionsEl);
		if (expanded) {
			this.actionsListenerDoc = doc;
			doc.addEventListener("pointerdown", this.onActionsDocPointerDown, true);
		} else {
			(this.actionsListenerDoc ?? doc).removeEventListener("pointerdown", this.onActionsDocPointerDown, true);
			this.actionsListenerDoc = null;
		}
	}

	private onActionsDocPointerDown = (ev: PointerEvent): void => {
		if (this.actionsEl.hasClass("is-panel-open")) return;
		const target = ev.target;
		if (target && typeof target === "object" && "nodeType" in target && this.actionsEl.contains(target as Node)) return;
		// 点在标注抽屉里（阅读器 / md 宿主内的兄弟浮层）：别抢它的开合，轨道先收起即可。
		this.setActionsExpanded(false);
	};

	/** 宿主卸载时调用：摘掉触屏展开态挂在 document 上的监听（DOM 随 host 移除，
	 *  document 监听不会自动跟着没）。 */
	private stopRailGeometry?: () => void;

	/** 键盘打开时把侧边工具栏切到「贴底」态（CSS 的 `.is-kb-open`）。
	 *  判据收在这一处，readerView 与 mdOverlay 两处装配都调它 —— 不再各写一遍。
	 *  用官方 `--keyboard-height` 而不是 `--ur-kb-inset`：正常收缩档宿主已随键盘变矮，
	 *  让位量为 0，但键盘确实在场，工具栏仍该贴住键盘上方那排按钮。 */
	syncKeyboardDock(host: HTMLElement): void {
		this.actionsEl.toggleClass("is-kb-open", isKeyboardOpen(host));
	}

	/** 固定定位以 leaf 为准。只扣掉实际遮住的部分，容器已缩短时不会再减一次键盘。 */
	watchKeyboard(host: HTMLElement): void {
		if (!Platform.isMobile) return;
		this.stopRailGeometry?.();
		const sync = (): void => {
			this.syncKeyboardDock(host);
			const inset = floatingBottomInset(host);
			const style = this.actionsEl.style;
			if (style.getPropertyValue("--ur-kb-inset") !== `${inset}px`) {
				style.setProperty("--ur-kb-inset", `${inset}px`);
			}
		};
		this.stopRailGeometry = subscribeKeyboardGeometry(host, sync);
		sync();
	}

	destroy(): void {
		this.stopRailGeometry?.();
		if (this.panelEl) closeFloatingPanel(this.panelEl);
		this.modalObserver?.disconnect();
		this.modalObserver = null;
		this.stopGrowth?.(); this.stopGrowth = null;
		this.detachDocListener();
		(this.actionsListenerDoc ?? ownerDocumentOf(this.actionsEl))
			.removeEventListener("pointerdown", this.onActionsDocPointerDown, true);
		this.actionsListenerDoc = null;
	}

	setBackHandler(onBack: () => void): void {
		this.backEl.onclick = e => {
			e.stopPropagation();
			onBack();
		};
	}

	/** 返回按钮常驻显示（2026-09-27 用户要求）：只切「可用态」——
	 *  可按时 is-active 高亮，不可按时 is-disabled 置灰（CSS：--text-faint）。 */
	setBackEnabled(enabled: boolean): void {
		if (this.backEnabled === enabled) return;
		this.backEnabled = enabled;
		this.backEl.toggleClass("is-active", enabled);
		this.backEl.toggleClass("is-disabled", !enabled);
		const label = enabled ? "回到之前阅读" : "回到之前阅读（暂无可跳转位置）";
		this.backEl.setAttribute("aria-label", label);
		this.backEl.setAttribute("title", label);
	}

	/** 由引擎提供展平条目（目录树 + 书源目录缺失章节的派生标题），按阅读顺序 */
	renderEntries(entries: NavEntryModel[], onSelect: (entry: NavEntryModel) => void): void {
		// **重建条目不能把「已经开着的面板」关掉**（2026-09-13 修）：
		// 这个方法由 `readerView.renderNavPanel()` 进，而后者除了开书时调一次，还会被
		// 适配器的 `onNavDerived` 回调再调一次 —— **派生条目（书源目录缺失章节的标题）
		// 是异步到达的**，面板刚建好就可能被这一次重建拆掉：
		// `panelEl.remove() / panelEl = null / open = false`。同样的道理，用户**手动**开着
		// 面板时来一次重渲染也会被关掉。面板必须重建（条目变了），但「开着 + 钉住」
		// 这个状态要延续下去。
		const wasOpen = this.open || this.buttonPinned;
		this.entries = entries;
		this.onSelect = onSelect;
		this.activeIndex = -1;
		this.activeLookup = null;
		this.activeNodeEl = null;
		this.progressNodeEl = null;
		this.detachDocListener();
		if (this.panelEl) closeFloatingPanel(this.panelEl);
		this.panelEl?.remove();
		this.panelEl = null;
		this.panelRows = [];
		this.previewRow = null;
		this.chapterNodes = [];
		this.open = false;
		this.stopGrowth?.(); this.stopGrowth = null;
		this.buttonPinned = false;
		// 与其它关闭路径同一收口（面板已摘掉，宿主侧的「作用中」高亮与按钮排展开态都要复位）
		this.syncPanelOpenState();


		this.clusterEl.querySelectorAll(".unreader-nav-node").forEach(el => el.remove());
		this.entries.forEach((entry, i) => {
			const node = createSpan();
			node.className = "unreader-nav-node";
			node.dataset.navIndex = String(i);
			node.dataset.depth = String(Math.min(entry.depth, 3));
			node.setAttribute("aria-label", entry.label);
			node.createSpan({ cls: "unreader-nav-dash", attr: { "aria-hidden": "true" } });
			node.addEventListener("click", () => this.tapNode(i));
			// 悬停某条短横：在已展开的目录面板里同步高亮并滚动到对应行，
			// 让「摸到哪一条 = 面板里看到哪一章标题」（点击仍为跳转）
			node.addEventListener("mouseenter", () => this.preview(i));
			node.addEventListener("mouseleave", () => this.clearPreview());
			this.chapterNodes.push(node);
			this.clusterEl.appendChild(node);
		});
		this.navEl.toggleClass("is-empty", !this.entries.length);
		// 目录条目多少只影响右侧章节轨；左侧功能轨是独立操作区，始终保留。
		// 条目重建完成 → 把之前「开着」的状态接回去（见方法开头注释）
		if (wasOpen && this.entries.length) {
			this.buttonPinned = true;
			this.setPanel(true);
		}
	}

	setActive(tocId: number | null): void {
		let index = -1;
		if (tocId != null) {
			const lookup = this.activeLookup ?? this.buildActiveLookup();
			index = lookup.get(tocId) ?? -1;
		}
		this.setActiveIndex(index, true);
	}

	/** 重建 navKey → 条目下标映射。原 findIndex 是「首个匹配取胜」，这里用 !has 保持同一语义。 */
	private buildActiveLookup(): Map<number, number> {
		const map = new Map<number, number>();
		this.entries.forEach((e, i) => {
			if (e.navKey != null && !map.has(e.navKey)) map.set(e.navKey, i);
		});
		this.activeLookup = map;
		return map;
	}

	/** 更新每章的批注综合数量（高亮+书签），显示在面板行右侧。 */
	setCounts(counts: Map<number, number>): void {
		const previous = this.counts;
		this.counts = new Map(counts);
		this.panelRows.forEach((row, idx) => {
			const id = this.entries[idx]?.id;
			if (id == null) return;
			const n = this.counts.get(id) ?? 0;
			if (n === (previous.get(id) ?? 0)) return;
			const badge = row.querySelector<HTMLElement>(".unreader-nav-count");
			if (!badge) return;
			if (n > 0) {
				badge.setText(String(n));
				badge.show();
			} else {
				badge.hide();
			}
		});
	}

	private setActiveIndex(index: number, scrollCluster: boolean): void {
		const changed = index !== this.activeIndex;
		if (changed) {
			this.panelRows[this.activeIndex]?.removeClass("is-active");
			this.panelRows[index]?.addClass("is-active");
		}
		this.activeIndex = index;
		if (changed) {
			// 只搬「旧节点摘类 → 新节点挂类」，不再遍历全量节点：relocate 每帧走这里，
			// 原实现是每帧两遍 querySelectorAll（is-active 一遍、--p 一遍）。
			const next = index >= 0 ? this.nodeAt(index) : null;
			if (this.activeNodeEl && this.activeNodeEl !== next) this.activeNodeEl.removeClass("is-active");
			this.activeNodeEl = next;
			next?.addClass("is-active");
			this.applyChapterProgress();
		}
		if (scrollCluster && index >= 0) {
			const node = this.activeNodeEl ?? this.nodeAt(index);
			if (node) this.centerChild(this.clusterEl, node);
		}
		if (changed && this.open && this.panelEl && index >= 0) {
			const row = this.panelRows[index];
			if (row) this.centerChild(this.panelEl, row);
		}
	}

	/** 章节进度（0-1）：写进**当前章短横**的 `--p`，由 CSS 渲染为「轨道 + 填充」。
	 *  章节轨本身已用短横长度编码层级、accent 高亮编码当前章，唯独缺「本章读到哪」——
	 *  该数值正是这个缺口。故不再使用全宽底部细条（那个位置会和底栏/系统手势区
	 *  反复冲突，见 styles.css 注释）。 */
	setChapterProgress(fraction: number): void {
		const next = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
		// 值没变就不用再碰样式；活跃章变化时由 setActiveIndex 负责把 --p 搬到新节点。
		if (next === this.chapterProgress) return;
		this.chapterProgress = next;
		this.applyChapterProgress();
	}

	/** 「章节进度」外观开关：关掉后当前章短横不再显示进度填充（仍是纯高亮） */
	setChapterProgressEnabled(on: boolean): void {
		this.chapterProgressOn = on;
		this.navEl.toggleClass("progress-off", !on);
	}

	/** 把进度值落到当前激活章节点上（只动 progressNodeEl 与目标节点，不再遍历全量节点） */
	private applyChapterProgress(): void {
		const active = this.activeIndex >= 0 ? (this.activeNodeEl ?? this.nodeAt(this.activeIndex)) : null;
		if (active) this.activeNodeEl = active;
		// 任何时刻只有当前章节点该带 --p：把值从上一个节点**搬**过去即可。
		if (this.progressNodeEl && this.progressNodeEl !== active) this.progressNodeEl.style.removeProperty("--p");
		if (active) {
			active.style.setProperty("--p", String(this.chapterProgress));
			this.progressNodeEl = active;
		} else {
			this.progressNodeEl = null;
		}
	}

	private nodeAt(index: number): HTMLElement | null {
		return this.chapterNodes[index] ?? null;
	}

	private jump(index: number): void {
		const entry = this.entries[index];
		if (!entry || !this.onSelect) return;
		this.onSelect(entry);
	}

	/** 点一条短横：hover 设备直接跳转；触屏设备只把该章带进面板（预览），**不跳转**。
	 *  触屏上短横与面板行只隔十几像素、又没有 hover 做二次确认，点一下就换章太容易
	 *  误触（用户 2026-09-13 报点）；触屏的跳转入口唯一 —— 点面板里的行。 */
	private tapNode(index: number): void {
		// 真实鼠标点击（含 iPad 外接鼠标）才直接跳转；手指/触控笔仍是只预览。
		// 没有 pointerdown 的情形（程序化 click）退回构造时的设备能力判断。
		const mouseClick = this.lastPointerType
			? this.lastPointerType === "mouse"
			: this.hoverable;
		if (!mouseClick) {
			this.preview(index);
			return;
		}
		this.jump(index);
	}

	/** 触屏划动/按下时的预览：按**坐标**找指尖下的那条短横（隐式捕获下 pointermove
	 *  会持续派发，划出轨道时不更新预览、也不清空 —— 保持上一次的预览行，
	 *  抬指后正好接着点它）。与 hover 的 preview 共用同一条面板联动通路。 */
	private previewTouchAt(x: number, y: number): void {
		const el = document.elementFromPoint(x, y) as HTMLElement | null;
		const node = el?.closest<HTMLElement>(".unreader-nav-node");
		if (!node) return;
		const i = Number(node.dataset.navIndex);
		if (Number.isFinite(i) && i >= 0) this.preview(i);
	}

	/** 悬停某条章节短横：目录面板已展开时，把对应行标成预览态并滚到面板中央，
	 *  完成「摸到哪一条 = 看到哪一章标题」的联动（面板未开则什么也不做）。 */
	private preview(index: number): void {
		if (!this.open || !this.panelEl) return;
		const row = this.panelRows[index];
		if (this.previewRow === row) return;
		this.stripPreview();
		this.previewRow = row ?? null;
		row?.addClass("is-preview");
		if (row) this.centerChild(this.panelEl, row);
	}

	/** 离开短横：清掉预览态，面板滚回当前章所在行。
	 *  **指针已经进到面板里时不回滚**：那正是「从短横平移到面板去点某一行」的过程，
	 *  此时把面板拉回当前章 = 光标底下的行当场被换掉（用户报的「拖到面板时对不上」），
	 *  点击就会落到另一章。清掉预览类不影响观感 —— 预览底色与行 hover 底色同色
	 *  （--background-modifier-hover），指针压在该行时看起来一模一样。 */
	private clearPreview(): void {
		if (!this.panelEl) return;
		this.stripPreview();
		if (!this.open || this.activeIndex < 0) return;
		try {
			if (this.panelEl.matches(":hover")) return;
		} catch { /* ignore */ }
		const row = this.panelRows[this.activeIndex];
		if (row) this.centerChild(this.panelEl, row);
	}

	/** 清掉面板里所有悬停预览高亮（面板收起 / 重建时调用，避免残留）。 */
	private stripPreview(): void {
		this.previewRow?.removeClass("is-preview");
		this.previewRow = null;
	}

	private openPanel(): void {
		if (this.buttonPinned) return;
		// 悬停触发：面板带到轨道旁 —— 若当前锚在按钮侧（actions）则原地换锚
		// （setPanel 对已开面板会 early-return，必须在这里处理换锚）
		if (this.open && this.panelAnchor === "actions") {
			this.panelAnchor = "rail";
			this.buttonPinned = false;
			this.applyAnchor();
			return;
		}
		this.panelAnchor = "rail";
		this.setPanel(true);
	}

	/** 右缘轨道触发展开（触摸点按轨道 / 触屏长按）：面板出现在轨道旁。
	 *  若面板当前锚在左侧按钮（actions），原地换锚到轨道旁 —— 两种触发方式
	 *  各自把面板带到自己附近，而不是固定在同一侧。 */
	private openAtRail(): void {
		if (this.open && this.panelAnchor === "actions") {
			this.panelAnchor = "rail";
			this.buttonPinned = false;
			this.applyAnchor();
			return;
		}
		this.panelAnchor = "rail";
		this.setPanel(true);
	}

	private setPanel(open: boolean): void {
		if (open === this.open) return;
		if (!open) {
			// Hover 触发的关闭不应打断通过目录按钮钉住的状态
			if (this.buttonPinned) return;
			this.open = false;
			this.stopGrowth?.(); this.stopGrowth = null;
			this.panelEl?.removeClass("is-open");
			this.stripPreview();
			this.detachDocListener();
			this.syncPanelOpenState();
			return;
		}
		if (!this.entries.length) return;
		this.open = true;
		const panel = this.ensurePanel();
		this.applyAnchor();
		panel.addClass("is-open");
		openFloatingPanel(panel, () => this.closePanel());
		this.positionActionPanel(true);
		this.stopGrowth?.();
		this.stopGrowth = watchGrowingPopover(panel, this.tocTrigger ?? this.nodesEl, () => this.positionActionPanel());
		this.syncPanelOpenState();
		const row = this.panelRows[this.activeIndex];
		if (row) this.centerChild(panel, row);
		this.panelListenerDoc = ownerDocumentOf(panel);
		this.panelListenerDoc.addEventListener("pointerdown", this.onDocPointerDown, true);
	}

	/** 按钮框内挂有展开的面板时，功能轨保持完全展开（is-panel-open）：
	 *  否则鼠标离开按钮区后按钮框回到半隐藏位移，会把面板一起拽出屏幕外。
	 *  不用 :has() 选择器，行为由 JS 显式控制、各路径统一收口。 */
	private syncPanelOpenState(): void {
		if (!this.open && this.panelEl) closeFloatingPanel(this.panelEl);
		this.syncActionsRetention();
		this.syncBridge();
		this.onPanelOpenChange?.(this.open);
	}

	/** 任一关联面板仍开着，就保留工具栏；全部关闭后恢复自动收边。 */
	setActionsPanelOpen(open: boolean): void {
		this.hostPanelOpen = open;
		this.syncActionsRetention();
	}

	private syncActionsRetention(): void {
		const wasHeld = this.actionsEl.hasClass("is-panel-open");
		const held = this.hostPanelOpen || this.modalOpen || (this.open && this.panelAnchor === "actions");
		this.actionsEl.toggleClass("is-panel-open", held);
		if (wasHeld && !held) this.setActionsExpanded(false);
	}

	/** 悬停通路桥的激活闸门：只有「面板正开在右缘轨旁 + 轨可见」才让它接管指针。
	 *  其余情形（面板没开 / 开在功能按钮排旁 / 轨被外观设置关掉）必须完全隐形 ——
	 *  桥是一块不可见的命中区，误激活就等于右缘那条缝在吞点按。 */
	private syncBridge(): void {
		this.nodesEl.toggleClass(
			"is-panel-live",
			this.open && this.panelAnchor === "rail" && this.railVisible,
		);
	}

	/** 目录面板挂载点随锚点切换：rail → nodesEl（右缘），actions → 功能按钮排内（面板出现在按钮旁） */
	private applyAnchor(): void {
		if (!this.panelEl) return;
		if (this.panelAnchor === "actions") {
			this.actionsEl.appendChild(this.panelEl);
			this.panelEl.addClass("is-at-actions");
			this.positionActionPanel();
		} else {
			this.nodesEl.appendChild(this.panelEl);
			this.panelEl.removeClass("is-at-actions");
			this.panelEl.style.removeProperty("top");
			this.panelEl.style.removeProperty("max-height");
			resetPopoverPlacement(this.panelEl);
		}
		this.syncPanelOpenState();
	}

	private positionActionPanel(animate = false): void {
		if (!this.panelEl || this.panelAnchor !== "actions" || !this.tocTrigger) return;
		placeGrowingPopover(this.panelEl, this.tocTrigger, undefined, animate, { toolbar: this.actionsEl });
	}

	isPanelOpen(): boolean {
		return this.open;
	}

	/** 强制关闭目录面板（触屏点正文/外部时调用），绕过 buttonPinned 钉住拦截 */
	closePanel(): void {
		if (!this.open) return;
		this.buttonPinned = false;
		this.open = false;
		this.stopGrowth?.(); this.stopGrowth = null;
		this.panelEl?.removeClass("is-open");
		this.stripPreview();
		this.detachDocListener();
		this.syncPanelOpenState();
	}

	/** 确保面板处于**打开**态（已开着就什么都不做）。
	 *  给「打开」语义的调用方用 —— `togglePanel()` 是二态切换，拿它去「打开」一个
	 *  已经开着的面板会**把它关掉**（实测：在有书的窗口里把「自动打开目录面板」拨到
	 *  「开」，面板本来开着、结果被关掉，用户看到的是反向效果）。 */
	ensurePanelOpen(): void {
		if (this.open) return;
		this.buttonPinned = true;
		this.setPanel(true);
	}

	togglePanel(anchor: "rail" | "actions" = "rail"): void {
		// 已开面板且锚点变化（如按钮唤出时悬停面板还开着）→ 原地换锚点，保持展开
		if (this.open && this.panelAnchor !== anchor) {
			this.panelAnchor = anchor;
			this.buttonPinned = true;
			this.applyAnchor();
			return;
		}
		this.panelAnchor = anchor;
		if (this.buttonPinned) {
			this.buttonPinned = false;
			this.setPanel(false);
		} else {
			this.buttonPinned = true;
			this.setPanel(true);
		}
	}

	/** 记录「目录」触发按钮：外部点击关闭逻辑需放行该按钮（否则 pointerdown 先关、click 再开，表现为关不掉） */
	setTocTrigger(el: HTMLElement): void {
		this.tocTrigger = el;
	}

	/** 书页内点击外部（iframe 事件不冒泡到 document，宿主统一转调）：
	 *  按钮唤出的面板一律关闭；轨道悬停面板尊重钉住状态 */
	outsideTap(): void {
		if (!this.open) return;
		if (this.panelAnchor === "actions") this.closePanel();
		else this.setPanel(false);
	}

	/** 章节短横轨显隐：隐藏仅收起短横轨，目录面板仍可由工具栏按钮/命令唤起 */
	setRailVisible(visible: boolean): void {
		if (this.railVisible === visible) return;
		this.railVisible = visible;
		this.nodesEl.toggleClass("is-rail-off", !visible);
		if (!visible) this.setPanel(false);
		// 轨重新出现而面板还开着时，桥要跟着激活（上面的早退分支不会走到这里）
		else this.syncBridge();
	}

	clickableCount(): number {
		return this.entries.length;
	}

	private ensurePanel(): HTMLElement {
		if (this.panelEl) return this.panelEl;
		const panel = this.nodesEl.createDiv({ cls: "unreader-nav-panel" });
		panel.setAttribute("role", "menu");
		// 面板可能被搬到功能按钮排内锚定（见 setPanelAnchor）：无论挂在哪一侧，
		// 在章节列表里上下划动都只该滚动列表，不该把原生抽屉划出来
		panel.setAttribute("data-ignore-swipe", "true");
		this.entries.forEach((entry, i) => {
			const row = createEl("button");
			row.type = "button";
			row.setAttribute("role", "menuitem");
			row.className = "unreader-nav-row";
			row.dataset.navIndex = String(i);
			const depth = Math.min(entry.depth, 3);
			row.dataset.depth = String(depth);
			row.style.paddingLeft = `${10 + depth * 18}px`;
			row.createSpan({ cls: "unreader-nav-row-text", text: entry.label });
			const badge = row.createSpan({ cls: "unreader-nav-count" });
			{
				const n = entry.id != null ? (this.counts.get(entry.id) ?? 0) : 0;
				if (n > 0) badge.setText(String(n));
				else badge.hide();
			}
			row.addEventListener("click", () => {
				this.jump(i);
				this.buttonPinned = false;
				this.open = false;
				this.stopGrowth?.(); this.stopGrowth = null;
				this.panelEl?.removeClass("is-open");
				this.detachDocListener();
				this.syncPanelOpenState();
			});
			if (i === this.activeIndex) row.addClass("is-active");
			this.panelRows.push(row);
			panel.appendChild(row);
		});
		this.panelEl = panel;
		return panel;
	}

	private onDocPointerDown = (ev: PointerEvent): void => {
		const target = ev.target as HTMLElement | null;
		if (!target) return;
		if (this.panelEl?.contains(target)) return;
		// 「目录」按钮本身放行：让按钮的 click 走 toggle 关闭，而不是这里强关后再被 click 重开
		if (this.tocTrigger?.contains(target)) return;
		// 通路桥只是悬停保留区（视觉上是正文右缘那条空白缝），命中它等同点外面；
		// 必须在下面的 nodesEl 放行**之前**拦掉，否则这块缝会吞掉「点空白关面板」
		if (this.nodesEl.contains(target) && !this.bridgeEl.contains(target)) return;
		this.buttonPinned = false;
		// 强制关闭，绕过 buttonPinned 拦截
		this.open = false;
		this.stopGrowth?.(); this.stopGrowth = null;
		this.panelEl?.removeClass("is-open");
		this.detachDocListener();
		// 必须走收口：先前漏了这一步，`is-panel-open` 会留在按钮排上
		// （按钮排保持完全滑出、且宿主侧「目录」按钮的高亮不复位）
		this.syncPanelOpenState();
	};

	private detachDocListener(): void {
		this.panelListenerDoc?.removeEventListener("pointerdown", this.onDocPointerDown, true);
		this.panelListenerDoc = null;
	}

	/**
	 * 把 child 滚到 container 垂直中央 —— 即「高亮条居中跟随」的核心：
	 * 目标章在首/尾附近时会被 clamp 在 0 / maxScroll，于是高亮条从顶部
	 * 逐步下移，走到能居中之后固定在中间（整条滚动），直到滚到末端再继续
	 * 往下走完。章节轨与目录面板共用这一套逻辑。
	 */
	private centerChild(container: HTMLElement, child: HTMLElement): void {
		const containerRect = container.getBoundingClientRect();
		const childRect = child.getBoundingClientRect();
		const delta =
			childRect.top + childRect.height / 2 - (containerRect.top + containerRect.height / 2);
		if (Math.abs(delta) < 1) return;
		const max = Math.max(0, container.scrollHeight - container.clientHeight);
		const next = Math.max(0, Math.min(max, container.scrollTop + delta));
		if (next !== container.scrollTop) container.scrollTop = next;
	}
}

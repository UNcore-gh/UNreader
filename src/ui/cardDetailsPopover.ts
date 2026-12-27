import { ownerDocumentOf, ownerWindowOf } from "../core/domRealm";

/** 卡片详情看板（悬停 / 点进度环 → 浮层，不推挤列表）。
 *
 *  ## 为什么是浮层而不是卡内展开
 *
 *  卡内展开会把卡片自身撑高、把下方所有卡片顶走（列表位置跳动，滚到一半的内容
 *  会跑到别处）；而看板是「临时看一眼」的信息，属于典型的 hover card 场景。
 *  用户 2026-10-13 定稿：浮层。
 *
 *  ## 触发与关闭（一条判据，两条通路）
 *
 *  · **桌面（`(hover: hover)`）**：`mouseenter` 延迟 {@link OPEN_DELAY_MS} 开，
 *    `mouseleave` **立即**关 —— 用户 2026-10-13 明示：「鼠标悬停显示卡片元数据，挪开要
 *    立马让元数据消失，哪怕鼠标在元数据的卡片上也一样」。所以①**没有关闭宽限**、
 *    ②看板自身**不挂** `mouseenter/mouseleave`（原来那一对是给「指针移到看板上」留时间的，
 *    留着它就会把「挪开立即消失」这条语义整个抵消掉）。看板是纯展示浮层（`role=tooltip`），
 *    本来也没有可点的东西。
 *  · **触屏 / 无悬停环境**：点进度环切换（点卡片其他地方仍是「打开内容」）。
 *  · 关闭：鼠标离开、`Esc`、点看板与卡片之外、滚动、窗口尺寸变化 —— 全部收口到
 *    {@link hideCardDetails}，避免出现「滚走了看板还钉在原地」。
 *
 *  ## 每个文档单例
 *
 *  每个窗口文档各用一个浮层元素（懒创建）。同一文档内同时最多只有一个看板可见；
 *  1.16 原生侧栏搬进独立文档后，看板也跟随卡片所在窗口创建与定位。
 */

export interface CardDetailRow {
	label: string
	value: string
	/** accent = 强调（进度 / 状态）；muted = 次要；warn = 需要注意（无正文等） */
	tone?: "accent" | "muted" | "warn"
}

export interface CardDetailSection {
	/** 分组小标题；不给则该组无标题 */
	title?: string
	rows: CardDetailRow[]
	/** 该组末尾的标签串（如 frontmatter 的 tags） */
	chips?: string[]
	/** 该组末尾的一段长文本（如摘要 / 正文首行） */
	text?: string
}

export interface CardDetailsContent {
	title: string
	subtitle?: string
	sections: CardDetailSection[]
}

/** 卡片的「详情提供者」：拿卡片元素换一份可渲染的看板内容；返回 null 表示不展开。 */
export type CardDetailsProvider = (card: HTMLElement) => CardDetailsContent | null

/** 悬停多久才开（防「鼠标扫过一路」把一排看板都弹出来） */
const OPEN_DELAY_MS = 240
/** 看板宽度（与 styles.css 的 `width` 保持一致，定位时用它兜底量不到的情况） */
const PANEL_WIDTH = 264

interface CardDetailsState {
	doc: Document
	win: Window
	panelEl: HTMLElement | null
	currentCard: HTMLElement | null
	openTimer: number | null
	globalsBound: boolean
}

/**
 * 每个文档各有一块看板。1.16 原生侧栏进入独立窗口后，主文档与侧栏文档必须各自
 * append / 量尺寸 / 绑事件；共用单一全局元素会把固定定位坐标和点击监听绑错窗口。
 */
const states = new Map<Document, CardDetailsState>()

function stateFor(owner: HTMLElement | Document): CardDetailsState {
	const doc = ownerDocumentOf(owner)
	let state = states.get(doc)
	if (!state) {
		state = {
			doc,
			win: ownerWindowOf(owner, doc.defaultView ?? window),
			panelEl: null,
			currentCard: null,
			openTimer: null,
			globalsBound: false,
		}
		states.set(doc, state)
	}
	return state
}

function clearOpenTimer(state: CardDetailsState): void {
	if (state.openTimer != null) {
		window.clearTimeout(state.openTimer)
		state.openTimer = null
	}
}

function panelVisible(state: CardDetailsState): boolean {
	return !!state.panelEl && state.panelEl.classList.contains("is-visible")
}

function ensurePanel(state: CardDetailsState): HTMLElement {
	if (state.panelEl && state.panelEl.isConnected && state.panelEl.ownerDocument === state.doc) return state.panelEl
	const el = state.doc.createElement("div")
	el.className = "unreader-card-details"
	el.setAttribute("role", "tooltip")
	// ⚠️ **刻意不挂** mouseenter/mouseleave：看板不吃指针（挪开卡片就立即消失，见文件头）。
	state.doc.body.appendChild(el)
	state.panelEl = el
	return el
}

function bindDocument(state: CardDetailsState, doc: Document): void {
	const win = doc.defaultView
	if (!win) return
	// 捕获阶段：任何滚动都让看板立即消失 —— 它用 fixed 定位，不跟着卡片走。
	doc.addEventListener("scroll", () => {
		if (!panelVisible(state) && !state.currentCard) return
		hideCardDetails(state.doc)
	}, { capture: true, passive: true })
	win.addEventListener("resize", () => hideCardDetails(state.doc), { passive: true })
	doc.addEventListener("keydown", event => {
		if (event.key === "Escape") hideCardDetails(state.doc)
	})
	doc.addEventListener("pointerdown", event => {
		const target = event.target as HTMLElement | null
		if (!target) return
		if (state.panelEl?.contains(target)) return
		if (target.closest(".unreader-card-details-trigger")) return
		hideCardDetails(state.doc)
	}, { capture: true })
	win.addEventListener("pagehide", () => hideCardDetails(state.doc), { once: true })
}

function bindGlobals(state: CardDetailsState): void {
	if (state.globalsBound) return
	state.globalsBound = true
	bindDocument(state, state.doc)
	// 原生侧栏打开时，用户点主页面空白/遮罩只会在主文档收事件；侧栏里的看板也必须收起。
	if (typeof document !== "undefined" && state.doc !== document) bindDocument(state, document)
}

function render(state: CardDetailsState, content: CardDetailsContent): void {
	const el = ensurePanel(state)
	el.empty()
	const head = el.createDiv({ cls: "unreader-card-details-head" })
	head.createDiv({ cls: "unreader-card-details-title", text: content.title })
	if (content.subtitle) head.createDiv({ cls: "unreader-card-details-subtitle", text: content.subtitle })
	for (const section of content.sections) {
		const box = el.createDiv({ cls: "unreader-card-details-section" })
		if (section.title) box.createDiv({ cls: "unreader-card-details-section-title", text: section.title })
		for (const row of section.rows) {
			const line = box.createDiv({ cls: "unreader-card-details-row" })
			line.createSpan({ cls: "unreader-card-details-label", text: row.label })
			const value = line.createSpan({ cls: "unreader-card-details-value", text: row.value })
			if (row.tone) value.classList.add(`is-${row.tone}`)
		}
		if (section.chips?.length) {
			const chipRow = box.createDiv({ cls: "unreader-card-details-chips" })
			for (const chip of section.chips) chipRow.createSpan({ cls: "unreader-card-details-chip", text: chip })
		}
		if (section.text) box.createDiv({ cls: "unreader-card-details-text", text: section.text })
	}
}

function place(state: CardDetailsState, card: HTMLElement): void {
	const el = ensurePanel(state)
	const rect = card.getBoundingClientRect()
	const width = el.offsetWidth || PANEL_WIDTH
	const height = el.offsetHeight || 0
	const margin = 10
	const gap = 10
	let left = rect.right + gap
	if (left + width > state.win.innerWidth - margin) left = rect.left - width - gap
	if (left < margin) left = Math.max(margin, state.win.innerWidth - width - margin)
	let top = rect.top
	if (height && top + height > state.win.innerHeight - margin) {
		top = Math.max(margin, state.win.innerHeight - margin - height)
	}
	el.style.left = `${Math.round(left)}px`
	el.style.top = `${Math.round(Math.max(margin, top))}px`
}

/** 先渲染、再显示、**最后**定位：`place()` 要读 `offsetWidth/offsetHeight`，
 *  而 `display:none` 的元素量到的是 0（首次展开会退到常量宽度、且不做纵向钳制）。 */
function openFor(state: CardDetailsState, card: HTMLElement, content: CardDetailsContent): void {
	render(state, content)
	const el = ensurePanel(state)
	el.classList.add("is-visible")
	place(state, card)
	state.currentCard = card
}

/** 立即收起看板（不传文档 = 收起全部窗口的看板）。 */
export function hideCardDetails(doc?: Document | null): void {
	const targets = doc ? [states.get(doc)].filter((item): item is CardDetailsState => !!item) : [...states.values()]
	for (const state of targets) {
		clearOpenTimer(state)
		state.currentCard = null
		if (state.panelEl) {
			state.panelEl.classList.remove("is-visible")
			state.panelEl.empty()
		}
	}
}

/** 立刻展开某张卡的看板（不过悬停延迟）。 */
export function showCardDetailsNow(card: HTMLElement, provider: CardDetailsProvider): void {
	const state = stateFor(ownerDocumentOf(card))
	bindGlobals(state)
	clearOpenTimer(state)
	const content = provider(card)
	if (!content) return
	openFor(state, card, content)
}

/** 给一张卡片装上看板接线。`ring` 给定时那枚环同时是「无悬停环境」的开关。 */
export function attachCardDetails(card: HTMLElement, provider: CardDetailsProvider, ring?: HTMLElement | null): void {
	const initialWin = ownerWindowOf(card)
	const hoverable = typeof initialWin.matchMedia === "function" && initialWin.matchMedia("(hover: hover)").matches
	const open = (): void => {
		if (!card.isConnected) return
		const doc = ownerDocumentOf(card)
		const state = stateFor(doc)
		bindGlobals(state)
		const content = provider(card)
		if (!content) return
		openFor(state, card, content)
	}
	if (hoverable) {
		card.addEventListener("mouseenter", () => {
			const state = stateFor(ownerDocumentOf(card))
			bindGlobals(state)
			clearOpenTimer(state)
			state.openTimer = window.setTimeout(() => {
				state.openTimer = null
				if (state.currentCard === card) return
				open()
			}, OPEN_DELAY_MS)
		})
		// 挪开卡片 → **立即**收起（不设宽限、也不管指针是不是落在看板上）
		card.addEventListener("mouseleave", () => hideCardDetails(ownerDocumentOf(card)))
	}
	if (ring) {
		ring.classList.add("unreader-card-details-trigger")
		ring.setAttribute("tabindex", "0")
		ring.addEventListener("click", event => {
			event.stopPropagation()
			event.preventDefault()
			const doc = ownerDocumentOf(card)
			const state = stateFor(doc)
			if (state.currentCard === card && panelVisible(state)) hideCardDetails(doc)
			else open()
		})
		ring.addEventListener("keydown", event => {
			if (event.key !== "Enter" && event.key !== " ") return
			event.preventDefault()
			event.stopPropagation()
			const doc = ownerDocumentOf(card)
			const state = stateFor(doc)
			if (state.currentCard === card && panelVisible(state)) hideCardDetails(doc)
			else open()
		})
	}
}

/** 当前是否可见（诊断 / 测试用）。 */
export function cardDetailsVisible(): boolean {
	for (const state of states.values()) if (panelVisible(state)) return true
	return false
}

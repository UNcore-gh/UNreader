import { Platform } from "obsidian";
import {
	bindReferenceHover,
	createReferencePreviewFrame,
	dismissAfterHover,
	hasPreviewModifier,
	placeReferencePreview,
} from "../shared/referencePreview";

export const COMMENT_MARKER_CLASS = "unreader-comment-marker";
export const COMMENT_PREVIEW_CLASS = "unreader-annotation-preview";
const COMMENT_MARKER_STYLE_ID = "unreader-comment-marker-style";
const COMMENT_MARKER_STYLE = `
.unreader-comment-marker-anchor-proxy{position:fixed;left:0;top:0;width:1px;height:1px;overflow:hidden;pointer-events:none;visibility:hidden;}
/* 24px 命中盒整体退到区域上边线之外；14px 图形贴盒底，视觉底边正好落在上边线。 */
.${COMMENT_MARKER_CLASS}{
 position:absolute;z-index:2;top:0;right:var(--ur-comment-marker-right,0);left:var(--ur-comment-marker-left,auto);
 transform:translate(var(--ur-comment-marker-shift,20%),-100%);display:inline-grid;place-items:end center;
 width:24px!important;height:24px!important;min-width:0;min-height:0;padding:0!important;border:0!important;border-radius:6px!important;
 box-shadow:none!important;background:transparent!important;background-color:transparent!important;background-image:none!important;
 color:var(--text-muted,#8a6d3b)!important;opacity:.76;
 pointer-events:auto;cursor:pointer;transition:background-color .12s ease,color .12s ease,opacity .12s ease,outline-color .12s ease;
 outline:2px solid transparent;outline-offset:1px;-webkit-appearance:none!important;appearance:none!important;
}
.${COMMENT_MARKER_CLASS}:hover{background:var(--background-modifier-hover,rgba(127,127,127,.12))!important;color:var(--text-normal,#3f3a32)!important;opacity:1;}
.${COMMENT_MARKER_CLASS}:focus-visible{background:var(--background-modifier-hover,rgba(127,127,127,.12))!important;color:var(--text-normal,#3f3a32)!important;opacity:1;outline:2px solid var(--interactive-accent,#6b5bd2)!important;}
.${COMMENT_MARKER_CLASS} svg{width:14px!important;height:14px!important;display:block;}
/* 数字角标：与 UNagent bot 批注序号同款（强调色圆底 + 白字），覆盖电子书/订阅/PDF。 */
.${COMMENT_MARKER_CLASS}.is-numbered{
 width:18px!important;height:18px!important;
 transform:translate(var(--ur-comment-marker-shift,20%),-100%)!important;
}
.unreader-comment-marker-num{
 display:flex;align-items:center;justify-content:center;
 box-sizing:border-box;width:18px;height:18px;
 color:var(--text-on-accent,#fff)!important;
 background:var(--interactive-accent,#6b5bd2)!important;
 border:1px solid var(--background-primary,#fff);border-radius:50%;
 box-shadow:0 1px 4px rgba(0,0,0,.2);
 font-family:var(--font-interface,var(--font-text));font-size:10px;font-weight:600;line-height:1;
 font-variant-numeric:tabular-nums;
}
.${COMMENT_MARKER_CLASS}.is-numbered:hover .unreader-comment-marker-num,
.${COMMENT_MARKER_CLASS}.is-numbered:focus-visible .unreader-comment-marker-num{filter:brightness(1.12);}
`;

export interface HighlightCommentMarkerContent {
	comment: string;
	quote?: string;
	annotationId?: string | number;
	/** 1-based 批注序号：数字角标上直接印它（对齐 UNagent bot 的批注序号体验）。
	 *  缺省时退回气泡图标，保证没有序号信息的老调用方不受影响。 */
	index?: number;
	onActivate?: () => void;
}

interface ActiveCommentPreview {
	anchor: HTMLButtonElement;
	panel: HTMLElement;
	proxy: HTMLElement | null;
	disposeGlobal: () => void;
	disposeHover: () => void;
}

let activePreview: ActiveCommentPreview | null = null;
let previewSequence = 0;

function hostDocumentFor(doc: Document): Document {
	return (doc.defaultView?.frameElement as HTMLElement | null)?.ownerDocument ?? doc;
}

function ensureMarkerStyles(doc: Document): void {
	if (doc.getElementById(COMMENT_MARKER_STYLE_ID)) return;
	const style = doc.createElement("style");
	style.id = COMMENT_MARKER_STYLE_ID;
	style.textContent = COMMENT_MARKER_STYLE;
	(doc.head ?? doc.documentElement).appendChild(style);
}

function createProxyAnchor(button: HTMLButtonElement, hostDoc: Document): HTMLElement | null {
	if (button.ownerDocument === hostDoc) return null;
	ensureMarkerStyles(hostDoc);
	const proxy = hostDoc.createElement("div");
	proxy.className = "unreader-comment-marker-anchor-proxy";
	proxy.setAttribute("aria-hidden", "true");
	hostDoc.body.appendChild(proxy);
	return proxy;
}

function positionProxyAnchor(proxy: HTMLElement, button: HTMLButtonElement): void {
	const frame = button.ownerDocument.defaultView?.frameElement as HTMLElement | null;
	if (!frame?.isConnected) return;
	const frameRect = frame.getBoundingClientRect();
	const iconRect = button.getBoundingClientRect();
	const scaleX = frame.offsetWidth ? frameRect.width / frame.offsetWidth : 1;
	const scaleY = frame.offsetHeight ? frameRect.height / frame.offsetHeight : 1;
	proxy.style.left = `${frameRect.left + (iconRect.left + iconRect.width / 2) * scaleX}px`;
	proxy.style.top = `${frameRect.top + (iconRect.top + iconRect.height / 2) * scaleY}px`;
}

function closePreviewFor(anchor: HTMLButtonElement): void {
	if (activePreview?.anchor !== anchor) return;
	const current = activePreview;
	activePreview = null;
	current.disposeGlobal();
	current.disposeHover();
	current.proxy?.remove();
	current.anchor.removeAttribute("aria-describedby");
	current.panel.remove();
}

function closeActivePreview(): void {
	const current = activePreview;
	if (!current) return;
	activePreview = null;
	current.disposeGlobal();
	current.disposeHover();
	current.proxy?.remove();
	current.anchor.removeAttribute("aria-describedby");
	current.panel.remove();
}

function installPreviewDismissal(
	button: HTMLButtonElement,
	panel: HTMLElement,
	anchorForPlacement: HTMLElement,
): () => void {
	const ownerDoc = button.ownerDocument;
	const hostDoc = hostDocumentFor(ownerDoc);
	const docs = new Set<Document>([ownerDoc, hostDoc]);
	const win = hostDoc.defaultView ?? window;
	const closeIfOutside = (event: PointerEvent): void => {
		const target = event.target as Node | null;
		if (target && (panel.contains(target) || button.contains(target))) return;
		closePreviewFor(button);
	};
	const keyUp = (event: KeyboardEvent): void => {
		if (!hasPreviewModifier(event)) closePreviewFor(button);
	};
	const escape = (event: KeyboardEvent): void => {
		if (event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		event.stopImmediatePropagation?.();
		closePreviewFor(button);
	};
	const scroll = (event: Event): void => {
		const target = event.target as Node | null;
		if (target && panel.contains(target)) return;
		closePreviewFor(button);
	};
	const resize = (): void => closePreviewFor(button);
	const blur = (): void => closePreviewFor(button);
	for (const doc of docs) {
		doc.addEventListener("pointerdown", closeIfOutside, true);
		doc.addEventListener("keyup", keyUp, true);
		doc.addEventListener("keydown", escape, true);
		doc.addEventListener("scroll", scroll, true);
		doc.addEventListener("wheel", scroll, { capture: true, passive: true });
	}
	win.addEventListener("resize", resize);
	win.addEventListener("blur", blur);
	win.visualViewport?.addEventListener("resize", resize);
	win.visualViewport?.addEventListener("scroll", resize);
	const place = (): void => {
		if (!button.isConnected || !panel.isConnected) {
			closePreviewFor(button);
			return;
		}
		if (anchorForPlacement !== button) positionProxyAnchor(anchorForPlacement, button);
		placeReferencePreview(panel, anchorForPlacement);
	};
	win.requestAnimationFrame(place);
	return () => {
		for (const doc of docs) {
			doc.removeEventListener("pointerdown", closeIfOutside, true);
			doc.removeEventListener("keyup", keyUp, true);
			doc.removeEventListener("keydown", escape, true);
			doc.removeEventListener("scroll", scroll, true);
			doc.removeEventListener("wheel", scroll, true);
		}
		win.removeEventListener("resize", resize);
		win.removeEventListener("blur", blur);
		win.visualViewport?.removeEventListener("resize", resize);
		win.visualViewport?.removeEventListener("scroll", resize);
	};
}

function showCommentPreview(button: HTMLButtonElement, content: HighlightCommentMarkerContent): void {
	const comment = content.comment.trim();
	if (!comment) return;
	if (activePreview?.anchor === button) {
		placeReferencePreview(activePreview.panel, activePreview.proxy ?? button);
		return;
	}
	closeActivePreview();

	const hostDoc = hostDocumentFor(button.ownerDocument);
	const proxy = createProxyAnchor(button, hostDoc);
	const placementAnchor = proxy ?? button;
	if (proxy) positionProxyAnchor(proxy, button);
	const { panel, view, titleEl } = createReferencePreviewFrame(placementAnchor, COMMENT_PREVIEW_CLASS, "批注");
	panel.setAttribute("role", "tooltip");
	const previewId = `unreader-annotation-preview-${++previewSequence}`;
	panel.id = previewId;
	button.setAttribute("aria-describedby", previewId);
	if (titleEl) titleEl.textContent = "批注";
	view.classList.add("unreader-annotation-preview-content");

	const quote = content.quote?.trim();
	if (quote) {
		const quoteEl = hostDoc.createElement("div");
		quoteEl.className = "unreader-annotation-preview-quote";
		quoteEl.textContent = quote;
		view.appendChild(quoteEl);
	}
	const body = hostDoc.createElement("div");
	body.className = "unreader-annotation-preview-body";
	body.textContent = comment;
	view.appendChild(body);

	if (proxy) positionProxyAnchor(proxy, button);
	placeReferencePreview(panel, placementAnchor);
	const disposeGlobal = installPreviewDismissal(button, panel, placementAnchor);
	const disposeHover = dismissAfterHover(button, panel, () => closePreviewFor(button));
	activePreview = { anchor: button, panel, proxy, disposeGlobal, disposeHover };
}

/** 章节 iframe 也使用这枚按钮，因此样式和图标不依赖宿主样式表或 DOM 助手。 */
export function addHighlightCommentMarker(parent: HTMLElement, content: HighlightCommentMarkerContent): HTMLButtonElement {
	const doc = parent.ownerDocument;
	ensureMarkerStyles(doc);
	// 用宿主助手建节点，挂载时由浏览器收养到章节文档。
	const button = createEl("button");
	button.className = COMMENT_MARKER_CLASS;
	button.type = "button";
	const hasIndex = Number.isFinite(content.index) && (content.index ?? 0) > 0;
	button.setAttribute("aria-label", hasIndex
		? `批注 ${content.index}：查看批注，并在标注列表中定位`
		: "查看批注，并在标注列表中定位");
	button.dataset.previewComment = content.comment.trim();
	if (content.annotationId != null) button.dataset.annotationId = String(content.annotationId);

	if (hasIndex) {
		// 圆形数字角标，视觉与 UNagent bot 的批注序号一致（强调色底 + 白字）。
		button.classList.add("is-numbered");
		button.dataset.index = String(content.index);
		const visual = doc.createElement("span");
		visual.className = "unreader-comment-marker-num";
		visual.setAttribute("aria-hidden", "true");
		visual.textContent = String(content.index);
		button.appendChild(visual);
	} else {
		const ns = "http://www.w3.org/2000/svg";
		const svg = doc.createElementNS(ns, "svg");
		svg.setAttribute("viewBox", "0 0 24 24");
		svg.setAttribute("width", "14");
		svg.setAttribute("height", "14");
		svg.setAttribute("fill", "none");
		svg.setAttribute("stroke", "currentColor");
		svg.setAttribute("stroke-width", "1.75");
		svg.setAttribute("stroke-linecap", "round");
		svg.setAttribute("stroke-linejoin", "round");
		svg.setAttribute("aria-hidden", "true");
		const path = doc.createElementNS(ns, "path");
		path.setAttribute("d", "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z");
		svg.appendChild(path);
		button.appendChild(svg);
	}

	button.addEventListener("pointerdown", event => event.stopPropagation());
	button.addEventListener("keydown", event => {
		if (event.key === "Enter" || event.key === " ") event.stopPropagation();
	});
	button.addEventListener("click", event => {
		event.preventDefault();
		event.stopPropagation();
		closePreviewFor(button);
		content.onActivate?.();
	});
	if (!Platform.isMobile) {
		bindReferenceHover(button, (_event, modified) => {
			if (modified) showCommentPreview(button, content);
			else closePreviewFor(button);
		}, { trackMovement: true });
	}
	parent.appendChild(button);
	return button;
}

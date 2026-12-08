import { addHighlightCommentMarker } from "../core/highlightCommentMarker";
import { Notice, Platform, type TFile, type WorkspaceLeaf } from "obsidian";
import type UNreaderPlugin from "../main";
import type { AnnotationFileData, StoredHighlight } from "../core/annotationStore";
import { isFormatEnabled } from "../core/readableFormats";
import { encodePdfAnchor, encodePdfShotAnchor, getPdfProgressPage, parsePdfAnchor, parsePdfProgressAnchor, parsePdfShotAnchor, pdfAnchorPage, pdfAnchorVersion, pdfProgressAnchor, pdfReference, type PdfShotRect } from "../core/pdfAnchors";
import { deleteShot, saveShotPng } from "../core/pdfShots";
import { isPdfFile, PdfLibrary, type PdfBook } from "../core/pdfLibrary";
import { normalizePdfProgressScope, pdfProgressPosition, pdfProgressStops, type PdfProgressStop } from "../core/pdfChapterProgress";
import { highlightColorOf } from "../types";
import { HighlightPopover } from "./highlightPopover";
import { PdfDisplayPanel, clampPdfZoom, readPdfDisplay, writePdfDisplay, type PdfDisplayState, type PdfRailState } from "./pdfDisplayPanel";
import { pdfChild, pdfJsViewer, pdfViewerEl, PDF_PAGE, pdfPageNumber, pdfTextRange, pdfSelectionPosition, getPdfChapters, type PdfChild, type PdfChapter } from "./pdfNative";
import { SelectionToolbar } from "./selectionToolbar";
import { SideNav } from "./sideNav";
import { nextNormalChromeTapAction } from "./chromeTap";
import { ReaderRailController } from "./readerRail";
import { ReaderSearchPanel, searchExcerpt, type ReaderSearchEvent, type ReaderSearchSource } from "./readerSearch";
import type { NativeSidebarContext } from "./sidePanels";
import { NativeChromeGate } from "./nativeChromeGate";
import { hasCoreModal } from "../core/modalFocusGate";
import { clearSelectionOutline, showSelectionOutline } from "./selectionOutline";

const EMPTY = (): AnnotationFileData => ({ highlights: [], bookmarks: [] });
const EMBED = ".pdf-embed[src]";
const RENDERED = ["pagerendered", "textlayerrendered", "rotationchanging", "scalechanging"];
const PDF_CHANGED = "PDF 内容已变化。请重新划选对应文字，再确认迁移。";
const PDF_ERROR = "无法读取或保存 PDF 标注，请重试。";

function report(error: unknown, message = PDF_ERROR): void {
	console.warn("[UNreader PDF]", error);
	new Notice(message);
}

function normalizedText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function clearPaint(root: ParentNode): void {
	root.querySelectorAll(".unreader-pdf-paint").forEach(el => el.remove());
}

function clamp(value: number, min: number, max: number): number {
	return value < min ? min : value > max ? max : value;
}

function clamp01(value: number): number {
	return clamp(value, 0, 1);
}

/** 画布 → PNG 字节。`toBlob` 在某些 WebView 上缺失，退回 dataURL 解码（同样是 PNG）。 */
function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
	return new Promise(resolve => {
		if (typeof canvas.toBlob === "function") {
			canvas.toBlob(blob => resolve(blob), "image/png");
			return;
		}
		try {
			const url = canvas.toDataURL("image/png");
			const base64 = url.slice(url.indexOf(",") + 1);
			const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
			resolve(new Blob([bytes], { type: "image/png" }));
		} catch {
			resolve(null);
		}
	});
}

/** pdf.js 页面对象里我们真正用到的那几个成员（Obsidian 的类型声明没有 `getPage`）。 */
interface PdfRenderPage {
	getViewport(params: { scale: number; rotation?: number }): { width: number; height: number }
	render(params: { canvasContext: CanvasRenderingContext2D; viewport: unknown; transform?: number[] }): { promise: Promise<void> }
}

interface PdfPageSource {
	getPage(page: number): Promise<PdfRenderPage>
}

/** 兜底：直接从**屏幕上已渲染的画布**裁一块（高清重绘不可用时仍能给出截图）。 */
async function cropRenderedCanvas(source: HTMLCanvasElement | null, rect: PdfShotRect): Promise<ArrayBuffer | null> {
	if (!source || !source.width || !source.height) return null;
	const width = Math.max(1, Math.round(source.width * rect.w));
	const height = Math.max(1, Math.round(source.height * rect.h));
	const canvas = createEl("canvas");
	canvas.width = width;
	canvas.height = height;
	const ctx = canvas.getContext("2d");
	if (!ctx) return null;
	ctx.fillStyle = "#ffffff";
	ctx.fillRect(0, 0, width, height);
	try {
		ctx.drawImage(source, rect.x * source.width, rect.y * source.height, rect.w * source.width, rect.h * source.height, 0, 0, width, height);
	} catch (error) {
		console.warn("[UNreader PDF] 无法裁剪已渲染画布", error);
		return null;
	}
	const blob = await canvasToBlob(canvas);
	return blob ? blob.arrayBuffer() : null;
}

function paint(root: HTMLElement, data: AnnotationFileData, version: string, openAnnotation: (anchor: string) => void): void {
	clearPaint(root);
	if (!root.getBoundingClientRect().width) return;
	// 两套页表：文字高亮必须落在**有文字层**的页上（扫描件没有），截图则任何页都能贴。
	const pages = new Map<number, HTMLElement>();
	const allPages = new Map<number, HTMLElement>();
	for (const page of root.querySelectorAll<HTMLElement>(PDF_PAGE)) {
		const number = pdfPageNumber(page);
		if (page.querySelector(".textLayer [data-idx]")) pages.set(number, page);
		allPages.set(number, page);
	}
	const layers = new Map<HTMLElement, HTMLElement>();
	const layerFor = (page: HTMLElement): HTMLElement => {
		let layer = layers.get(page);
		if (!layer) {
			layer = page.createDiv({ cls: "unreader-pdf-paint" });
			layers.set(page, layer);
		}
		return layer;
	};
	/** 页面显示尺寸 ↔ 层内坐标的换算系数（层是 `inset:0`，跟 page 的 CSS 盒子同尺度） */
	const scaleOf = (page: HTMLElement): { sx: number; sy: number; origin: DOMRect } | null => {
		const origin = page.getBoundingClientRect();
		const sx = page.offsetWidth ? origin.width / page.offsetWidth : 1;
		const sy = page.offsetHeight ? origin.height / page.offsetHeight : 1;
		return sx && sy ? { sx, sy, origin } : null;
	};
	for (const item of data.highlights) {
		const comment = item.comment?.trim();
		const itemIndex = data.highlights.indexOf(item) + 1;
		const markComment = (box: HTMLElement): void => {
			if (comment) addHighlightCommentMarker(box, {
				comment,
				quote: item.text,
				annotationId: item.id,
				index: itemIndex,
				onActivate: () => openAnnotation(item.anchor),
			});
		};
		const shot = parsePdfShotAnchor(item.anchor);
		if (shot) {
			if (shot.version !== version) continue;
			const page = allPages.get(shot.page);
			const geometry = page && scaleOf(page);
			if (!page || !geometry) continue;
			const { sx, sy, origin } = geometry;
			const width = origin.width / sx;
			const height = origin.height / sy;
			const box = layerFor(page).createDiv({ cls: "unreader-pdf-shot", attr: { "data-highlight": String(item.id) } });
			box.style.left = `${shot.rect.x * width - page.clientLeft}px`;
			box.style.top = `${shot.rect.y * height - page.clientTop}px`;
			box.style.width = `${shot.rect.w * width}px`;
			box.style.height = `${shot.rect.h * height}px`;
			// 仅描边，框内保持透明；点击框内仍可打开标注操作。
			const tint = highlightColorOf(item.color);
			box.style.borderColor = tint.replace(/[\d.]+\)$/, "1)");
			box.setAttribute("title", "截图标注：点击查看或批注");
			markComment(box);
			continue;
		}
		const anchor = parsePdfAnchor(item.anchor);
		if (!anchor || anchor.version !== version) continue;
		const page = pages.get(anchor.page);
		if (!page) continue;
		const range = pdfTextRange(page, anchor.selection);
		if (!range || normalizedText(range.toString()) !== normalizedText(item.text)) continue;
		const geometry = scaleOf(page);
		if (!geometry) continue;
		const { sx, sy, origin } = geometry;
		let firstLine: DOMRect | undefined;
		let markerBox: HTMLElement | undefined;
		for (const rect of range.getClientRects()) {
			if (rect.width < 1 || rect.height < 1) continue;
			const box = layerFor(page).createDiv({ cls: "unreader-pdf-highlight", attr: { "data-highlight": String(item.id) } });
			box.style.left = `${(rect.left - origin.left) / sx - page.clientLeft}px`;
			box.style.top = `${(rect.top - origin.top) / sy - page.clientTop}px`;
			box.style.width = `${rect.width / sx}px`;
			box.style.height = `${rect.height / sy}px`;
			box.style.background = highlightColorOf(item.color);
			if (!firstLine || (rect.top < firstLine.bottom && rect.bottom > firstLine.top && rect.right > firstLine.right)) {
				firstLine = rect;
				markerBox = box;
			}
		}
		if (markerBox) markComment(markerBox);
	}
}

interface Captured {
	anchor: string
	text: string
}

export class PdfReading {
	readonly library: PdfLibrary;
	private readonly views = new Map<WorkspaceLeaf, PdfTab>();
	private readonly embeds = new Map<HTMLElement, PdfEmbed>();
	private readonly cleanups: (() => void)[] = [];
	private observer: MutationObserver | null = null;
	private frame = 0;
	private refreshTimer = 0;
	private refreshAttempts = 0;
	private stopped = false;
	private layoutReady = false;

	constructor(readonly plugin: UNreaderPlugin) {
		this.library = new PdfLibrary(plugin.app.vault, () => plugin.bookIdentity);
	}

	private get app() { return this.plugin.app; }

	enabled(): boolean {
		return isFormatEnabled("pdf", this.plugin.settings.disabledFormats);
	}

	start(): void {
		const { workspace, vault } = this.app;
		const followReference = (event: MouseEvent) => {
			const link = (event.target as Node | null)?.instanceOf(Element) ? (event.target as Element).closest<HTMLAnchorElement>("a[href]") : null;
			const href = link?.getAttribute("href");
			if (!href?.startsWith("obsidian://unreader-pdf?")) return;
			const { searchParams } = new URL(href);
			const id = searchParams.get("book");
			const annotationId = Number(searchParams.get("annotation"));
			if (!id || !/^book-[a-z0-9-]+$/i.test(id) || !Number.isSafeInteger(annotationId) || annotationId < 1) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			void this.openReference(id, annotationId);
		};
		workspace.containerEl.addEventListener("click", followReference, true);
		this.cleanups.push(() => workspace.containerEl.removeEventListener("click", followReference, true));
		const layout = workspace.on("layout-change", () => this.schedule());
		const fileOpened = workspace.on("file-open", file => { if (isPdfFile(file)) this.schedule(); });
		const active = workspace.on("active-leaf-change", leaf => {
			for (const [owned, view] of this.views) if (owned !== leaf) view.leaveImmersion();
			this.schedule();
		});
		const changed = (file: unknown) => {
			if (!isPdfFile(file)) return;
			this.library.invalidate(file);
			for (const view of this.views.values()) if (view.file === file) view.invalidate();
			this.refreshEmbeds(file);
			this.schedule();
		};
		const modify = vault.on("modify", file => {
			if (isPdfFile(file)) changed(file);
			for (const view of this.views.values()) if (view.book?.notePath === file.path) void view.reload();
			for (const embed of this.embeds.values()) if (embed.book?.notePath === file.path) void embed.reload();
		});
		const rename = vault.on("rename", file => {
			for (const view of this.views.values()) {
				this.library.invalidate(view.file);
				view.rebind();
			}
			if (isPdfFile(file)) this.library.invalidate(file);
			for (const embed of this.embeds.values()) embed.rebind();
			this.schedule();
		});
		const deletion = vault.on("delete", changed);
		this.cleanups.push(() => workspace.offref(layout), () => workspace.offref(fileOpened), () => workspace.offref(active),
			() => vault.offref(modify), () => vault.offref(rename), () => vault.offref(deletion));
		workspace.onLayoutReady(() => {
			if (this.stopped) return;
			this.layoutReady = true;
			this.observer = new MutationObserver(records => {
				for (const record of records) {
					if ([...record.addedNodes, ...record.removedNodes].some(node => node.instanceOf(Element)
						&& (node.matches(".pdf-container, .pdfViewer, .textLayer, .pdf-embed, .workspace-leaf")
							|| node.querySelector(".pdf-container, .pdf-embed")))) {
						this.schedule();
						break;
					}
				}
			});
			this.observer.observe(workspace.containerEl, { childList: true, subtree: true });
			this.schedule();
		});
	}

	stop(): void {
		this.stopped = true;
		this.observer?.disconnect();
		window.cancelAnimationFrame(this.frame);
		window.clearTimeout(this.refreshTimer);
		for (const cleanup of this.cleanups) cleanup();
		for (const view of this.views.values()) view.dispose();
		for (const embed of this.embeds.values()) embed.dispose();
		this.views.clear();
		this.embeds.clear();
	}

	settingsChanged(): void {
		for (const view of this.views.values()) view.applySettings();
		this.schedule();
	}

	toggleTocOnActiveLeaf(): boolean {
		const view = this.activeView();
		if (!view) return false;
		view.toggleToc();
		return true;
	}

	toggleImmersionOnActiveLeaf(): boolean {
		const view = this.activeView();
		if (!view) return false;
		view.toggleImmersion();
		return true;
	}

	highlightOnActiveLeaf(color: string): boolean {
		return this.activeView()?.highlightCurrent(color) ?? false;
	}

	getNativeSidebarContext(leaf: WorkspaceLeaf): NativeSidebarContext | null {
		return this.views.get(leaf)?.getNativeSidebarContext() ?? null;
	}

	getNativeSidebarContextForPath(path: string): NativeSidebarContext | null {
		for (const view of this.views.values()) {
			if (view.file.path === path) return view.getNativeSidebarContext();
		}
		return null;
	}

	async waitForNativeSidebarContext(leaf: WorkspaceLeaf, key: string, timeoutMs = 6_000): Promise<NativeSidebarContext | null> {
		const deadline = Date.now() + timeoutMs;
		do {
			this.scan();
			const context = this.getNativeSidebarContext(leaf);
			if (context?.key === key) return context;
			if (Date.now() >= deadline) break;
			await new Promise<void>(resolve => window.setTimeout(resolve, 50));
		} while (!this.stopped);
		return null;
	}

	syncNativeSidebarToolbarButtons(): void {
		for (const view of this.views.values()) view.syncNativeSidebarToolbarButtons();
	}

	syncCustomButtons(): void {
		for (const view of this.views.values()) view.syncCustomButtons();
	}

	private activeView(): PdfTab | null {
		const leaf = this.app.workspace.getMostRecentLeaf();
		return leaf && this.enabled() ? this.views.get(leaf) ?? null : null;
	}

	rebindStorage(): void {
		for (const view of this.views.values()) {
			this.library.invalidate(view.file);
			view.rebind();
		}
		for (const embed of this.embeds.values()) embed.rebind();
	}

	private schedule(): void {
		this.refreshAttempts = 10;
		if (this.stopped || this.frame || !this.layoutReady) return;
		this.frame = window.requestAnimationFrame(() => {
			this.frame = 0;
			this.scan();
		});
	}

	private scan(): void {
		for (const [leaf, owned] of this.views) {
			if (pdfChild(leaf) === owned.child && owned.child.file === owned.file && owned.child.pdfViewer === owned.viewer && owned.host.isConnected) continue;
			owned.dispose();
			this.views.delete(leaf);
		}
		const current = this.app.workspace.getMostRecentLeaf();
		let waitingForViewer = false;
		for (const leaf of this.app.workspace.getLeavesOfType("pdf")) {
			const child = pdfChild(leaf);
				if (child && !this.views.has(leaf)) {
					const tab = new PdfTab(this, leaf, child);
					this.views.set(leaf, tab);
					if (leaf === current) this.plugin.updateNativeSidebarContext(tab.getNativeSidebarContext(), leaf);
				}
			else if (!child && leaf === current) waitingForViewer = true;
		}
		// 切回延迟加载标签时，原生 child 可能比 file-open 晚几帧就绪。
		if (waitingForViewer && this.refreshAttempts > 0 && !this.refreshTimer) {
			this.refreshAttempts--;
			this.refreshTimer = window.setTimeout(() => {
				this.refreshTimer = 0;
				if (!this.stopped) this.scan();
			}, 160);
		}
		const activeEmbeds = new Set<HTMLElement>();
		if (this.enabled()) {
			for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
				const view = leaf.view as typeof leaf.view & { file?: TFile };
				for (const el of view.containerEl.querySelectorAll<HTMLElement>(EMBED)) {
					const src = el.getAttribute("src")?.split("#", 1)[0];
					const file = src && this.app.metadataCache.getFirstLinkpathDest(src, view.file?.path ?? "");
					if (!isPdfFile(file)) continue;
					activeEmbeds.add(el);
					const existing = this.embeds.get(el);
					if (existing?.file === file) continue;
					existing?.dispose();
					this.embeds.set(el, new PdfEmbed(this, el, file));
				}
			}
		}
		for (const [el, embed] of this.embeds) {
			if (activeEmbeds.has(el)) { embed.redraw(); continue; }
			embed.dispose();
			this.embeds.delete(el);
		}
	}

	private refreshEmbeds(file: TFile): void {
		for (const embed of this.embeds.values()) if (embed.file === file) embed.rebind();
	}

	async edit(book: PdfBook, change: (state: AnnotationFileData) => void): Promise<AnnotationFileData> {
		const data = await this.library.edit(book, change);
		for (const view of this.views.values()) if (view.book?.id === book.id) view.setData(data);
		this.refreshEmbeds(book.file);
		return data;
	}

	async openFromShelf(file: TFile): Promise<WorkspaceLeaf | null> {
		await this.plugin.whenDataReady();
		let target = file.path;
		try {
			const book = await this.library.open(file);
			const page = getPdfProgressPage(this.plugin.getPosition(file.path)?.anchor, book.version);
			if (page) target += `#page=${page}`;
		} catch (error) {
			console.warn("[UNreader PDF] 无法恢复进度", error);
		}
		return this.openNative(target);
	}

	private async openNative(target: string): Promise<WorkspaceLeaf | null> {
		const leaf = this.app.workspace.getLeaf("tab");
		this.app.workspace.setActiveLeaf(leaf);
		await this.app.workspace.openLinkText(target, "", false, { active: true });
		if (leaf.view.getViewType() !== "pdf") return null;
		await this.app.workspace.revealLeaf(leaf);
		this.app.workspace.setActiveLeaf(leaf, { focus: true });
		this.schedule();
		return leaf;
	}

	async openReference(id: string, annotationId: number): Promise<void> {
		try {
			await this.plugin.whenDataReady();
			const file = await this.library.locate(id);
			if (!file) { new Notice("无法唯一确认这份 PDF，请先从文件列表打开它。"); return; }
			const book = await this.library.open(file);
			if (book.id !== id) return;
			const item = (await this.library.read(book)).highlights.find(h => h.id === annotationId);
			if (!item) { new Notice("这条 PDF 标注已不存在。"); return; }
			await this.jump(book, item);
		} catch (error) { report(error, "无法打开这条 PDF 标注。"); }
	}

	async jump(book: PdfBook, item: StoredHighlight): Promise<void> {
		const anchor = parsePdfAnchor(item.anchor);
		const shot = parsePdfShotAnchor(item.anchor);
		const page = anchor?.page ?? shot?.page ?? null;
		if (!page) return;
		const version = anchor?.version ?? shot?.version ?? null;
		this.library.invalidate(book.file);
		const current = await this.library.open(book.file);
		if (current.id !== book.id) throw new Error("文件身份已变化");
		if (version === current.version) {
			await this.openNative(anchor
				? `${book.file.path}#page=${anchor.page}&selection=${anchor.selection}`
				: `${book.file.path}#page=${page}`);
			return;
		}
		// 截图的位置 token 里没有「原文」，没法重新划选迁移 —— 能做的只有跳回原页，
		// 图片本身还在，不会因为 PDF 被替换就丢。
		if (!anchor) {
			new Notice("PDF 内容已变化：截图仍保留，请对照原页位置确认。");
			await this.openNative(`${book.file.path}#page=${page}`);
			return;
		}
		if (!this.enabled()) {
			new Notice("请开启 PDF 阅读增强，再重新划选以迁移批注。");
			return;
		}
		const leaf = await this.openNative(book.file.path);
		if (!leaf) return;
		new Notice(PDF_CHANGED);
		for (let i = 0; i < 80 && !this.stopped && leaf.view.getViewType() === "pdf"; i++) {
			this.scan();
			const tab = this.views.get(leaf);
			if (tab?.book?.id === book.id) { tab.beginMigration(item); return; }
			await new Promise<void>(resolve => window.setTimeout(resolve, 50));
		}
		new Notice("查看器还未就绪，请重试批注链接。");
	}
}

class PdfEmbed {
	book: PdfBook | null = null;
	private readonly observer: MutationObserver;
	private readonly size: ResizeObserver;
	private data = EMPTY();
	private revision = 0;
	private frame = 0;
	private disposed = false;

	constructor(private readonly owner: PdfReading, private readonly root: HTMLElement, readonly file: TFile) {
		this.observer = new MutationObserver(records => {
			if (records.some(record => record.type === "attributes" || [...record.addedNodes, ...record.removedNodes].some(node =>
				node.instanceOf(Element) && !node.closest(".unreader-pdf-paint") && !node.matches(".unreader-pdf-paint, .unreader-pdf-highlight")))) this.redraw();
		});
		this.observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-main-rotation", "data-loaded"] });
		this.size = new ResizeObserver(() => this.redraw());
		this.size.observe(root);
		this.rebind();
	}

	rebind(): void {
		this.book = null;
		this.data = EMPTY();
		clearPaint(this.root);
		void this.reload();
	}

	async reload(): Promise<void> {
		const revision = ++this.revision;
		try {
			await this.owner.plugin.whenDataReady();
			const book = await this.owner.library.open(this.file);
			const data = await this.owner.library.read(book);
			if (this.disposed || revision !== this.revision) return;
			this.book = book;
			this.data = data;
			this.redraw();
		} catch (error) { console.warn("[UNreader PDF] 无法读取嵌入页标注", error); }
	}

	redraw(): void {
		if (this.frame || this.disposed || !this.book) return;
		this.frame = window.requestAnimationFrame(() => {
			this.frame = 0;
			if (!this.disposed && this.book) paint(
				this.root,
				this.data,
				this.book.version,
				anchor => void this.owner.plugin.openAnnotationInNativeSidebar(`book:${this.file.path}`, anchor),
			);
		});
	}

	dispose(): void {
		this.disposed = true;
		this.observer.disconnect();
		this.size.disconnect();
		window.cancelAnimationFrame(this.frame);
		clearPaint(this.root);
	}
}

class PdfTab {
	readonly host: HTMLElement;
	readonly file: TFile;
	readonly viewer: PdfChild["pdfViewer"];
	book: PdfBook | null = null;
	private data = EMPTY();
	private readonly abort = new AbortController();
	private readonly events: [string, () => void][] = [];
	private readonly size: ResizeObserver;
	private readonly nav: SideNav;
	private readonly rail: ReaderRailController;
	private readonly search: ReaderSearchPanel;
	private readonly bodyObserver: MutationObserver;
	private readonly toolbar: SelectionToolbar;
	private readonly popover: HighlightPopover;
	private readonly notesBtn: HTMLElement;
	private readonly displayBtn: HTMLElement;
	/** 框选截图入口（功能轨） */
	private readonly shotBtn: HTMLElement;
	/** 框选截图模式：开着的时候正文的指针事件在 document 捕获阶段就被拦住 ——
	 *  既挡 pdf.js 自己的文字选择，也挡触摸滚动，指针只用来画选框。 */
	private shotMode = false;
	private shotDrag: { page: HTMLElement; pageNo: number; startX: number; startY: number; box: HTMLElement } | null = null;
	private readonly display: PdfDisplayPanel;
	private displayState: PdfDisplayState;
	/** 本次文档是否已经套过显示偏好（pagesinit 之前设为 false，避免每页渲染都重置缩放） */
	private displayApplied = false;
	private readonly chrome: HTMLElement;
	private readonly fill: HTMLElement;
	private readonly switchEl: HTMLButtonElement;
	private readonly migration: HTMLElement;
	private sidebarContext: NativeSidebarContext | null = null;
	private chapters: PdfChapter[] = [];
	private progressStops: PdfProgressStop[] = [];
	private segmentStops: PdfProgressStop[] = [];
	private progressLayoutDirty = true;
	private progressFrame = 0;
	private progressChapter: number | null = null;
	private outlineStarted = false;
	private captured: Captured | null = null;
	private migrateItem: StoredHighlight | null = null;
	private sequence = 0;
	private disposed = false;
	private frame = 0;
	private selectionTimer = 0;
	private pageTimer = 0;
	private lastPage = 0;
	private pointerBusy = false;
	/** 左缘功能轨「选区模式」的两个持有者（划词工具条 / 高亮编辑工具条）：
	 *  任一条在轨内就保持展开，互不覆盖（与 readerView 同一口径）。 */
	private toolbarInRail = false;
	private popoverInRail = false;
	private validViewer = true;
	private nativeDocument: PdfChild["pdfViewer"]["pdfDocument"];
	private activeImmersion = false;
	private releaseHistory: (() => void) | null = null;
	private readonly scrollTarget: HTMLElement;
	private readonly selectionOutlineOwner = {};
	private chromeHidden = false;
	private chromeRevealed = false;
	private immersionRevealed = false;
	private readonly pageHistory: number[] = [];

	constructor(private readonly owner: PdfReading, private readonly leaf: WorkspaceLeaf, readonly child: PdfChild) {
		this.nav = new SideNav();
		this.nav.setPinStorageKey("unreader-pdf-rail-pin");
		this.host = leaf.view.containerEl;
		this.host.addClass("unreader-pdf-enhanced");
		this.file = child.file;
		this.viewer = child.pdfViewer;
		this.scrollTarget = child.containerEl;
		this.nativeDocument = child.pdfViewer.pdfDocument;
		this.chrome = this.host.createDiv({ cls: "unreader-pdf-chrome unreader-md-root" });
		this.fill = this.chrome.createDiv({ cls: "unreader-progress" }).createDiv({ cls: "unreader-progress-fill" });
		const rails = this.chrome.createDiv({ cls: "unreader-pdf-rails" });
		rails.append(this.nav.actionsEl, this.nav.navEl);
		this.search = new ReaderSearchPanel({
			placeholder: "搜索 PDF 正文与批注…",
			sources: () => [this.annotationSearchSource(), this.pdfTextSearchSource()],
			onOpenChange: open => {
				this.rail.sync();
				this.nav.setActionsPanelOpen(open || this.display.isOpen() || this.nav.isPanelOpen());
			},
		});
		this.chrome.append(this.search.containerEl);
		this.rail = new ReaderRailController(this.nav);
		this.rail.mount({
			back: {
				run: () => this.goBackNative(),
				state: () => ({ disabled: this.pageHistory.length === 0 }),
			},
			toc: {
				run: () => this.nav.togglePanel("actions"),
				state: () => ({
					active: this.nav.isPanelOpen(),
					label: this.nav.isPanelOpen() ? "关闭目录" : "打开目录",
				}),
			},
			search: {
				run: () => this.search.toggle(),
				state: () => ({
					active: this.search.isOpen(),
					label: this.search.isOpen() ? "关闭正文与批注搜索" : "搜索 PDF 正文与批注",
				}),
			},
			annotations: {
				run: () => this.openNativeAnnotations(),
				state: () => {
					const active = this.owner.plugin.getNativeSidebarMode() === "annotations"
						&& this.owner.plugin.getNativeSidebarContext()?.key === this.getNativeSidebarContext().key;
					return {
						active,
						label: active ? "当前 PDF 标注列表已打开" : "显示当前 PDF 标注列表",
					};
				},
			},
			bookmark: {
				run: () => void this.addBookmark(),
				state: () => ({ label: "添加当前页书签" }),
			},
			appearance: {
				run: () => this.toggleDisplay(),
				state: () => {
					const open = (this.display as PdfDisplayPanel | undefined)?.isOpen() ?? false;
					return {
						active: open,
						label: open ? "关闭 PDF 阅读设置" : "PDF 阅读设置",
						icon: "sliders-horizontal",
						pressed: open,
					};
				},
			},
			shot: {
				run: () => this.toggleShotMode(),
				state: () => ({
					active: this.shotMode,
					label: this.shotMode ? "退出框选截图" : "框选截图（可批注）",
				}),
			},
			immersion: {
				run: () => this.toggleImmersion(),
				state: () => ({
					active: this.activeImmersion,
					label: this.activeImmersion ? "退出全沉浸" : "进入全沉浸",
				}),
			},
			settings: {
				run: () => this.owner.plugin.openPluginSettings(),
			},
		});
		this.notesBtn = this.rail.get("annotations")!;
		this.displayBtn = this.rail.get("appearance")!;
		// 截图标注：扫描件、图表、公式、整段版式排版 —— 这些内容划选文字没有意义，
		// 用户要的是「把这一块原样留下来并写上自己的想法」。截下来的是一张 PNG，
		// 落进同一条标注模型里（面板、旁车笔记、批注、删除都是一套）。
		this.shotBtn = this.rail.get("shot")!;
		this.displayState = readPdfDisplay();
		this.display = new PdfDisplayPanel({
			initial: () => this.displayState,
			currentScale: () => pdfJsViewer(this.child)?.currentScale ?? null,
			change: next => this.applyDisplay(next),
			rail: {
				read: () => {
					const a = this.owner.plugin.settings.appearance;
					return {
						railScale: Math.max(0.8, Math.min(1.6, Number(a.railScale ?? 1) || 1)),
						showTocRail: a.showTocRail !== false,
						chapterProgress: a.chapterProgress !== false,
						progressScope: normalizePdfProgressScope(this.owner.plugin.settings.pdfProgressScope),
						immersionKeepToc: a.fullImmersionShowTocRail === true,
						immersionKeepProgress: a.fullImmersionShowChapterProgress === true,
					};
				},
				write: patch => this.writeRail(patch),
			},
			onOpenChange: open => {
				this.displayBtn.setAttribute("aria-expanded", String(open));
				this.rail.sync();
				this.nav.setActionsPanelOpen(open || this.search.isOpen() || this.nav.isPanelOpen());
			},
		});
		this.switchEl = this.chrome.createEl("button", { cls: "unreader-immersion-switch", attr: { type: "button", "aria-label": "进入全沉浸", "aria-pressed": "false" } });
		const pull = this.switchEl.createSpan({ cls: "unreader-immersion-switch-pull" });
		for (const part of ["stem", "bar-mid", "bar-long", "bar-short"]) pull.createSpan({ cls: `unreader-immersion-switch-${part}` });
		this.switchEl.createSpan({ cls: "unreader-immersion-switch-hit" });
		this.switchEl.addEventListener("click", () => this.toggleImmersion());
		this.migration = this.chrome.createDiv({ cls: "unreader-pdf-migration", attr: { hidden: "" } });
		this.toolbar = new SelectionToolbar({
			onCopy: text => { void navigator.clipboard.writeText(text).catch(error => report(error)); },
			onTranslate: () => undefined,
			onHighlight: color => { void this.saveSelection(color); },
			onComment: (_text, comment, color) => { void this.saveSelection(color, comment); },
			onDismissSelection: () => this.host.ownerDocument.getSelection()?.removeAllRanges(),
		});
		this.toolbar.setTranslateEnabled(false);
		this.toolbar.setBoundsResolver(() => this.bounds());
		this.toolbar.setFixed(Platform.isMobile);
		this.toolbar.setSnapToHardBottom(Platform.isMobile);
		this.chrome.append(this.toolbar.containerEl);
		this.toolbar.setRailHost(this.nav.getSelectionToolbarHost());
		this.toolbar.setOnVisibilityChange((_visible, inRailMode) => {
			this.toolbarInRail = inRailMode;
			this.nav.setSelectionMode(this.toolbarInRail || this.popoverInRail);
		});
		this.popover = new HighlightPopover({
			avoidNativeBars: true,
			onColor: (id, color) => { void this.updateItem(id, { color }); },
			onComment: (id, comment) => this.updateItem(id, { comment }),
			onDelete: id => this.deleteItem(id),
		});
		this.popover.setBoundsResolver(() => this.bounds());
		// 点 PDF 高亮后的编辑按钮同样进左缘功能轨（用户 2026-12-02 报「点高亮还是弹浮动工具栏」）：
		// 与划词工具条共用同一枚挂载槽与同一套 setSelectionMode 口径。
		this.popover.setRailHost(this.nav.getSelectionToolbarHost());
		this.popover.setOnVisibilityChange((_visible, inRailMode) => {
			this.popoverInRail = inRailMode;
			this.nav.setSelectionMode(this.toolbarInRail || this.popoverInRail);
		});
		this.chrome.append(this.popover.containerEl);
		this.chrome.append(this.display.containerEl);
		this.nav.onPanelOpenChange = () => {
			this.rail.sync();
			this.nav.setActionsPanelOpen(this.display.isOpen() || this.search.isOpen() || this.nav.isPanelOpen());
		};
		const { signal } = this.abort;
		this.host.ownerDocument.addEventListener("selectionchange", () => {
			this.paintSelectionOutline();
			this.queueSelection();
		}, { signal });
		this.host.ownerDocument.addEventListener("pointerup", () => {
			if (!this.pointerBusy) return;
			this.pointerBusy = false;
			this.paintSelectionOutline();
			this.queueSelection();
		}, { signal });
		this.host.ownerDocument.addEventListener("pointercancel", () => {
			this.pointerBusy = false;
			this.paintSelectionOutline();
			this.queueSelection();
		}, { signal });
		// 截图框选：必须挂在 **document 捕获阶段**。页面自己（pdf.js 文本层）的 pointerdown
		// 先于正文上的冒泡监听执行，只在 scrollTarget 上拦是拦不住的 —— 结果会是
		// 「一边拖选框一边选中一片文字」。
		this.host.ownerDocument.addEventListener("pointerdown", this.onShotPointerDown, { signal, capture: true });
		this.host.ownerDocument.addEventListener("pointermove", this.onShotPointerMove, { signal, capture: true });
		this.host.ownerDocument.addEventListener("pointerup", this.onShotPointerUp, { signal, capture: true });
		this.scrollTarget.addEventListener("pointerdown", () => {
			this.pointerBusy = true;
			this.toolbar.hide();
			this.popover.hide();
		}, { signal });
		this.scrollTarget.addEventListener("click", event => this.onClick(event), { signal });
		// 原生 pdf.js 的内层容器滚动；捕获阶段也能收到后来挂载的滚动容器事件。
		this.scrollTarget.addEventListener("scroll", () => {
			this.paintSelectionOutline();
			this.queueProgress();
		}, { signal, capture: true, passive: true });
		this.host.ownerDocument.addEventListener("keydown", event => {
			if (event.key !== "Escape" || event.defaultPrevented || hasCoreModal(this.host.ownerDocument)) return;
			// 截图模式先退截图：用户在框选里按 Esc 想要的是「不截了」，不是退出沉浸。
			if (this.shotMode) {
				event.preventDefault();
				event.stopPropagation();
				this.exitShotMode();
				return;
			}
			if (this.activeImmersion) {
				event.preventDefault();
				event.stopPropagation();
				this.leaveImmersion();
			}
		}, { signal });
		this.host.ownerDocument.defaultView?.addEventListener("popstate", () => this.leaveImmersion(), { signal });
		this.size = new ResizeObserver(() => { this.syncChromeTop(); this.queueProgress(true); this.redraw(); });
		this.size.observe(this.host);
		// 官方移动端导航条靠 `body.is-hidden-nav` 开关：它一出现/消失，灯绳的让位量就变了。
		this.bodyObserver = new MutationObserver(() => this.syncChromeTop());
		this.bodyObserver.observe(this.host.ownerDocument.body, { attributes: true, attributeFilter: ["class"] });
		const header = this.host.querySelector(":scope > .view-header");
		// 同 syncChromeTop：`.pdf-toolbar` 在 `.view-content` 里，从 `.pdf-container` 查不到。
		const nativeToolbar = this.host.querySelector(".pdf-toolbar");
		if (header) this.size.observe(header);
		if (nativeToolbar) this.size.observe(nativeToolbar);
		const nativeSidebar = this.scrollTarget.querySelector(".pdf-sidebar-container");
		if (nativeSidebar) this.size.observe(nativeSidebar);
		this.observeContentSize();
		for (const name of RENDERED) this.on(name, () => this.onRender());
		this.on("pagesinit", () => this.onRender());
		this.on("pagechanging", () => this.onPage());
		this.on("sidebarviewchanged", () => this.scheduleChromeSync());
		for (const name of ["pagesloaded", "scalechanging", "rotationchanging", "scrollmodechanged", "spreadmodechanged"]) {
			this.on(name, () => this.queueProgress(true));
		}
		this.applySettings();
		this.loadOutline();
		this.rebind();
		this.syncCustomButtons();
		this.syncNativeSidebarToolbarButtons();
		// 移动端的页首/PDF 工具栏是异步挂上的，首帧量不到高度就会把灯绳停在 top:0。
		this.scheduleChromeSync();
	}

	private on(name: string, fn: () => void): void {
		this.events.push([name, fn]);
		this.viewer.eventBus.on(name, fn);
	}

	private bounds() {
		const rect = this.host.getBoundingClientRect();
		const viewport = this.host.ownerDocument.defaultView?.visualViewport;
		const bottom = viewport ? Math.min(rect.bottom, viewport.height + viewport.offsetTop) : rect.bottom;
		return { width: rect.width, height: Math.max(0, bottom - rect.top) };
	}

	private nativeBackButton(): HTMLButtonElement | null {
		const view = this.leaf.view as unknown as { backButtonEl?: HTMLButtonElement };
		if (view.backButtonEl?.isConnected) return view.backButtonEl;
		return this.host.querySelector<HTMLButtonElement>(
			":scope > .view-header .view-header-nav-buttons button, :scope > .view-header button",
		);
	}

	private goBackNative(): void {
		const previous = this.pageHistory.pop();
		if (previous != null) {
			this.jumpToPage(previous, false);
			return;
		}
		const button = this.nativeBackButton();
		if (button && !button.disabled) button.click();
	}

	/** 自定义命令按钮复用 SideNav 的唯一槽；命令缺失时与划词条同样置灰。 */
	syncCustomButtons(): void {
		const buttons = this.owner.plugin.settings.customButtons ?? [];
		this.nav.setCustomButtons(
			buttons.filter(button => button.showInRail !== false).map(button => ({
				id: button.id,
				commandId: button.commandId,
				label: button.label,
				icon: button.icon,
			})),
			commandId => this.owner.plugin.runCustomButtonCommand(commandId),
			commandId => this.owner.plugin.commandExists(commandId),
		);
	}

	private jumpToPage(page: number, record = true, selection?: string): void {
		const target = Math.max(1, Math.min(this.viewer.pagesCount || page, Math.floor(page)));
		if (record && this.viewer.page !== target) {
			this.pageHistory.push(this.viewer.page);
			if (this.pageHistory.length > 40) this.pageHistory.shift();
		}
		const inner = pdfJsViewer(this.child);
		try {
			if (inner) inner.currentPageNumber = target;
			else (this.viewer as unknown as { currentPageNumber?: number }).currentPageNumber = target;
			if (selection) {
				const pageElement = this.scrollTarget.querySelector<HTMLElement>(`${PDF_PAGE}[data-page-number="${target}"]`);
				const range = pageElement ? pdfTextRange(pageElement, selection) : null;
				if (range) {
					const ownerWindow = this.host.ownerDocument.defaultView;
					pageElement?.scrollIntoView({ block: "start" });
					ownerWindow?.getSelection()?.removeAllRanges();
				}
			}
		} catch (error) {
			console.warn("[UNreader PDF] 无法跳转页面", error);
		}
		this.rail.sync();
		this.queueProgress(true);
		this.redraw();
	}

	private nextAnnotationId(data: AnnotationFileData): number {
		return Math.max(
			Date.now(),
			...data.highlights.map(item => item.id + 1),
			...data.bookmarks.map(item => item.id + 1),
		);
	}

	async addBookmark(): Promise<void> {
		if (!this.book || !this.validViewer) {
			new Notice("PDF 还没准备好，请稍后再试。");
			return;
		}
		const page = this.viewer.page;
		if (!Number.isSafeInteger(page) || page < 1) return;
		try {
			await this.owner.edit(this.book, data => {
				data.bookmarks.push({
					id: this.nextAnnotationId(data),
					anchor: pdfProgressAnchor(this.book!.version, page),
					label: `第 ${page} 页`,
				});
			});
			new Notice(`已添加第 ${page} 页书签`);
		} catch (error) {
			report(error, "无法保存 PDF 书签，请重试。");
		}
	}

	private async deleteBookmark(id: number): Promise<void> {
		if (!this.book) return;
		try {
			await this.owner.edit(this.book, data => {
				data.bookmarks = data.bookmarks.filter(item => item.id !== id);
			});
		} catch (error) { report(error); }
	}

	private async renameBookmark(id: number, label: string): Promise<void> {
		if (!this.book) return;
		try {
			await this.owner.edit(this.book, data => {
				const item = data.bookmarks.find(bookmark => bookmark.id === id);
				if (item) item.label = label;
			});
		} catch (error) { report(error); }
	}

	private annotationPage(anchor: string): number | null {
		return pdfAnchorPage(anchor) ?? parsePdfProgressAnchor(anchor)?.page ?? null;
	}

	private annotationSearchSource(): ReaderSearchSource {
		return {
			id: "pdf-annotations",
			search: async function* (this: PdfTab, query: string, token: { aborted: boolean }): AsyncGenerator<ReaderSearchEvent> {
				const q = query.trim().toLocaleLowerCase();
				if (!q) return;
				for (const item of this.data.highlights) {
					if (token.aborted) return;
					const page = this.annotationPage(item.anchor);
					const haystack = `${item.text}\n${item.comment ?? ""}`;
					const index = haystack.toLocaleLowerCase().indexOf(q);
					if (index < 0) continue;
					const excerpt = searchExcerpt(haystack, index, query.length);
					yield {
						type: "match",
						match: {
							source: "标注",
							label: page ? `第 ${page} 页` : "当前位置",
							...excerpt,
							jump: () => {
								if (page) this.jumpToPage(page);
							},
						},
					};
				}
				for (const item of this.data.bookmarks) {
					if (token.aborted) return;
					const page = this.annotationPage(item.anchor);
					const label = item.label || (page ? `第 ${page} 页` : "书签");
					const index = label.toLocaleLowerCase().indexOf(q);
					if (index < 0 && page && String(page).includes(q)) {
						yield {
							type: "match",
							match: {
								source: "书签",
								label,
								pre: "第 ",
								match: String(page),
								post: " 页",
								jump: () => this.jumpToPage(page),
							},
						};
						continue;
					}
					if (index < 0) continue;
					const excerpt = searchExcerpt(label, index, query.length);
					yield {
						type: "match",
						match: {
							source: "书签",
							label,
							...excerpt,
							jump: () => {
								if (page) this.jumpToPage(page);
							},
						},
					};
				}
			}.bind(this),
		};
	}

	private pdfTextSearchSource(): ReaderSearchSource {
		return {
			id: "pdf-text",
			search: async function* (this: PdfTab, query: string, token: { aborted: boolean }): AsyncGenerator<ReaderSearchEvent> {
				const pdf = this.viewer.pdfDocument;
				const pages = Math.max(0, Number(pdf?.numPages ?? this.viewer.pagesCount) || 0);
				if (!pdf?.getPage || !pages) {
					yield { type: "notice", text: "PDF 正文尚未加载，暂时只能搜索批注和书签。" };
					return;
				}
				const q = query.trim().toLocaleLowerCase();
				let textPages = 0;
				for (let pageNo = 1; pageNo <= pages; pageNo++) {
					if (token.aborted) return;
					let text = "";
					try {
						const page = await pdf.getPage(pageNo);
						const content = await page.getTextContent();
						text = content.items.map(item => item.str ?? "").join(" ").replace(/\s+/g, " ").trim();
					} catch { /* 单页读不到不影响其余页 */ }
					if (text) textPages++;
					if (text) {
						let from = 0;
						const lower = text.toLocaleLowerCase();
						while (from < lower.length) {
							const index = lower.indexOf(q, from);
							if (index < 0) break;
							const excerpt = searchExcerpt(text, index, query.length);
							yield {
								type: "match",
								match: {
									source: "正文",
									label: `第 ${pageNo} 页`,
									...excerpt,
									jump: () => this.jumpToPage(pageNo),
								},
							};
							from = index + Math.max(1, query.length);
						}
					}
					if (pageNo % 3 === 0 || pageNo === pages) yield { type: "progress", progress: pageNo / pages };
				}
				if (!textPages) {
					yield { type: "notice", text: "这份 PDF 没有可搜索的文字层（可能是扫描件），已显示批注与书签结果。" };
				}
			}.bind(this),
		};
	}

	applySettings(): void {
		const enabled = this.owner.enabled();
		this.chrome.hidden = !enabled;
		if (!enabled) {
			this.leaveImmersion();
			this.exitShotMode();
			this.display.close();
			this.toolbar.hide();
			this.popover.hide();
			clearPaint(this.scrollTarget);
		}
		const appearance = this.owner.plugin.settings.appearance;
		this.chrome.style.setProperty("--unreader-rail-scale", String(appearance.railScale ?? 1));
		this.nav.setRailVisible(appearance.showTocRail);
		this.nav.setActionsVisible(appearance.normalModeShowToolbar);
		this.nav.setChapterProgressEnabled(appearance.chapterProgress);
		this.chrome.classList.toggle("full-immersion-show-toc", appearance.fullImmersionShowTocRail);
		this.chrome.classList.toggle("full-immersion-show-progress", appearance.fullImmersionShowChapterProgress);
		this.fill.parentElement?.classList.toggle("is-off", !appearance.chapterProgress);
		if (!enabled) {
			this.chrome.removeClass("chrome-hidden");
			this.chrome.removeClass("chrome-revealed");
			this.chromeHidden = false;
			this.chromeRevealed = false;
		} else if (!this.activeImmersion && appearance.normalModeShowToolbar === false) {
			this.chrome.addClass("chrome-hidden");
			this.chrome.removeClass("chrome-revealed");
			this.chromeHidden = true;
			this.chromeRevealed = false;
		}
		this.segmentStops = pdfProgressStops(this.progressStops, normalizePdfProgressScope(this.owner.plugin.settings.pdfProgressScope));
		this.rail.sync();
		this.queueProgress();
		this.syncChromeTop();
		this.redraw();
	}

	rebind(): void {
		this.book = null;
		this.pageHistory.length = 0;
		this.setData(EMPTY());
		void this.reload();
	}

	invalidate(): void {
		this.validViewer = false;
		this.captured = null;
		this.exitShotMode();
		this.toolbar.hide();
		this.popover.hide();
		clearPaint(this.scrollTarget);
		this.rebind();
	}

	async reload(): Promise<void> {
		const revision = ++this.sequence;
		try {
			await this.owner.plugin.whenDataReady();
			const book = await this.owner.library.open(this.file);
			const data = await this.owner.library.read(book);
			if (this.disposed || revision !== this.sequence) return;
			this.book = book;
			this.owner.plugin.getPosition(book.file.path);
			this.setData(data);
			this.queueProgress();
		} catch (error) { console.warn("[UNreader PDF] 无法读取标注", error); }
	}

	setData(data: AnnotationFileData): void {
		this.data = data;
		this.owner.plugin.refreshNativeSidebarAnnotations(this.getNativeSidebarContext().key);
		this.rail.sync();
		this.redraw();
	}

	getNativeSidebarContext(): NativeSidebarContext {
		if (this.sidebarContext) return this.sidebarContext;
		const key = `book:${this.file.path}`;
		this.sidebarContext = {
			key,
			kind: "pdf",
			title: this.file.basename,
			pickerMode: "bookshelf",
			bookPath: this.file.path,
			annotation: {
				key,
				data: () => ({
					highlights: this.data.highlights.map(item => ({ ...item, stale: this.isStale(item.anchor) })),
					bookmarks: this.data.bookmarks.map(item => ({ ...item, stale: this.isStale(item.anchor) })),
				}),
				onJump: anchor => {
					const item = this.data.highlights.find(candidate => candidate.anchor === anchor);
					if (item) {
						const page = this.annotationPage(item.anchor);
						if (page) this.jumpToPage(page, true, parsePdfAnchor(item.anchor)?.selection);
						return;
					}
					const bookmark = this.data.bookmarks.find(candidate => candidate.anchor === anchor);
					const page = bookmark && this.annotationPage(bookmark.anchor);
					if (page) this.jumpToPage(page);
				},
				onPreview: (item, anchorEl) => this.showItem(item, anchorEl.getBoundingClientRect()),
				onComment: (id, comment) => this.updateItem(id, { comment }),
				onCopyReference: item => {
					const link = this.book && pdfReference(this.book.id, item.id);
					if (link) void navigator.clipboard.writeText(link).catch(error => report(error));
				},
				onDeleteHighlight: id => this.deleteItem(id),
				onDeleteBookmark: id => { void this.deleteBookmark(id); },
				onRenameBookmark: (id, label) => { void this.renameBookmark(id, label); },
				getPageForAnchor: anchor => {
					const page = this.annotationPage(anchor);
					return page && !this.isStale(anchor) ? { page, total: this.viewer.pagesCount } : null;
				},
				commentEnabled: () => !this.disposed,
			},
		};
		return this.sidebarContext;
	}

	syncNativeSidebarToolbarButtons(): void {
		const context = this.getNativeSidebarContext();
		const active = this.owner.plugin.getNativeSidebarMode() === "annotations"
			&& this.owner.plugin.getNativeSidebarContext()?.key === context.key;
		this.notesBtn.toggleClass("is-active", active);
		const label = active ? "当前 PDF 标注列表已打开" : "显示当前 PDF 标注列表";
		this.notesBtn.setAttribute("aria-label", label);
		this.notesBtn.setAttribute("title", label);
		this.rail.sync();
	}

	private openNativeAnnotations(): void {
		const context = this.getNativeSidebarContext();
		this.owner.plugin.updateNativeSidebarContext(context, this.leaf);
		void this.owner.plugin.openSidePanel("annotations", context).catch(error => report(error, "无法打开 PDF 标注侧栏。"));
		this.rail.sync();
	}

	private openAnnotationPanel(anchor: string): void {
		const context = this.getNativeSidebarContext();
		this.owner.plugin.updateNativeSidebarContext(context, this.leaf);
		void this.owner.plugin.openAnnotationInNativeSidebar(context.key, anchor)
			.catch(error => report(error, "无法打开 PDF 标注侧栏。"));
		this.rail.sync();
	}

	private isStale(anchor: string): boolean {
		// 文字划选与框选截图共用同一套版本判定：PDF 文件变了，旧位置就都不可信。
		const version = pdfAnchorVersion(anchor) ?? parsePdfProgressAnchor(anchor)?.version ?? null;
		return version !== null && version !== this.book?.version;
	}

	private redraw(): void {
		if (this.frame || this.disposed) return;
		this.frame = window.requestAnimationFrame(() => {
			this.frame = 0;
			if (this.owner.enabled() && this.book && this.validViewer) {
				paint(
					this.scrollTarget,
					this.data,
					this.book.version,
					anchor => this.openAnnotationPanel(anchor),
				);
			}
		});
	}

	private onRender(): void {
		const pdf = this.viewer.pdfDocument;
		if (pdf && pdf !== this.nativeDocument) {
			this.nativeDocument = pdf;
			this.pageHistory.length = 0;
			this.outlineStarted = false;
			this.chapters = [];
			this.progressStops = [];
			this.segmentStops = [];
			this.queueProgress(true);
			this.validViewer = true;
			this.lastPage = 0;
			this.displayApplied = false;
			this.rebind();
		}
		// 只在新文档的第一次渲染套一次显示偏好：`pagerendered` 每页都会来，
		// 每次都写缩放会把用户手动捏合放大 / 官方缩放菜单的效果当场抹掉。
		// `pagesCount > 0` 是前提：pagesinit 之前的 `_setScale` 会因为没有 page 直接返回，
		// 那时候标记成「已应用」就再也不会补上了。
		if (!this.displayApplied && this.viewer.pagesCount > 0 && pdfJsViewer(this.child)) {
			this.displayApplied = true;
			this.observeContentSize();
			this.applyDisplayNow();
		}
		this.loadOutline();
		this.redraw();
	}

	private loadOutline(): void {
		if (this.outlineStarted || !this.viewer.pdfDocument?.getOutline) return;
		this.outlineStarted = true;
		const document = this.viewer.pdfDocument;
		void getPdfChapters(this.child).then(chapters => {
			// 目录是异步解析的：期间用户可能已经换了文件，旧文档的目录绝不能盖到新书上。
			if (this.disposed || this.viewer.pdfDocument !== document) return;
			this.chapters = chapters;
			this.progressChapter = null;
			this.nav.renderEntries(chapters.map((chapter, id) => ({
				label: chapter.title, depth: chapter.depth, id, navKey: id, href: "", sectionIndex: null,
			})), entry => {
				const chapter = chapters[entry.navKey ?? -1];
				if (chapter) {
					this.pageHistory.push(this.viewer.page);
					if (this.pageHistory.length > 40) this.pageHistory.shift();
					void this.viewer.pdfLinkService.goToDestination(chapter.destination)
						.then(() => this.rail.sync())
						.catch(error => report(error, "无法跳到该章节。"));
				}
			});
			this.queueProgress(true);
		}).catch(error => console.warn("[UNreader PDF] 无法读取目录", error));
	}

	private getProgressScroller(): HTMLElement | null {
		return pdfJsViewer(this.child)?.container ?? this.scrollTarget.querySelector<HTMLElement>(".pdf-viewer-container");
	}

	private observeContentSize(): void {
		const scroller = this.getProgressScroller();
		const content = pdfViewerEl(this.child);
		if (scroller) this.size.observe(scroller);
		if (content) this.size.observe(content);
	}

	private queueProgress(layoutChanged = false): void {
		if (layoutChanged) this.progressLayoutDirty = true;
		if (this.progressFrame || this.disposed || this.chrome.hidden) return;
		this.progressFrame = window.requestAnimationFrame(() => {
			this.progressFrame = 0;
			this.updateProgress();
		});
	}

	private updateProgress(): void {
		const scroller = this.getProgressScroller();
		if (!scroller?.clientHeight || this.chrome.hidden) return;
		if (this.progressLayoutDirty) {
			this.progressLayoutDirty = false;
			const inner = pdfJsViewer(this.child);
			const contentTop = scroller.getBoundingClientRect().top + scroller.clientTop - scroller.scrollTop;
			this.progressStops = this.chapters.flatMap((chapter, index) => {
				const view = inner?.getPageView?.(chapter.page - 1);
				const page = view?.div ?? scroller.querySelector<HTMLElement>(`.pdfViewer .page[data-page-number="${chapter.page}"]`);
				const rect = page?.getBoundingClientRect();
				if (!rect?.height) return [];
				const viewport = view?.viewport;
				const point = chapter.point;
				let inset = 0;
				if (point && viewport?.height && viewport.convertToViewportPoint) {
					const y = viewport.convertToViewportPoint(point.x ?? viewport.rawDims?.pageX ?? 0, point.y)[1];
					if (y != null && Number.isFinite(y)) inset = Math.max(0, Math.min(rect.height, y * rect.height / viewport.height));
				}
				return [{ offset: Math.max(0, rect.top - contentTop + inset), depth: chapter.depth, index }];
			}).sort((a, b) => a.offset - b.offset || a.index - b.index);
			this.segmentStops = pdfProgressStops(this.progressStops, normalizePdfProgressScope(this.owner.plugin.settings.pdfProgressScope));
		}
		const max = scroller.scrollHeight - scroller.clientHeight;
		const top = scroller.scrollTop;
		const chapter = pdfProgressPosition(top, max, this.progressStops);
		if (this.progressChapter !== chapter.index) {
			this.progressChapter = chapter.index;
			this.nav.setActive(chapter.index);
		}
		this.nav.setChapterProgress(chapter.fraction);
		this.fill.style.setProperty("--p", String(pdfProgressPosition(top, max, this.segmentStops).fraction));
	}

	private onPage(): void {
		this.queueProgress();
		this.redraw();
		this.rail.sync();
		window.clearTimeout(this.pageTimer);
		this.pageTimer = window.setTimeout(() => this.savePage(), 250);
	}

	private savePage(immediate = false): void {
		const page = this.viewer.page;
		const pages = this.viewer.pagesCount;
		if (!Number.isSafeInteger(page) || page < 1 || page > pages) return;
		if (!this.book || !this.validViewer || this.lastPage === page) return;
		if (!immediate && !this.host.getBoundingClientRect().width) return;
		this.lastPage = page;
		this.owner.plugin.savePosition(this.file.path, {
			anchor: pdfProgressAnchor(this.book.version, page), fraction: page / pages, updatedAt: Date.now(),
		}, immediate);
	}

	private queueSelection(): void {
		window.clearTimeout(this.selectionTimer);
		if (this.pointerBusy || !this.owner.enabled() || !this.book || !this.validViewer || hasCoreModal(this.host.ownerDocument)) return;
		this.selectionTimer = window.setTimeout(() => this.captureSelection(), Platform.isMobile ? 240 : 40);
	}

	/** PDF 文字层沿用同一个选区描边；只接管当前 PDF 页内的 Range。 */
	private paintSelectionOutline = (): void => {
		const doc = this.host.ownerDocument;
		let range: Range | null = null;
		try {
			const selection = doc.getSelection();
			if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
				range = selection.getRangeAt(0);
			}
		} catch {
			range = null;
		}
		const element = range?.startContainer.parentElement?.closest<HTMLElement>(PDF_PAGE);
		if (!range || !element || !this.scrollTarget.contains(element) || !element.contains(range.endContainer)) {
			clearSelectionOutline(doc, this.selectionOutlineOwner);
			return;
		}
		showSelectionOutline(doc, this.selectionOutlineOwner, range, this.chrome);
	};

	private captureSelection(): void {
		if (!this.book || this.toolbar.isCommentOpen || this.shotMode || !this.owner.enabled()) return;
		const doc = this.host.ownerDocument;
		const selection = doc.getSelection();
		const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
		const element = range?.startContainer.parentElement?.closest<HTMLElement>(PDF_PAGE);
		if (!element || !this.scrollTarget.contains(element) || !range || range.collapsed || !element.contains(range.endContainer)) {
			clearSelectionOutline(doc, this.selectionOutlineOwner);
			if (this.captured && !Platform.isMobile) this.toolbar.hide();
			return;
		}
		const text = normalizedText(selection!.toString());
		let position: string | null = null;
		try { position = this.child.getTextSelectionRangeStr?.(element) ?? null; } catch { /* 查看器暂未支持此选区 */ }
		if (!text) return;
		const matches = (value: string | null): boolean => !!value
			&& normalizedText(pdfTextRange(element, value)?.toString() ?? "") === text;
		if (!matches(position)) position = pdfSelectionPosition(element, range);
		if (!matches(position)) {
			this.captured = null;
			this.toolbar.hide();
			return;
		}
		const anchor = encodePdfAnchor({ version: this.book.version, page: pdfPageNumber(element), selection: position! });
		if (!parsePdfAnchor(anchor)) return;
		this.captured = { text, anchor };
		const rect = range.getBoundingClientRect();
		const host = this.chrome.getBoundingClientRect();
		const local = new DOMRect(rect.x - host.x, rect.y - host.y, rect.width, rect.height);
		this.toolbar.showFor({ doc, text }, local, this.bounds(), rect);
		if (this.migrateItem) this.migration.querySelector("button")?.removeAttribute("disabled");
	}

	/** 功能轨「框选截图」：开/关截图模式（再点一次、Esc、切页都会退出）。 */
	toggleShotMode(): void {
		if (this.shotMode) {
			this.exitShotMode();
			return;
		}
		if (!this.owner.enabled()) {
			new Notice("请先在设置里开启 PDF 阅读增强。");
			return;
		}
		if (!this.book || !this.validViewer) {
			new Notice("PDF 还没准备好，请稍后再试。");
			return;
		}
		this.shotMode = true;
		this.scrollTarget.addClass("unreader-pdf-shot-mode");
		this.shotBtn.addClass("is-active");
		this.rail.sync();
		this.toolbar.hide();
		this.popover.hide();
		this.host.ownerDocument.getSelection()?.removeAllRanges();
		clearSelectionOutline(this.host.ownerDocument, this.selectionOutlineOwner);
		new Notice("拖动框选要截取的区域；再点一次这枚按钮即可退出。", 3500);
	}

	private exitShotMode(): void {
		this.shotDrag?.box.remove();
		this.shotDrag = null;
		this.scrollTarget.removeClass("unreader-pdf-shot-mode");
		this.shotBtn.removeClass("is-active");
		this.shotMode = false;
		this.rail.sync();
	}

	/** 一次框选 = 一条截图标注。返回的 PNG 落在 `Shots/`，标注本身走同一条 edit 队列。 */
	private async captureShot(page: HTMLElement, pageNo: number, crop: DOMRect, pageRect: DOMRect): Promise<void> {
		const book = this.book;
		if (!book || !this.validViewer) return;
		const canvas = page.querySelector<HTMLCanvasElement>(".canvasWrapper canvas") ?? page.querySelector<HTMLCanvasElement>("canvas");
		const base = (canvas ?? page).getBoundingClientRect();
		if (base.width < 1 || base.height < 1 || !pageRect.width) {
			new Notice("页面还没渲染完，请稍后再截。");
			return;
		}
		const x = clamp01((crop.left - base.left) / base.width);
		const y = clamp01((crop.top - base.top) / base.height);
		const w = clamp(crop.width / base.width, 0.005, 1 - x);
		const h = clamp(crop.height / base.height, 0.005, 1 - y);
		const rect: PdfShotRect = { x, y, w, h };
		const bytes = await this.renderCropPng(pageNo, rect, base.width, canvas);
		if (!bytes) {
			new Notice("截图失败：这一页暂时渲染不出来。");
			return;
		}
		const id = Math.max(Date.now(), ...this.data.highlights.map(item => item.id + 1));
		let image: string;
		try {
			image = await saveShotPng(this.owner.plugin.app, book.id, id, pageNo, bytes);
		} catch (error) {
			report(error, "无法保存截图文件。");
			return;
		}
		// 位置以**写进锚点的值**为准（锚点存的是万分位整数）：绘制标记与文字选中
		// 用的是同一份数字，否则标记会与截图差一两个像素、也和旁车笔记对不上。
		const anchor = encodePdfShotAnchor({ version: book.version, page: pageNo, rect });
		if (!parsePdfShotAnchor(anchor)) {
			void deleteShot(this.owner.plugin.app, image);
			return;
		}
		try {
			await this.owner.edit(book, data => {
				data.highlights.push({ id, color: "yellow", anchor, text: `截图 · 第 ${pageNo} 页`, image });
			});
		} catch (error) {
			report(error);
			void deleteShot(this.owner.plugin.app, image);
			return;
		}
		this.exitShotMode();
		const item = this.data.highlights.find(candidate => candidate.id === id);
		const host = this.chrome.getBoundingClientRect();
		const local = new DOMRect(crop.left - host.x, crop.top - host.y, crop.width, crop.height);
		if (item) this.popover.showFor({ ...item, comment: item.comment ?? "" }, local, this.bounds());
		else new Notice("已保存截图标注。");
	}

	/** 按页重绘取图（不是截屏）：屏幕上的画布是**当前缩放**下的位图，页缩小看时
	 *  裁出来会糊；这里按「截图宽度 ≈ 屏上宽度的 2 倍」重新渲染，扫描件和公式才看得清。 */
	private async renderCropPng(pageNo: number, rect: PdfShotRect, cssWidth: number, domCanvas: HTMLCanvasElement | null): Promise<ArrayBuffer | null> {
		const pdf = this.viewer.pdfDocument as unknown as PdfPageSource | undefined;
		if (pdf?.getPage) {
			try {
				const page = await pdf.getPage(pageNo);
				const rotation = Number((this.viewer as unknown as { pagesRotation?: number }).pagesRotation ?? 0) || 0;
				const base = page.getViewport({ scale: 1, rotation });
				const targetWidth = clamp(Math.round(rect.w * cssWidth * 2), 480, 2400);
				const scale = clamp(base.width > 0 ? targetWidth / (base.width * rect.w) : 2, 0.4, 8);
				const viewport = page.getViewport({ scale, rotation });
				const width = Math.max(1, Math.round(viewport.width * rect.w));
				const height = Math.max(1, Math.round(viewport.height * rect.h));
				const canvas = createEl("canvas");
				canvas.width = width;
				canvas.height = height;
				const ctx = canvas.getContext("2d");
				if (!ctx) throw new Error("canvas 2d 不可用");
				// PDF 页面自身没有背景色，不铺白底会得到一张「透明 = 看着发黑」的图。
				ctx.fillStyle = "#ffffff";
				ctx.fillRect(0, 0, width, height);
				// `transform` 在视口坐标系里做平移 = 只画选框覆盖的那一块（pdf.js 支持的渲染参数）。
				await page.render({
					canvasContext: ctx,
					viewport,
					transform: [1, 0, 0, 1, -rect.x * viewport.width, -rect.y * viewport.height],
				}).promise;
				const blob = await canvasToBlob(canvas);
				if (blob) return blob.arrayBuffer();
			} catch (error) {
				console.warn("[UNreader PDF] 高清截图失败，退回当前画布", error);
			}
		}
		return cropRenderedCanvas(domCanvas, rect);
	}

	private readonly onShotPointerDown = (event: PointerEvent): void => {
		if (!this.shotMode || event.button > 0) return;
		const target = event.target as Node | null;
		const element = target?.instanceOf(Element) ? target : null;
		const page = element?.closest<HTMLElement>(PDF_PAGE) ?? null;
		if (!page || !this.scrollTarget.contains(page)) return;
		// 拦住页面自己的一切默认行为：文字选择、拖拽滚动。捕获阶段拦 + preventDefault，
		// 双保险 —— 某些 WebView 的选区是由 `mousedown` 默认行为发起的。
		event.preventDefault();
		event.stopPropagation();
		const origin = page.getBoundingClientRect();
		const startX = clamp(event.clientX - origin.left, 0, origin.width);
		const startY = clamp(event.clientY - origin.top, 0, origin.height);
		page.querySelectorAll<HTMLElement>(".unreader-pdf-shot-marquee").forEach(el => el.remove());
		const box = page.createDiv({ cls: "unreader-pdf-shot-marquee" });
		this.shotDrag = { page, pageNo: pdfPageNumber(page), startX, startY, box };
		this.paintMarquee(startX, startY, startX, startY);
	};

	private readonly onShotPointerMove = (event: PointerEvent): void => {
		const drag = this.shotDrag;
		if (!drag) return;
		event.preventDefault();
		event.stopPropagation();
		const origin = drag.page.getBoundingClientRect();
		this.paintMarquee(drag.startX, drag.startY,
			clamp(event.clientX - origin.left, 0, origin.width),
			clamp(event.clientY - origin.top, 0, origin.height));
	};

	private readonly onShotPointerUp = (event: PointerEvent): void => {
		const drag = this.shotDrag;
		if (!drag) return;
		event.preventDefault();
		event.stopPropagation();
		this.shotDrag = null;
		const crop = drag.box.getBoundingClientRect();
		const pageRect = drag.page.getBoundingClientRect();
		drag.box.remove();
		if (crop.width < 12 || crop.height < 12) {
			new Notice("框选区域太小，请拖出一块像样的范围。");
			return;
		}
		void this.captureShot(drag.page, drag.pageNo, crop, pageRect);
	};

	private paintMarquee(startX: number, startY: number, currentX: number, currentY: number): void {
		const box = this.shotDrag?.box;
		if (!box) return;
		box.style.left = `${Math.min(startX, currentX)}px`;
		box.style.top = `${Math.min(startY, currentY)}px`;
		box.style.width = `${Math.abs(currentX - startX)}px`;
		box.style.height = `${Math.abs(currentY - startY)}px`;
	}

	highlightCurrent(color: string): boolean {		this.captureSelection();
		if (!this.captured) return false;
		void this.saveSelection(color);
		this.toolbar.hide();
		return true;
	}

	private async saveSelection(color: string, comment?: string): Promise<void> {
		const selection = this.captured;
		if (!this.book || !selection || !this.validViewer) return;
		if (this.migrateItem) { new Notice("点击「迁移到所选文字」确认这条旧批注的新位置。"); return; }
		this.captured = null;
		this.host.ownerDocument.getSelection()?.removeAllRanges();
		try {
			await this.owner.edit(this.book, data => {
				const id = Math.max(Date.now(), ...data.highlights.map(h => h.id + 1));
				data.highlights.push({ id, color, anchor: selection.anchor, text: selection.text, comment });
			});
		} catch (error) { report(error); }
	}

	private onClick(event: MouseEvent): void {
		if (!this.owner.enabled() || !this.validViewer || this.shotMode) return;
		const target = event.target as Element | null;
		const layer = target?.closest(PDF_PAGE);
		if (!layer) return;
		if (target?.closest("a, button, input, textarea, select, [role='button'], [contenteditable='true']")) return;
		if (this.host.ownerDocument.getSelection()?.toString().trim()) return;
		// 截图标记与文字高亮共用一次命中测试：两者都靠覆盖层的 rect 判断，标记层本身
		// `pointer-events:none`，不会抢走正文的点击。
		const boxes = [...layer.querySelectorAll<HTMLElement>(".unreader-pdf-highlight, .unreader-pdf-shot")].reverse();
		const hit = boxes.find(box => {
			const rect = box.getBoundingClientRect();
			return event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
		});
		const item = this.data.highlights.find(h => h.id === Number(hit?.dataset.highlight));
		if (hit && item) {
			this.showItem(item, hit.getBoundingClientRect());
			return;
		}
		this.handleContentTap();
	}

	private hasFloatingPanelOpen(): boolean {
		return this.display.isOpen()
			|| this.search.isOpen()
			|| this.nav.isPanelOpen()
			|| !this.migration.hidden;
	}

	private closeFloatingPanels(): void {
		this.nav.closePanel();
		this.display.close();
		this.search.close();
	}

	private applyChromeState(action: ReturnType<typeof nextNormalChromeTapAction>): void {
		if (action === "show") {
			this.chrome.removeClass("chrome-hidden");
			this.chrome.addClass("chrome-revealed");
			this.chromeHidden = false;
			this.chromeRevealed = true;
		} else if (action === "expand") {
			this.chrome.addClass("chrome-revealed");
			this.chromeRevealed = true;
		} else {
			this.chrome.addClass("chrome-hidden");
			this.chrome.removeClass("chrome-revealed");
			this.chromeHidden = true;
			this.chromeRevealed = false;
		}
		this.rail.sync();
	}

	private setImmersionRevealed(revealed: boolean): void {
		if (!this.activeImmersion || this.immersionRevealed === revealed) return;
		this.immersionRevealed = revealed;
		this.chrome.toggleClass("full-immersion-revealed", revealed);
		if (revealed) {
			this.chrome.removeClass("chrome-hidden");
			this.chrome.addClass("chrome-revealed");
		} else {
			this.chrome.addClass("chrome-hidden");
			this.chrome.removeClass("chrome-revealed");
		}
		this.rail.sync();
	}

	/** 与书页 / Markdown 共用同一个三态判据；PDF 只负责把结果落到自己的宿主类。 */
	private handleContentTap(): void {
		if (hasCoreModal(this.host.ownerDocument)) return;
		if (this.hasFloatingPanelOpen()) {
			this.closeFloatingPanels();
			return;
		}
		if (this.activeImmersion) {
			if (this.owner.plugin.settings.appearance.fullImmersionTapReveal === true) {
				this.setImmersionRevealed(!this.immersionRevealed);
			}
			return;
		}
		this.applyChromeState(nextNormalChromeTapAction(
			this.chromeHidden,
			this.chromeRevealed,
			this.nav.isActionsFullyShown(),
		));
	}

	private showItem(item: StoredHighlight, rect: DOMRect): void {
		if (this.isStale(item.anchor)) {
			// 截图没有可重新划选的「原文」，迁移流程对它无解：直接照常打开编辑浮层（图还在，
			// 只是页面上的位置可能不再精确），并明确告诉用户。
			if (parsePdfShotAnchor(item.anchor)) new Notice("PDF 内容已变化：截图仍保留，位置可能不再精确。");
			else {
				this.beginMigration(item);
				return;
			}
		}
		const host = this.chrome.getBoundingClientRect();
		const local = new DOMRect(rect.x - host.x, rect.y - host.y, rect.width, rect.height);
		this.popover.showFor({ ...item, comment: item.comment ?? "" }, local, this.bounds());
	}

	private async updateItem(id: number, fields: Pick<Partial<StoredHighlight>, "color" | "comment">): Promise<boolean> {
		const expected = this.data.highlights.find(h => h.id === id);
		if (!this.book || !expected) return false;
		return this.owner.edit(this.book, data => {
			const item = data.highlights.find(h => h.id === id);
			if (!item || item.anchor !== expected.anchor || item.color !== expected.color || item.comment !== expected.comment) {
				throw new Error("标注已在其他位置更新，请刷新后再试。");
			}
			Object.assign(item, fields);
		}).then(() => true).catch(error => { report(error); return false; });
	}

	private deleteItem(id: number): void {
		const expected = this.data.highlights.find(h => h.id === id);
		if (!this.book || !expected) return;
		this.popover.hide();
		void this.owner.edit(this.book, data => {
			const current = data.highlights.find(h => h.id === id);
			if (!current || current.anchor !== expected.anchor || current.color !== expected.color || current.comment !== expected.comment) {
				throw new Error("标注已在其他位置更新，请刷新后再试。");
			}
			data.highlights = data.highlights.filter(h => h.id !== id);
		}).then(() => {
			// 标注没了，它的截图也没有意义：一并回收，别在库里留一堆孤儿 PNG。
			if (expected.image) void deleteShot(this.owner.plugin.app, expected.image);
		}).catch(error => report(error));
	}

	beginMigration(item: StoredHighlight): void {
		this.migrateItem = item;
		this.captured = null;
		this.host.ownerDocument.getSelection()?.removeAllRanges();
		this.migration.hidden = false;
		this.migration.empty();
		this.migration.createDiv({ text: "批注来自旧版 PDF。在新版里重新划选原文后确认。" });
		this.migration.createDiv({ cls: "unreader-pdf-migration-quote", text: item.text });
		if (item.comment) this.migration.createDiv({ cls: "unreader-pdf-migration-quote", text: item.comment });
		const confirm = this.migration.createEl("button", { text: "迁移到所选文字", attr: { disabled: "" } });
		confirm.addEventListener("click", () => {
			const capture = this.captured;
			const book = this.book;
			if (!capture || !book || !this.validViewer) return;
			confirm.disabled = true;
			void this.owner.edit(book, data => {
				const current = data.highlights.find(h => h.id === item.id);
				if (!current || current.anchor !== item.anchor) throw new Error("标注已在其他位置更新");
				current.anchor = capture.anchor;
				current.text = capture.text;
			}).then(() => this.endMigration()).catch(error => {
				confirm.disabled = false;
				report(error);
			});
		});
		const cancel = this.migration.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => this.endMigration());
	}

	private endMigration(): void {
		this.migrateItem = null;
		this.captured = null;
		this.migration.hidden = true;
		this.toolbar.hide();
	}

	private syncChromeTop(): void {
		const root = this.chrome.getBoundingClientRect();
		const doc = this.host.ownerDocument;
		let edge = root.top;
		// 只认「占据阅读区上半区」的条：它们才是真正压住正文顶部的 chrome。
		// 移动端底栏与桌面状态栏都在下半区，一并计入会把灯绳与进度条推到屏幕中间。
		const consider = (el: Element | null | undefined): void => {
			if (!el) return;
			const rect = el.getBoundingClientRect();
			if (rect.height < 2 || rect.width < 2) return;
			// 完全在阅读区之上的条（header 在流内、chrome 从它下方开始）不需要让位。
			if (rect.bottom <= root.top + 1) return;
			if (rect.top > root.top + root.height * 0.5) return;
			edge = Math.max(edge, Math.min(rect.bottom, root.top + root.height));
		};
		consider(this.host.querySelector(":scope > .view-header"));
		// `.pdf-toolbar` 是 `.view-content` 的子元素，**不在** `scrollTarget`（= .pdf-container）
		// 里 —— 从 scrollTarget 查永远拿到 null，落点于是退回「页首下沿」：灯绳压在工具栏
		// 最左的「切换侧栏」按钮上点不动，进度条那条 3px 轨道看起来就像工具栏底下没擦干净
		// 的一层板（用户 2026-12-02 报「PDF 沉浸模式顶部工具栏移除不干净」）。
		consider(this.host.querySelector(".pdf-toolbar"));
		// 查找栏与 PDF 工具栏同级，展开时同样压住正文顶部。
		consider(this.host.querySelector(".pdf-findbar"));
		// 官方移动端的悬浮导航条挂在 body 顶层：它压住阅读区时，灯绳必须让到它下沿，
		// 否则就是用户看到的「沉浸控件和页首浮动按钮叠在一起」。
		consider(doc.querySelector(".mobile-navbar"));
		consider(doc.querySelector(".status-bar"));
		const stage = this.getProgressScroller()?.getBoundingClientRect();
		const sidebar = this.scrollTarget.querySelector(".sidebarOpen .pdf-sidebar-container")?.getBoundingClientRect();
		let left = Math.max(0, (stage?.width ? stage.left : root.left) - root.left);
		let right = Math.max(0, root.right - (stage?.width ? stage.right : root.right));
		if (sidebar && sidebar.width > 0 && sidebar.height > 0) {
			if (sidebar.left + sidebar.width / 2 <= root.left + root.width / 2) left = Math.max(left, sidebar.right - root.left);
			else right = Math.max(right, root.right - sidebar.left);
		}
		this.chrome.style.setProperty("--ur-progress-left", `${left}px`);
		this.chrome.style.setProperty("--ur-progress-right", `${right}px`);
		const top = edge - root.top;
		this.chrome.style.setProperty("--ur-pdf-progress-top", `${top}px`);
		this.chrome.style.setProperty("--ur-top-inset", `${Math.max(0, top)}px`);
		// 进度条贴住工具栏底边，灯绳仍给上方控件留 2px。
		this.chrome.style.setProperty("--ur-immersion-switch-top", `${top > 0 ? top + 2 : 0}px`);
	}

	/** 页首/工具栏是异步挂载的（移动端尤其明显）：首帧量不到就多补几拍，
	 *  否则灯绳永远停在 top:0 压在页首上。 */
	private scheduleChromeSync(): void {
		this.syncChromeTop();
		for (const delay of [60, 240, 600]) {
			window.setTimeout(() => { if (!this.disposed) this.syncChromeTop(); }, delay);
		}
	}

	private setBackHandler(): void {
		if (!Platform.isMobile) return;
		const history = (this.leaf as unknown as { history?: {
			back: () => unknown
			backHistory?: unknown[]
			pushState?: (state: unknown) => void
		} }).history;
		if (!history?.back || !history.pushState || !Array.isArray(history.backHistory)) return;
		const original = history.back.bind(history);
		const previous = history.back;
		const entry = { state: this.leaf.getViewState(), title: this.file.basename, icon: "lucide-file-text" };
		const exit = () => {
			if (!this.activeImmersion) return original();
			this.leaveImmersion();
			return true;
		};
		history.pushState(entry);
		history.back = exit;
		this.releaseHistory = () => {
			if (history.back === exit) history.back = previous;
			const stack = history.backHistory;
			if (stack?.at(-1) === entry) stack.pop();
		};
	}

	/** 打开显示面板前先把查看器的**真实**缩放读回来：
	 *  用户完全可能刚用过 Obsidian 自己的缩放菜单，此时面板里的预设高亮是旧的。 */
	private toggleDisplay(): void {
		if (!this.display.isOpen()) this.syncDisplayFromViewer();
		this.display.toggle();
	}

	/** 写回阅读外观（与书页 / 笔记共用 `settings.appearance`）。
	 *  这几项 PDF chrome 早就消费了（见 `applySettings`），此前只是**没有入口** ——
	 *  用户能在书里调浮动目录条与进度条，在 PDF 里一条都改不了。 */
	private writeRail(patch: Partial<PdfRailState>): void {
		const settings = this.owner.plugin.settings;
		const a = settings.appearance;
		if (patch.railScale !== undefined) a.railScale = Math.max(0.8, Math.min(1.6, Number(patch.railScale) || 1));
		if (patch.showTocRail !== undefined) a.showTocRail = patch.showTocRail;
		if (patch.chapterProgress !== undefined) a.chapterProgress = patch.chapterProgress;
		if (patch.progressScope !== undefined) settings.pdfProgressScope = normalizePdfProgressScope(patch.progressScope);
		if (patch.immersionKeepToc !== undefined) a.fullImmersionShowTocRail = patch.immersionKeepToc;
		if (patch.immersionKeepProgress !== undefined) a.fullImmersionShowChapterProgress = patch.immersionKeepProgress;
		this.owner.plugin.scheduleSave();
		if (Object.keys(patch).some(key => key !== "progressScope")) this.owner.plugin.refreshAppearanceEverywhere();
		else this.owner.settingsChanged();
	}

	private syncDisplayFromViewer(): void {
		const inner = pdfJsViewer(this.child);
		if (!inner) return;
		const value = inner.currentScaleValue;
		let fit: PdfDisplayState["fit"] = "custom";
		if (value === "page-width") fit = "width";
		else if (value === "page-fit" || value === "auto") fit = "page";
		else if (value === "page-actual") fit = "actual";
		this.displayState = {
			...this.displayState,
			fit,
			scale: fit === "custom" ? inner.currentScale : this.displayState.scale,
		};
	}

	/** 写偏好 + 立即应用。状态只落本机（缩放属于设备偏好），见 pdfDisplayPanel 头注。 */
	private applyDisplay(next: PdfDisplayState): void {
		this.displayState = next;
		writePdfDisplay(next);
		this.applyDisplayNow();
	}

	private applyDisplayNow(): void {
		const inner = pdfJsViewer(this.child);
		const viewerEl = pdfViewerEl(this.child);
		const edge = this.displayState.edge;
		this.scrollTarget.classList.add("unreader-pdf-display");
		this.scrollTarget.style.setProperty("--ur-pdf-page-gap", `${this.displayState.gap}px`);
		// 贴边是**两件事**：属性决定 fit-width 不再预留 40px 横向内边距
		// （pdf.js `#setScale` 里 `removePageBorders ? 0 : 40`），类决定页边框真的消失。
		viewerEl?.classList.toggle("removePageBorders", edge);
		if (!inner) return;
		try { inner.removePageBorders = edge; } catch { /* 旧查看器只读：退回官方留白 */ }
		const fit = this.displayState.fit;
		const value = fit === "custom" ? clampPdfZoom(this.displayState.scale)
			: fit === "page" ? "page-fit" : fit === "width" ? "page-width" : "page-actual";
		try {
			if (fit === "custom") inner.currentScale = value as number;
			else inner.currentScaleValue = value as string;
			inner.update?.();
			this.queueProgress(true);
		} catch (error) { console.warn("[UNreader PDF] 无法应用显示设置", error); }
	}

	toggleToc(): void {
		this.nav.togglePanel("actions");
	}

	toggleImmersion(): void {
		if (this.activeImmersion) { this.leaveImmersion(); return; }
		this.activeImmersion = true;
		this.immersionRevealed = false;
		this.chromeHidden = true;
		this.chromeRevealed = false;
		this.display.close();
		this.search.close();
		this.nav.closePanel();
		this.host.classList.add("unreader-pdf-immersed");
		this.chrome.classList.add("is-full-immersion");
		this.chrome.classList.add("chrome-hidden");
		this.chrome.classList.remove("chrome-revealed", "full-immersion-revealed");
		NativeChromeGate.sync(this, this.owner.plugin.app, () => this.activeImmersion && this.owner.plugin.app.workspace.activeLeaf === this.leaf,
			{ navbar: true, toolbar: false }, this.host.ownerDocument);
		try { this.setBackHandler(); } catch (error) { console.warn("[UNreader PDF] 无法接入系统返回", error); }
		this.scheduleChromeSync();
		this.switchEl.classList.add("is-on");
		this.switchEl.setAttribute("aria-pressed", "true");
		this.switchEl.setAttribute("aria-label", "退出全沉浸");
		this.playSwitch();
		this.rail.sync();
	}

	private playSwitch(): void {
		this.switchEl.classList.remove("is-pulling");
		void this.switchEl.offsetWidth;
		this.switchEl.classList.add("is-pulling");
	}

	leaveImmersion(): void {
		// 宿主类与官方闸门**无条件**还原。原来的 `if (!activeImmersion) return` 早退在
		// 状态不同步时（进入半途被打断、宿主元素被复用、同一 leaf 换文件）会让类永远
		// 留在宿主上，`.pdf-toolbar` / `.view-header` 就一直停在 `display:none` ——
		// 用户看到的「退出沉浸后顶部工具栏再也不出来」。
		const wasActive = this.activeImmersion;
		this.activeImmersion = false;
		this.immersionRevealed = false;
		this.host.classList.remove("unreader-pdf-immersed");
		this.chrome.classList.remove("is-full-immersion", "full-immersion-revealed");
		NativeChromeGate.release(this);
		this.releaseHistory?.();
		this.releaseHistory = null;
		if (!wasActive) return;
		if (this.owner.plugin.settings.appearance.normalModeShowToolbar === false) {
			this.chrome.addClass("chrome-hidden");
			this.chrome.removeClass("chrome-revealed");
			this.chromeHidden = true;
			this.chromeRevealed = false;
		} else {
			this.chrome.removeClass("chrome-hidden");
			this.chrome.addClass("chrome-revealed");
			this.chromeHidden = false;
			this.chromeRevealed = true;
		}
		this.scheduleChromeSync();
		this.switchEl.classList.remove("is-on");
		this.switchEl.setAttribute("aria-pressed", "false");
		this.switchEl.setAttribute("aria-label", "进入全沉浸");
		this.playSwitch();
		this.rail.sync();
	}

	dispose(): void {
		if (this.child.pdfViewer === this.viewer && this.child.file === this.file) this.savePage(true);
		this.disposed = true;
		this.abort.abort();
		this.size.disconnect();
		this.bodyObserver.disconnect();
		for (const [name, fn] of this.events) this.viewer.eventBus.off(name, fn);
		window.cancelAnimationFrame(this.frame);
		window.cancelAnimationFrame(this.progressFrame);
		window.clearTimeout(this.selectionTimer);
		window.clearTimeout(this.pageTimer);
		this.leaveImmersion();
		this.exitShotMode();
		this.toolbar.hide();
		this.popover.hide();
		clearSelectionOutline(this.host.ownerDocument, this.selectionOutlineOwner);
		this.search.dispose();
		this.display.dispose();
		this.nav.destroy();
		this.owner.plugin.forgetNativeSidebarContext(this.leaf);
		clearPaint(this.scrollTarget);
		this.scrollTarget.classList.remove("unreader-pdf-display");
		this.host.removeClass("unreader-pdf-enhanced");
		this.chrome.remove();
	}
}

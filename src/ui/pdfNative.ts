import { TFile, type WorkspaceLeaf } from "obsidian";

interface OutlineEntry {
	title: string
	dest: string | unknown[] | null
	items: OutlineEntry[]
}

interface PdfDocument {
	numPages?: number
	getOutline(): Promise<OutlineEntry[] | null>
	getDestination(name: string): Promise<unknown[] | null>
	getPageIndex(ref: unknown): Promise<number>
	getPage(page: number): Promise<{
		getTextContent(): Promise<{ items: Array<{ str?: string }> }>
	}>
}

export interface PdfChild {
	containerEl: HTMLElement
	file: TFile
	getTextSelectionRangeStr(page: HTMLElement): string | null
	pdfViewer: {
		page: number
		pagesCount: number
		currentPageNumber?: number
		pdfDocument?: PdfDocument
		eventBus: { on: (name: string, callback: () => void) => void; off: (name: string, callback: () => void) => void }
		pdfLinkService: { goToDestination(destination: string | unknown[]): Promise<void> }
		/** 内层 pdf.js `PDFViewer`（`child.pdfViewer.pdfViewer`）：缩放与页面边距的唯一入口。
		 *  官方只在**构造时**用它做 fit-width 的 40px 内边距预留，之后没有任何 UI 改它，
		 *  所以我们的「左右贴边」需要同时写属性与 `.removePageBorders` 类。 */
		pdfViewer?: PdfJsViewer
	}
}

export interface PdfJsViewer {
	container?: HTMLElement
	getPageView?: (index: number) => {
		div: HTMLElement
		viewport?: {
			width: number
			height: number
			rawDims?: { pageX: number; pageY: number; pageHeight: number }
			convertToViewportPoint?: (x: number, y: number) => number[]
		}
	} | undefined
	currentScale: number
	currentScaleValue: string
	currentPageNumber?: number
	removePageBorders: boolean
	update?: () => void
}

export const PDF_PAGE = ".pdfViewer .page[data-page-number]";

export function pdfChild(leaf: WorkspaceLeaf): PdfChild | null {
	if (leaf.view.getViewType() !== "pdf") return null;
	const child = (leaf.view as unknown as { viewer?: { child?: PdfChild } }).viewer?.child;
	const bus = child?.pdfViewer?.eventBus;
	if (!(child?.file instanceof TFile) || !child.containerEl?.isConnected || !bus?.on || !bus.off) return null;
	return child;
}

export function pdfPageNumber(page: HTMLElement): number {
	return Number(page.dataset.pageNumber);
}

/** 内层 pdf.js 查看器；拿不到（旧版 Obsidian / 尚未 pagesinit）时返回 null。 */
export function pdfJsViewer(child: PdfChild): PdfJsViewer | null {
	// 原生页关闭后到下一帧清理前，外层查看器也可能已经释放。
	const inner = child.pdfViewer?.pdfViewer;
	if (!inner || typeof inner.currentScale !== "number" || !("currentScaleValue" in inner)) return null;
	return inner;
}

/** `.pdfViewer` 元素本身：`removePageBorders` 这个类要靠它来生效（CSS 才认）。 */
export function pdfViewerEl(child: PdfChild): HTMLElement | null {
	return child.containerEl.querySelector<HTMLElement>(".pdfViewer");
}

function textPoint(span: HTMLElement, offset: number): [Text, number] | null {
	const walker = span.ownerDocument.createTreeWalker(span, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
		if (offset <= node.length) return [node, offset];
		offset -= node.length;
	}
	return null;
}

export function pdfTextRange(page: HTMLElement, selection: string): Range | null {
	const [start, offset, end, endOffset] = selection.split(",").map(Number);
	const a = page.querySelector<HTMLElement>(`.textLayer [data-idx="${start}"]`);
	const b = page.querySelector<HTMLElement>(`.textLayer [data-idx="${end}"]`);
	const from = a && textPoint(a, offset!);
	const to = b && textPoint(b, endOffset!);
	if (!from || !to) return null;
	const range = page.ownerDocument.createRange();
	range.setStart(...from);
	range.setEnd(...to);
	return range.collapsed ? null : range;
}

export interface PdfChapter {
	page: number
	title: string
	depth: number
	point: { x?: number; y: number } | null
	destination: string | unknown[]
}

function outlinePoint(destination: unknown[]): PdfChapter["point"] {
	const kind = (destination[1] as { name?: string } | undefined)?.name;
	const top = kind === "XYZ" ? destination[3]
		: kind === "FitH" || kind === "FitBH" ? destination[2]
		: kind === "FitR" ? destination[5] : undefined;
	if (typeof top !== "number" || !Number.isFinite(top)) return null;
	const left = kind === "XYZ" || kind === "FitR" ? destination[2] : undefined;
	return { y: top, x: typeof left === "number" && Number.isFinite(left) ? left : undefined };
}

export async function getPdfChapters(child: PdfChild): Promise<PdfChapter[]> {
	const pdf = child.pdfViewer.pdfDocument;
	if (!pdf?.getOutline) return [];
	const chapters: PdfChapter[] = [];
	async function visit(items: OutlineEntry[], depth: number): Promise<void> {
		for (const item of items) {
			const destination = item.dest;
			if (destination != null && pdf) {
				try {
					const array = typeof destination === "string" ? await pdf.getDestination(destination) : destination;
					const ref = array?.[0];
					const page = typeof ref === "number" ? ref + 1 : ref ? (await pdf.getPageIndex(ref)) + 1 : 0;
					if (page > 0 && array) chapters.push({ page, title: item.title, depth, destination, point: outlinePoint(array) });
				} catch { /* 个别目录目标无效，保留其余章节。 */ }
			}
			await visit(item.items ?? [], depth + 1);
		}
	}
	await visit(await pdf.getOutline() ?? [], 0);
	return chapters;
}

/** DOM Range 有时以文字元素为边界，例如选择完整 span 或系统调整选区后。 */
export function pdfSelectionPosition(page: HTMLElement, range: Range): string | null {
	const segment = (node: Node, offset: number, start: boolean): [string, number] | null => {
		const el = node.instanceOf(HTMLElement) ? node : node.parentElement;
		let span = el?.closest<HTMLElement>(".textLayer [data-idx]");
		if (span && page.contains(span)) {
			const prefix = page.ownerDocument.createRange();
			prefix.setStart(span, 0);
			prefix.setEnd(node, offset);
			return [span.dataset.idx!, prefix.toString().length];
		}
		const parts = [...page.querySelectorAll<HTMLElement>(".textLayer [data-idx]")]
			.filter(part => range.intersectsNode(part));
		span = start ? parts.at(0) : parts.at(-1);
		return span ? [span.dataset.idx!, start ? 0 : (span.textContent?.length ?? 0)] : null;
	};
	const from = segment(range.startContainer, range.startOffset, true);
	const to = segment(range.endContainer, range.endOffset, false);
	return from && to ? [...from, ...to].join(",") : null;
}

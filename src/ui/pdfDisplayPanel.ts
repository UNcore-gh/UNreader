import { t, type StrKey } from "../core/i18n";
import { openFloatingPanel, closeFloatingPanel } from "./floatingPanel";

/** PDF 显示面板（预设 / 缩放 / 贴边 / 页间距）。
 *
 *  PDF 走的是 Obsidian 原生 pdf.js 查看器，排版与主题都不归插件管，所以这里**不复制**
 *  外观面板的字体/字号/主题那套，只放真正由我们写进查看器的那四项：
 *    ① 预设（整页 / 适合宽度 / 实际大小）—— 直接写 `pdfViewer.currentScaleValue`；
 *    ② 自定义缩放（±）—— 写数值 `currentScale`；
 *    ③ 左右贴边 —— `removePageBorders`：pdf.js 的 fit-width 会因此**不再预留 40px
 *       横向内边距**，页宽正好等于阅读区宽度，也就是「图片左右贴边」；
 *    ④ 页间距 —— 页与页之间的垂直空隙（扫描件/图片 PDF 常要压到 0）。
 *
 *  状态**只在本机**（localStorage）：缩放属于设备偏好，跨端同步过去只会互相打架 ——
 *  手机「适合宽度」的那套数值搬到平板就是错的。所以不进 data.json。
 *
 *  与外观面板同一套视觉语言（`.unreader-appearance-*`），差别只有壳上的
 *  `.unreader-pdf-display-panel`（PDF 浮层整层 `pointer-events:none`，面板要自己接）。 */

export type PdfFitMode = "page" | "width" | "actual" | "custom";

export interface PdfDisplayState {
	/** 预设；`custom` 表示用户用 ± 调过缩放 */
	fit: PdfFitMode
	/** `fit === "custom"` 时生效的 pdf.js 缩放倍数（1 = 实际大小） */
	scale: number
	/** 左右贴边（去掉横向 40px 内边距与页边框） */
	edge: boolean
	/** 页与页之间的垂直间距（px） */
	gap: number
}

const STORAGE_KEY = "unreader-pdf-display";
export const PDF_ZOOM_MIN = 0.2;
export const PDF_ZOOM_MAX = 8;

const DEFAULT_DISPLAY: PdfDisplayState = { fit: "width", scale: 1, edge: true, gap: 10 };

export function clampPdfZoom(value: number): number {
	if (!Number.isFinite(value)) return 1;
	return Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, value));
}

/** 读本机的显示偏好；坏数据一律回默认，绝不因为一条脏 JSON 让 PDF 打不开。 */
export function readPdfDisplay(): PdfDisplayState {
	try {
		const raw = window.localStorage.getItem(STORAGE_KEY);
		if (!raw) return { ...DEFAULT_DISPLAY };
		const parsed = JSON.parse(raw) as Partial<PdfDisplayState> | null;
		const fit = parsed?.fit;
		return {
			fit: fit === "page" || fit === "width" || fit === "actual" || fit === "custom" ? fit : DEFAULT_DISPLAY.fit,
			scale: clampPdfZoom(Number(parsed?.scale)),
			edge: parsed?.edge !== false,
			gap: Number.isFinite(parsed?.gap) ? Math.min(48, Math.max(0, Number(parsed?.gap))) : DEFAULT_DISPLAY.gap,
		};
	} catch {
		return { ...DEFAULT_DISPLAY };
	}
}

export function writePdfDisplay(state: PdfDisplayState): void {
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
	} catch { /* 隐私模式/配额满：只丢本机偏好，不影响阅读 */ }
}

/** PDF 视图已经消费、但**没有任何入口**能改的那几项外观（见 PdfTab.applySettings）：
 *  功能轨尺寸、浮动目录条、章节进度条、沉浸态是否保留这两条。 */
export interface PdfRailState {
	railScale: number
	showTocRail: boolean
	chapterProgress: boolean
	progressScope: number
	immersionKeepToc: boolean
	immersionKeepProgress: boolean
}

interface PdfDisplayPanelOptions {
	/** 现读状态（每次打开面板都现取，避免显示旧值） */
	initial: () => PdfDisplayState
	/** 查看器此刻的真实缩放；拿不到返回 null（还没 pagesinit） */
	currentScale: () => number | null
	/** 写回并立即应用到查看器 */
	change: (next: PdfDisplayState) => void
	/** 阅读外观那半截（共用 settings.appearance，与书页/笔记同源） */
	rail?: {
		read: () => PdfRailState
		write: (patch: Partial<PdfRailState>) => void
	}
	onOpenChange?: (open: boolean) => void
}

const PROGRESS_SCOPE_LABELS: StrKey[] = [
	"mdApWhole", "mdApHeading1", "mdApHeading2", "mdApHeading3",
	"mdApHeading4", "mdApHeading5", "mdApHeading6",
];

const PRESETS: Array<{ value: PdfFitMode; label: string }> = [
	{ value: "page", label: "整页" },
	{ value: "width", label: "适合宽度" },
	{ value: "actual", label: "实际大小" },
];

export class PdfDisplayPanel {
	readonly containerEl: HTMLElement;
	private readonly options: PdfDisplayPanelOptions;
	private state: PdfDisplayState;

	constructor(options: PdfDisplayPanelOptions) {
		this.options = options;
		this.state = options.initial();
		this.containerEl = createDiv();
		this.containerEl.className = "unreader-appearance-panel unreader-pdf-display-panel";
	}

	open(): void {
		this.state = this.options.initial();
		this.render();
		this.containerEl.addClass("is-open");
		openFloatingPanel(this.containerEl, () => this.close());
		this.options.onOpenChange?.(true);
	}

	close(): void {
		if (!this.containerEl.hasClass("is-open")) {
			closeFloatingPanel(this.containerEl);
			return;
		}
		closeFloatingPanel(this.containerEl);
		this.containerEl.removeClass("is-open");
		this.options.onOpenChange?.(false);
	}

	toggle(): void {
		if (this.isOpen()) this.close();
		else this.open();
	}

	isOpen(): boolean {
		return this.containerEl.hasClass("is-open");
	}

	/** 外部（新文档挂载 / 用户用官方缩放菜单改过）改了缩放：面板开着就跟随刷新。 */
	refresh(): void {
		if (!this.isOpen()) return;
		this.state = this.options.initial();
		this.render();
	}

	dispose(): void {
		this.close();
		this.containerEl.remove();
	}

	private commit(patch: Partial<PdfDisplayState>): void {
		this.state = { ...this.state, ...patch };
		this.options.change(this.state);
		this.render();
	}

	private zoomBy(direction: 1 | -1): void {
		const base = this.options.currentScale()
			?? (this.state.fit === "custom" ? this.state.scale : 1);
		const next = clampPdfZoom(base * (direction > 0 ? 1.2 : 1 / 1.2));
		this.commit({ fit: "custom", scale: next });
	}

	private render(): void {
		const scroll = this.containerEl.querySelector<HTMLElement>(".unreader-appearance-scroll")?.scrollTop ?? 0;
		this.containerEl.empty();
		const body = this.containerEl.createDiv({ cls: "unreader-appearance-scroll" });
		body.createDiv({ cls: "unreader-appearance-header" }).createSpan({ text: "PDF 阅读设置" });
		body.createDiv({
			cls: "unreader-appearance-hint",
			text: "扫描版 / 图片 PDF：选「适合宽度」并打开「左右贴边」，页面会填满阅读区两沿。缩放只记在这台设备上。",
		});

		const presetRow = body.createDiv({ cls: "unreader-appearance-row" });
		presetRow.createSpan({ cls: "unreader-appearance-label", text: "预设" });
		const seg = presetRow.createDiv({ cls: "unreader-pdf-seg" });
		for (const preset of PRESETS) {
			const button = seg.createEl("button", { text: preset.label, attr: { type: "button" } });
			button.toggleClass("is-active", this.state.fit === preset.value);
			button.addEventListener("click", () => this.commit({ fit: preset.value }));
		}

		const zoomRow = body.createDiv({ cls: "unreader-appearance-row" });
		zoomRow.createSpan({ cls: "unreader-appearance-label", text: "缩放" });
		const zoom = zoomRow.createDiv({ cls: "unreader-pdf-zoom" });
		const out = zoom.createEl("button", { text: "−", attr: { type: "button", "aria-label": "缩小" } });
		const scale = this.options.currentScale();
		zoom.createSpan({
			cls: "unreader-pdf-zoom-value",
			text: scale ? `${Math.round(scale * 100)}%` : "—",
		});
		const into = zoom.createEl("button", { text: "+", attr: { type: "button", "aria-label": "放大" } });
		out.addEventListener("click", () => this.zoomBy(-1));
		into.addEventListener("click", () => this.zoomBy(1));

		const edgeRow = body.createEl("label", { cls: "unreader-appearance-row" });
		edgeRow.createSpan({ cls: "unreader-appearance-label is-label-wide", text: "左右贴边" });
		const edge = edgeRow.createEl("input", { type: "checkbox", cls: "unreader-appearance-toggle" });
		edge.checked = this.state.edge;
		edge.addEventListener("change", () => this.commit({ edge: edge.checked }));

		const gapRow = body.createEl("label", { cls: "unreader-appearance-row" });
		gapRow.createSpan({ cls: "unreader-appearance-label", text: "页间距" });
		const gapControl = gapRow.createDiv({ cls: "unreader-appearance-control" });
		const gapValue = gapControl.createSpan({ cls: "unreader-appearance-value", text: `${this.state.gap}` });
		const gap = gapControl.createEl("input", {
			type: "range",
			attr: { min: "0", max: "48", step: "2" },
		});
		gap.value = String(this.state.gap);
		// 拖动中途**不重绘**：重建节点会把正在拖的 range 换掉，手感变成"拖一下就断"。
		gap.addEventListener("input", () => {
			const value = Number(gap.value);
			this.state = { ...this.state, gap: value };
			gapValue.setText(String(value));
			this.options.change(this.state);
		});

		const rail = this.options.rail;
		if (rail) {
			const state = rail.read();
			body.createDiv({ cls: "unreader-appearance-header" }).createSpan({ text: "阅读外观" });
			body.appendChild(this.sliderRow("按钮大小", state.railScale, v => rail.write({ railScale: v })));
			body.appendChild(this.toggleRow("浮动目录条", state.showTocRail, v => rail.write({ showTocRail: v })));
			body.appendChild(this.toggleRow("章节进度条", state.chapterProgress, v => rail.write({ chapterProgress: v })));
			const scope = body.createEl("label", { cls: "unreader-appearance-row" });
			scope.createSpan({ cls: "unreader-appearance-label is-label-wide", text: t("mdApProgressScope") });
			const scopeControl = scope.createDiv({ cls: "unreader-appearance-control" });
			const select = scopeControl.createEl("select", { cls: "dropdown" });
			for (const [value, key] of PROGRESS_SCOPE_LABELS.entries()) {
				select.createEl("option", { value: String(value), text: t(key) });
			}
			select.value = String(state.progressScope);
			select.addEventListener("change", () => rail.write({ progressScope: Number(select.value) }));
			body.appendChild(this.toggleRow("沉浸保留目录", state.immersionKeepToc, v => rail.write({ immersionKeepToc: v })));
			body.appendChild(this.toggleRow("沉浸保留进度", state.immersionKeepProgress, v => rail.write({ immersionKeepProgress: v })));
		}

		this.containerEl.createDiv({ cls: "unreader-pdf-display-footer" }).createEl("button", {
			text: "恢复页面显示默认",
			attr: { type: "button" },
		}).addEventListener("click", () => this.commit({ ...DEFAULT_DISPLAY }));

		if (scroll) body.scrollTop = scroll;
	}

	/** 行内开关：结构与外观面板的 `buildToggleRow` 同形（同一套类，深浅主题都覆盖）。 */
	private toggleRow(label: string, checked: boolean, onToggle: (value: boolean) => void): HTMLElement {
		const row = document.createElement("label");
		row.className = "unreader-appearance-row";
		row.createSpan({ cls: "unreader-appearance-label is-label-wide", text: label });
		const input = row.createEl("input", { type: "checkbox", cls: "unreader-appearance-toggle" });
		input.checked = checked;
		input.addEventListener("change", () => onToggle(input.checked));
		return row;
	}

	/** 行内滑块：拖动期间不重绘（重建节点会打断原生拖动），数值就地更新。 */
	private sliderRow(label: string, initial: number, onInput: (value: number) => void): HTMLElement {
		const row = document.createElement("label");
		row.className = "unreader-appearance-row";
		row.createSpan({ cls: "unreader-appearance-label", text: label });
		const control = row.createDiv({ cls: "unreader-appearance-control" });
		const value = control.createSpan({ cls: "unreader-appearance-value", text: `${Math.round(initial * 100)}%` });
		const slider = control.createEl("input", { type: "range", attr: { min: "0.8", max: "1.6", step: "0.05" } });
		slider.value = String(initial);
		slider.addEventListener("input", () => {
			const next = Number(slider.value);
			value.setText(`${Math.round(next * 100)}%`);
			onInput(next);
		});
		return row;
	}
}

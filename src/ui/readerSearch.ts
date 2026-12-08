import { setIcon, type App } from "obsidian";
import { closeFloatingPanel, openFloatingPanel } from "./floatingPanel";

export interface ReaderSearchMatch {
	/** 结果来源（正文 / 标注 / 书签） */
	source: string
	/** 来源内位置（章节、页码等） */
	label: string
	pre: string
	match: string
	post: string
	jump: () => void | Promise<void>
}

export type ReaderSearchEvent =
	| { type: "progress"; progress: number }
	| { type: "match"; match: ReaderSearchMatch }
	| { type: "notice"; text: string };

export interface ReaderSearchSource {
	id: string
	search: (query: string, token: { aborted: boolean }) => AsyncGenerator<ReaderSearchEvent>
}

interface ReaderSearchOptions {
	app?: App
	placeholder?: string
	sources: () => ReaderSearchSource[]
	onOpenChange?: (open: boolean) => void
}

const MAX_RESULTS = 300;
const MAX_ROWS = 200;

export function searchExcerpt(text: string, index: number, length: number): Pick<ReaderSearchMatch, "pre" | "match" | "post"> {
	const pad = 42;
	const start = Math.max(0, index - pad);
	const end = Math.min(text.length, index + length + pad);
	return {
		pre: `${start > 0 ? "…" : ""}${text.slice(start, index)}`,
		match: text.slice(index, index + length),
		post: `${text.slice(index + length, end)}${end < text.length ? "…" : ""}`,
	};
}

/**
 * 正文 / 标注的统一搜索浮层。
 *
 * 搜索按钮、输入框、结果行、键盘导航和空态都由这一份组件提供；宿主只给
 * `ReaderSearchSource`。PDF 把“正文文字层”和“PDF 标注”接成两个 source，
 * 书页与 Markdown 也走同一入口，避免每类文档各有一份搜索 UI。
 */
export class ReaderSearchPanel {
	readonly containerEl: HTMLElement;
	private readonly options: ReaderSearchOptions;
	private readonly inputEl: HTMLInputElement;
	private readonly countEl: HTMLElement;
	private readonly statusEl: HTMLElement;
	private readonly listEl: HTMLElement;
	private matches: ReaderSearchMatch[] = [];
	private pointer = -1;
	private token: { aborted: boolean } | null = null;
	private timer: number | null = null;
	private noticeText = "";

	constructor(options: ReaderSearchOptions) {
		this.options = options;
		this.containerEl = createDiv({ cls: "unreader-search" });
		const bar = this.containerEl.createDiv({ cls: "unreader-search-bar" });
		setIcon(bar.createDiv({ cls: "unreader-search-icon" }), "search");
		this.inputEl = bar.createEl("input", {
			cls: "unreader-search-input",
			attr: { placeholder: options.placeholder ?? "搜索正文与批注…", spellcheck: "false" },
		});
		this.countEl = bar.createDiv({ cls: "unreader-search-count" });
		const prev = bar.createDiv({ cls: "unreader-search-btn", attr: { "aria-label": "上一处" } });
		setIcon(prev, "chevron-up");
		const next = bar.createDiv({ cls: "unreader-search-btn", attr: { "aria-label": "下一处" } });
		setIcon(next, "chevron-down");
		const close = bar.createDiv({ cls: "unreader-search-btn", attr: { "aria-label": "关闭搜索" } });
		setIcon(close, "x");
		this.statusEl = this.containerEl.createDiv({ cls: "unreader-search-status" });
		this.listEl = this.containerEl.createDiv({ cls: "unreader-search-list" });

		this.inputEl.addEventListener("input", () => {
			if (this.timer != null) window.clearTimeout(this.timer);
			this.timer = window.setTimeout(() => this.run(), 360);
		});
		this.inputEl.addEventListener("keydown", event => {
			event.stopPropagation();
			if (event.key === "Escape") {
				event.preventDefault();
				this.close();
			} else if (event.key === "Enter") {
				event.preventDefault();
				if (this.matches.length) this.cycle(1);
				else this.run();
			}
		});
		prev.addEventListener("click", event => { event.stopPropagation(); this.cycle(-1); });
		next.addEventListener("click", event => { event.stopPropagation(); this.cycle(1); });
		close.addEventListener("click", event => { event.stopPropagation(); this.close(); });
	}

	isOpen(): boolean {
		return this.containerEl.hasClass("is-open");
	}

	open(): void {
		if (this.isOpen()) return;
		this.containerEl.addClass("is-open");
		openFloatingPanel(this.containerEl, () => this.close());
		this.options.onOpenChange?.(true);
		window.requestAnimationFrame(() => {
			this.inputEl.focus();
			this.inputEl.select();
		});
	}

	close(): void {
		if (!this.isOpen()) {
			closeFloatingPanel(this.containerEl);
			return;
		}
		if (this.token) this.token.aborted = true;
		if (this.timer != null) {
			window.clearTimeout(this.timer);
			this.timer = null;
		}
		closeFloatingPanel(this.containerEl);
		this.containerEl.removeClass("is-open");
		this.options.onOpenChange?.(false);
	}

	toggle(open?: boolean): void {
		if (open ?? !this.isOpen()) this.open();
		else this.close();
	}

	dispose(): void {
		this.close();
		this.containerEl.remove();
	}

	private run(): void {
		if (this.token) this.token.aborted = true;
		const token = this.token = { aborted: false };
		const query = this.inputEl.value.trim();
		this.matches = [];
		this.pointer = -1;
		this.noticeText = "";
		this.listEl.empty();
		this.containerEl.toggleClass("has-results", false);
		this.updateCount();
		if (query.length < 2) {
			this.setStatus("");
			return;
		}
		this.setStatus("搜索中…");
		void this.consume(query, token);
	}

	private async consume(query: string, token: { aborted: boolean }): Promise<void> {
		const sources = this.options.sources();
		let received = 0;
		let progressTotal = 0;
		try {
			for (const source of sources) {
				for await (const event of source.search(query, token)) {
					if (token.aborted) return;
					if (event.type === "notice") {
						this.noticeText = event.text;
						continue;
					}
					if (event.type === "progress") {
						progressTotal++;
						const soft = (this.matches.length + event.progress) / Math.max(1, sources.length + received);
						this.setStatus(`搜索中… ${Math.round(Math.max(0, Math.min(1, soft)) * 100)}%`);
						continue;
					}
					received++;
					this.matches.push(event.match);
					if (this.matches.length === 1) this.containerEl.addClass("has-results");
					if (this.matches.length <= MAX_ROWS) this.appendRow(event.match, this.matches.length - 1);
					this.updateCount();
					if (this.matches.length >= MAX_RESULTS) {
						this.setStatus(`已显示前 ${MAX_RESULTS} 个结果，请缩小关键词`);
						return;
					}
				}
			}
			if (this.matches.length) {
				const capped = this.matches.length > MAX_ROWS;
				this.setStatus(capped ? `共 ${this.matches.length} 个结果（仅显示前 ${MAX_ROWS}）` : `共 ${this.matches.length} 个结果`);
			} else {
				const fallback = this.noticeText || (progressTotal ? "没有找到匹配内容" : "当前内容没有可搜索的正文或标注");
				this.setStatus(fallback);
			}
		} catch (error) {
			console.warn("[UNreader search]", error);
			if (!token.aborted) this.setStatus("搜索失败，请重试");
		}
	}

	private appendRow(match: ReaderSearchMatch, index: number): void {
		const row = this.listEl.createDiv({ cls: "unreader-search-row", attr: { "data-search-idx": String(index) } });
		row.createDiv({ cls: "unreader-search-row-label", text: `${match.source} · ${match.label}` });
		const excerpt = row.createDiv({ cls: "unreader-search-row-excerpt" });
		excerpt.createSpan({ text: match.pre });
		excerpt.createSpan({ cls: "unreader-search-row-hit", text: match.match });
		excerpt.createSpan({ text: match.post });
		row.addEventListener("click", () => this.jumpAt(index));
	}

	private cycle(direction: 1 | -1): void {
		if (!this.matches.length) return;
		this.pointer = (this.pointer + direction + this.matches.length) % this.matches.length;
		this.updateCount();
		this.jumpAt(this.pointer);
	}

	private jumpAt(index: number): void {
		const match = this.matches[index];
		if (!match) return;
		this.pointer = index;
		this.updateCount();
		this.listEl.querySelectorAll<HTMLElement>(".unreader-search-row").forEach(row => {
			row.toggleClass("is-active", Number(row.dataset.searchIdx) === index);
		});
		this.listEl.querySelector<HTMLElement>(`.unreader-search-row[data-search-idx="${index}"]`)?.scrollIntoView({ block: "nearest" });
		try { void match.jump(); } catch (error) { console.warn("[UNreader search] jump failed", error); }
	}

	private updateCount(): void {
		this.countEl.setText(this.matches.length ? `${Math.max(1, this.pointer + 1)}/${this.matches.length}` : "");
	}

	private setStatus(text: string): void {
		this.statusEl.setText(text);
		this.containerEl.toggleClass("has-status", !!text);
	}
}

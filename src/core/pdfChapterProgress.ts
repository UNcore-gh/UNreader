export interface PdfProgressStop {
	offset: number
	depth: number
	index: number
}

/** 与 Markdown 一致：优先选中的层级，缺失时用更高的层级，再退回全文。 */
export function pdfProgressStops(stops: PdfProgressStop[], scope: number): PdfProgressStop[] {
	if (!scope) return [];
	const depth = scope - 1;
	if (stops.some(stop => stop.depth === depth)) return stops.filter(stop => stop.depth === depth);
	const highest = stops.reduce((min, stop) => Math.min(min, stop.depth), depth);
	return stops.filter(stop => stop.depth === highest);
}

export function normalizePdfProgressScope(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 6 ? value : 1;
}

/** 边界已按实际滚动坐标排序。同位置的一组目录条目命中最后一条。 */
export function pdfProgressPosition(top: number, max: number, stops: readonly PdfProgressStop[]) {
	const position = Math.max(0, Math.min(max, top));
	let low = 0;
	let high = stops.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		const offset = stops[mid]!.offset;
		if (offset <= position && offset < max) low = mid + 1;
		else high = mid;
	}
	const current = stops[low - 1];
	const start = current?.offset ?? 0;
	const end = Math.min(max, stops[low]?.offset ?? max);
	const fraction = end > start ? Math.min(1, Math.max(0, (position - start) / (end - start))) : 0;
	return { index: current?.index ?? null, fraction };
}

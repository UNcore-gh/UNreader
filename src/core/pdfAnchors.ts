export interface PdfAnchor {
	version: string
	page: number
	selection: string
}

const VERSION = /^sha256:[0-9a-f]{64}$/;
const BOOK_ID = /^book-[a-z0-9-]+$/i;

export function encodePdfAnchor(anchor: PdfAnchor): string {
	return `pdf:${anchor.version}:${anchor.page}:${anchor.selection}`;
}

export function parsePdfAnchor(value: string): PdfAnchor | null {
	const m = /^pdf:(sha256:[0-9a-f]{64}):(\d+):(\d+,\d+,\d+,\d+)$/.exec(value);
	if (!m) return null;
	const page = Number(m[2]);
	const points = m[3]!.split(",").map(Number);
	const [start, offset, end, endOffset] = points;
	if (!Number.isSafeInteger(page) || page < 1 || !points.every(Number.isSafeInteger)) return null;
	if (start! > end! || (start === end && offset! >= endOffset!)) return null;
	return { version: m[1]!, page, selection: m[3]! };
}

/** 框选截图在页面上的位置：**归一化到页面显示区域的 0~1**，与缩放、窗口宽度无关。
 *  存千分位整数（`x*10000`），既避开浮点误差也保持锚点是纯 ASCII 无空格。 */
export interface PdfShotRect {
	x: number
	y: number
	w: number
	h: number
}

export interface PdfShotAnchor {
	version: string
	page: number
	rect: PdfShotRect
}

const SHOT_SCALE = 10000;
const SHOT_PREFIX = "pdfshot:";

export function encodePdfShotAnchor(anchor: PdfShotAnchor): string {
	const q = (value: number): number => Math.max(0, Math.min(SHOT_SCALE, Math.round(value * SHOT_SCALE)));
	const { x, y, w, h } = anchor.rect;
	return `${SHOT_PREFIX}${anchor.version}:${anchor.page}:${q(x)},${q(y)},${q(w)},${q(h)}`;
}

export function parsePdfShotAnchor(value: string): PdfShotAnchor | null {
	if (!value.startsWith(SHOT_PREFIX)) return null;
	const m = /^pdfshot:(sha256:[0-9a-f]{64}):(\d+):(\d+),(\d+),(\d+),(\d+)$/.exec(value);
	if (!m) return null;
	const page = Number(m[2]);
	const [x, y, w, h] = [m[3]!, m[4]!, m[5]!, m[6]!].map(Number) as [number, number, number, number];
	if (!Number.isSafeInteger(page) || page < 1) return null;
	if (w <= 0 || h <= 0 || x + w > SHOT_SCALE + 1 || y + h > SHOT_SCALE + 1) return null;
	return {
		version: m[1]!,
		page,
		rect: { x: x / SHOT_SCALE, y: y / SHOT_SCALE, w: w / SHOT_SCALE, h: h / SHOT_SCALE },
	};
}

/** 两种 PDF 位置 token（文字划选 / 框选截图）共同的版本指纹；认不出返回 null。 */
export function pdfAnchorVersion(anchor: string | undefined | null): string | null {
	if (!anchor) return null;
	return parsePdfAnchor(anchor)?.version ?? parsePdfShotAnchor(anchor)?.version ?? null;
}

/** 两种 PDF 位置 token 共同的页码；认不出返回 null。 */
export function pdfAnchorPage(anchor: string | undefined | null): number | null {
	if (!anchor) return null;
	return parsePdfAnchor(anchor)?.page ?? parsePdfShotAnchor(anchor)?.page ?? null;
}

/** 这条位置 token 是不是「PDF 专有」的（旁车笔记里需要引用行与转义）。 */
export function isPdfAnchorToken(anchor: string | undefined | null): boolean {
	return pdfAnchorPage(anchor) !== null;
}

export function pdfProgressAnchor(version: string, page: number): string {
	return `pdf-page:${version}:${page}`;
}

export function parsePdfProgressAnchor(anchor: string | undefined | null): { version: string; page: number } | null {
	if (!anchor) return null;
	const m = /^pdf-page:(sha256:[0-9a-f]{64}):(\d+)$/.exec(anchor);
	if (!m) return null;
	const page = Number(m[2]);
	return Number.isSafeInteger(page) && page > 0 ? { version: m[1]!, page } : null;
}

export function getPdfProgressPage(anchor: string | undefined, version: string): number | null {
	if (!VERSION.test(version)) return null;
	const parsed = parsePdfProgressAnchor(anchor);
	return parsed?.version === version ? parsed.page : null;
}

export function pdfReference(bookId: string, id: number): string | null {
	if (!BOOK_ID.test(bookId) || !Number.isSafeInteger(id) || id < 1) return null;
	return `obsidian://unreader-pdf?book=${encodeURIComponent(bookId)}&annotation=${id}`;
}

export async function pdfDigest(bytes: ArrayBuffer): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return "sha256:" + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

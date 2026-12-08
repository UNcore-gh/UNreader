/**
 * 选区外框：只画视觉，不改 Range、选区端点或布局。
 *
 * 原生 `::selection` 只能改填充和文字色，做不出虚线圆角。这里按 Range 的行框
 * 画一层 `pointer-events:none` 的固定定位覆盖层；各阅读宿主同时把原生填充设为
 * 透明，于是内部透出正文，外圈仍能看到选区边界。
 */

export interface SelectionOutlineRect {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

/** 书页 iframe 内文字层的原生选区填充：外框负责可见性，内部不填充。
 *  用元素后代选择器 + `!important` 压过书籍自带样式里的 `::selection`。 */
export const SELECTION_FILL_CLEAR_CSS =
	"html ::selection{background-color:transparent!important;background-image:none!important;}"
	+ "html ::-moz-selection{background-color:transparent!important;}";

interface OutlineState {
	layer: HTMLElement;
	owner: object;
	boxes: HTMLElement[];
	parent: HTMLElement;
}

const states = new WeakMap<Document, OutlineState>();
const OUTLINE_EDGE_PAD = 1;

function finiteRect(rect: DOMRect): SelectionOutlineRect | null {
	if (!(rect.width > 0.5) || !(rect.height > 0.5)) return null;
	if (![rect.left, rect.top, rect.right, rect.bottom].every(Number.isFinite)) return null;
	return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
}

function contains(outer: SelectionOutlineRect, inner: SelectionOutlineRect): boolean {
	return inner.left >= outer.left - 1
		&& inner.right <= outer.right + 1
		&& inner.top >= outer.top - 1
		&& inner.bottom <= outer.bottom + 1;
}

function mergeRects(rects: SelectionOutlineRect[]): SelectionOutlineRect[] {
	const sorted = [...rects].sort((a, b) => a.top - b.top || a.left - b.left);
	const out: SelectionOutlineRect[] = [];
	for (const rect of sorted) {
		const previous = out[out.length - 1];
		if (!previous) {
			out.push({ ...rect });
			continue;
		}
		const overlap = Math.min(previous.bottom, rect.bottom) - Math.max(previous.top, rect.top);
		const sameLine = overlap > Math.min(previous.bottom - previous.top, rect.bottom - rect.top) * 0.6;
		const gap = rect.left - previous.right;
		if (sameLine && gap <= Math.max(1.5, Math.min(previous.bottom - previous.top, rect.bottom - rect.top) * 0.4)) {
			previous.left = Math.min(previous.left, rect.left);
			previous.right = Math.max(previous.right, rect.right);
			previous.top = Math.min(previous.top, rect.top);
			previous.bottom = Math.max(previous.bottom, rect.bottom);
			continue;
		}
		out.push({ ...rect });
	}
	return out;
}

/** Range → 供描边使用的行框。先去掉被文本碎片完全包住的元素大盒，再合并同一行。 */
export function selectionOutlineRects(range: Range): SelectionOutlineRect[] {
	let raw: SelectionOutlineRect[];
	try {
		raw = Array.from(range.getClientRects()).flatMap(rect => {
			const normalized = finiteRect(rect);
			return normalized ? [normalized] : [];
		});
	} catch {
		return [];
	}
	if (!raw.length) return [];

	const deduped = raw.filter((rect, index) => {
		if (raw.some((other, otherIndex) => otherIndex !== index
			&& Math.abs(other.left - rect.left) <= 0.5
			&& Math.abs(other.top - rect.top) <= 0.5
			&& Math.abs(other.right - rect.right) <= 0.5
			&& Math.abs(other.bottom - rect.bottom) <= 0.5)) {
			return raw.findIndex(other => Math.abs(other.left - rect.left) <= 0.5
				&& Math.abs(other.top - rect.top) <= 0.5
				&& Math.abs(other.right - rect.right) <= 0.5
				&& Math.abs(other.bottom - rect.bottom) <= 0.5) === index;
		}
		return true;
	});

	const textFragments = deduped.filter((rect, index) => !deduped.some((other, otherIndex) =>
		otherIndex !== index
		&& contains(rect, other)
		&& (other.right - other.left < rect.right - rect.left - 1
			|| other.bottom - other.top < rect.bottom - rect.top - 1)));

	return mergeRects(textFragments);
}

function ensureState(doc: Document, owner: object, container?: HTMLElement | null): OutlineState | null {
	if (!doc.body) return null;
	const parent = container?.isConnected ? container : doc.body;
	let state = states.get(doc);
	if (state && (!state.layer.isConnected || state.parent !== parent)) {
		state.layer.remove();
		states.delete(doc);
		state = undefined;
	}
	if (state) {
		if (state.owner !== owner) {
			state.layer.replaceChildren();
			state.boxes = [];
			state.owner = owner;
		}
		return state;
	}
	const layer = doc.createElement("div");
	layer.className = "unreader-selection-outline-layer";
	layer.setAttribute("aria-hidden", "true");
	parent.appendChild(layer);
	state = { layer, owner, boxes: [], parent };
	states.set(doc, state);
	return state;
}

/** 画出当前 Range 的虚线外框；Range 无效时清掉 owner 自己的框。 */
export function showSelectionOutline(
	doc: Document,
	owner: object,
	range: Range | null,
	container?: HTMLElement | null,
): boolean {
	const rects = range ? selectionOutlineRects(range) : [];
	if (!rects.length) {
		clearSelectionOutline(doc, owner);
		return false;
	}
	const state = ensureState(doc, owner, container);
	if (!state) return false;
	while (state.boxes.length > rects.length) state.boxes.pop()?.remove();
	for (let index = 0; index < rects.length; index += 1) {
		let box = state.boxes[index];
		if (!box) {
			box = doc.createElement("div");
			box.className = "unreader-selection-outline";
			state.layer.appendChild(box);
			state.boxes.push(box);
		}
		const rect = rects[index]!;
		box.style.left = `${rect.left - OUTLINE_EDGE_PAD}px`;
		box.style.top = `${rect.top - OUTLINE_EDGE_PAD}px`;
		box.style.width = `${rect.right - rect.left + OUTLINE_EDGE_PAD * 2}px`;
		box.style.height = `${rect.bottom - rect.top + OUTLINE_EDGE_PAD * 2}px`;
	}
	return true;
}

/** 只清掉 owner 自己的框；另一个阅读面接管时不会误删它的框。 */
export function clearSelectionOutline(doc: Document, owner: object): void {
	const state = states.get(doc);
	if (!state || state.owner !== owner) return;
	state.layer.remove();
	states.delete(doc);
}

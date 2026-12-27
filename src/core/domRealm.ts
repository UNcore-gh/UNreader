/**
 * Obsidian 1.16 起，原生界面会把设置页、手机原生侧栏以及其中打开的弹窗放进独立窗口。
 * 插件代码仍跑在主窗口里，所以 DOM 事件、选区、尺寸和剪贴板必须跟随元素所在窗口，
 * 不能默认取主窗口的 `document` / `window`。
 *
 * 老版本及测试探针没有 Obsidian 的 `.doc` / `.win` 扩展时，回落到标准的
 * `ownerDocument.defaultView`，行为与旧实现一致。
 */

export type RealmOwner = Node | Document | null | undefined;

export function ownerDocumentOf(owner: RealmOwner, fallback?: Document): Document {
	if (owner && owner.nodeType === 9) return owner as Document;
	const fromOwner = owner?.ownerDocument ?? owner?.doc ?? null;
	if (fromOwner) return fromOwner;
	if (fallback) return fallback;
	return document;
}

export function ownerWindowOf(owner: RealmOwner, fallback?: Window): Window {
	const fromDoc = ownerDocumentOf(owner, fallback?.document).defaultView;
	if (fromDoc) return fromDoc;
	const fromOwner = owner?.win ?? null;
	if (fromOwner) return fromOwner;
	if (fallback) return fallback;
	return window;
}

/**
 * 事件真正发生在哪个文档。
 *
 * Obsidian 1.16 会把原生侧栏子窗口的键盘等事件派发（中继）到主窗口，同时把 `target`
 * 保留为子窗口里的原元素。只读主窗口的 `document.activeElement` 会误把这类事件当成
 * 主窗口操作；这里优先以目标的 `ownerDocument` 为准。
 */
export function eventDocumentOf(event: Event, fallback?: Document): Document {
	const target = event.target as Node | null;
	if (target && typeof target.nodeType === "number") {
		if (target.nodeType === 9) return target as Document;
		if (target.ownerDocument) return target.ownerDocument;
	}
	const documented = (event as Event & { doc?: Document }).doc;
	if (documented) return documented;
	return fallback ?? document;
}

/** 写入当前操作文档所属窗口的剪贴板；失败时再做同文档的旧式复制兜底。 */
export async function writeClipboardText(text: string, owner?: RealmOwner): Promise<boolean> {
	const win = ownerWindowOf(owner);
	try {
		const clipboard = win.navigator?.clipboard;
		if (clipboard && typeof clipboard.writeText === "function") {
			await clipboard.writeText(text);
			return true;
		}
	} catch { /* 窗口未聚焦或权限受限时走下面的同文档兜底 */ }

	try {
		const doc = ownerDocumentOf(owner);
		const bridge = doc.createElement("textarea");
		bridge.value = text;
		bridge.className = "unreader-copy-bridge";
		bridge.setAttribute("readonly", "");
		doc.body.appendChild(bridge);
		bridge.select();
		const exec = (doc as unknown as { execCommand?: (command: string) => boolean }).execCommand;
		const ok = typeof exec === "function" ? exec.call(doc, "copy") : false;
		bridge.remove();
		return ok;
	} catch {
		return false;
	}
}

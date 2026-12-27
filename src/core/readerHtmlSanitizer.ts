/**
 * EPUB / MOBI / TXT 章节进入同源 srcdoc 之前的统一净化。
 *
 * 本地 HTML 与 Feed 各自已有净化，但默认书本章节此前直接把解析后的 DOM 序列化进
 * 同源 iframe；Obsidian 主页面未限制 script-src，书里的 `<script>` / `on*` 能直接
 * 以插件权限执行。这里只做安全清理：
 *  · 保留书版式所需的样式、SVG/MathML、媒体、锚点、图片与 blob/app 资源；
 *  · 摘除脚本、事件处理器、嵌套浏览上下文、表单控件、meta refresh、危险协议和 mXSS。
 *
 * 分两步是为了不破坏内部链接：先在解析后立刻摘掉能执行的标签/事件，再做资源改写与
 * 锚点重编号，最后由 DOMPurify 按白名单兜底并收紧锚点协议。
 */
import DOMPurify from "dompurify";

const ACTIVE_ELEMENT_SELECTOR = [
	"script",
	"base",
	"noscript",
	"template",
	"iframe",
	"frame",
	"frameset",
	"object",
	"embed",
	"applet",
	"form",
	"input",
	"button",
	"select",
	"option",
	"optgroup",
	"textarea",
	"dialog",
	"slot",
].join(",");

const FORBID_TAGS = [
	"script", "base", "noscript", "template", "iframe", "frame", "frameset",
	"object", "embed", "applet", "form", "input", "button", "select", "option",
	"optgroup", "textarea", "dialog", "slot", "link", "meta", "title", "html", "head",
];

const FORBID_ATTR = ["srcdoc", "formaction", "ping", "autoplay", "http-equiv"];
const URL_ATTRS = new Set([
	"href", "xlink:href", "src", "poster", "background", "action", "data",
]);
const SAFE_ANCHOR_PROTOCOL = /^(?:https?:|mailto:|tel:|ftp:)/i;
const DANGEROUS_URL = /^\s*(?:javascript|vbscript|file):/i;
const DANGEROUS_DATA_HTML = /^\s*data:text\/html/i;

const ALLOWED_URI_REGEXP =
	/^(?:(?:https?|ftp|mailto|tel|callto|sms|cid|xmpp|data|blob|app|capacitor):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;

const EXTRA_ATTR = [
	"epub:type", "xlink:href", "loading", "decoding", "referrerpolicy", "srcset", "sizes",
	"media", "type", "controls", "preload", "poster", "colspan", "rowspan", "start",
	"reversed", "datetime", "cite", "open", "target", "rel", "download",
];

/** 在移除 `<base>` 前，把绝对 http(s) base 下的相对链接先解析成安全绝对地址。
 *  相对 base（书内子目录）仍需结合章节路径处理，不能拿宿主 app:// 地址乱猜。 */
function resolveAbsoluteBaseUrls(doc: Document): void {
	const base = doc.querySelector("base[href]");
	const rawBase = base?.getAttribute("href")?.trim() ?? "";
	if (!rawBase) return;
	let baseUrl: URL;
	try {
		const absolute = rawBase.startsWith("//") ? `https:${rawBase}` : rawBase;
		if (!/^https?:\/\//i.test(absolute)) return;
		baseUrl = new URL(absolute);
	} catch {
		return;
	}
	for (const el of Array.from(doc.querySelectorAll("[href], [src], [poster], [background], [xlink\\:href]"))) {
		for (const attr of ["href", "src", "poster", "background", "xlink:href"]) {
			const value = el.getAttribute(attr)?.trim() ?? "";
			if (!value || value.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//")) continue;
			try {
				el.setAttribute(attr, new URL(value, baseUrl).href);
			} catch { /* 畸形相对地址留给后续清理 */ }
		}
	}
}

function stripDangerousAttributes(root: ParentNode): void {
	for (const el of Array.from(root.querySelectorAll("*"))) {
		for (const attr of Array.from(el.attributes)) {
			const name = attr.name.toLowerCase();
			const value = attr.value.trim();
			if (
				name.startsWith("on")
				|| name === "srcdoc"
				|| name === "formaction"
				|| name === "ping"
				|| (URL_ATTRS.has(name) && (DANGEROUS_URL.test(value) || DANGEROUS_DATA_HTML.test(value)))
			) {
				el.removeAttribute(attr.name);
			}
		}
	}
}

/** 第一步：不依赖策略、解析完立刻摘掉可执行标签与属性（保留内部相对链接供改写）。 */
export function stripActiveReaderContent(doc: Document): void {
	try {
		resolveAbsoluteBaseUrls(doc);
		for (const el of Array.from(doc.querySelectorAll(ACTIVE_ELEMENT_SELECTOR))) el.remove();
		for (const el of Array.from(doc.querySelectorAll("meta[http-equiv]"))) el.remove();
		// SVG / MathML 里也可以嵌 script、foreignObject 里的按钮或事件属性。
		for (const el of Array.from(doc.querySelectorAll("svg script, math script"))) el.remove();
		for (const link of Array.from(doc.head?.querySelectorAll("link") ?? [])) {
			const rel = (link.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
			if (!rel.includes("stylesheet")) link.remove();
		}
		stripDangerousAttributes(doc);
	} catch { /* 畸形文档交给下面 DOMPurify 再兜底 */ }
}

/** 第二步：资源与锚点已重写完成后，按 DOMPurify 白名单重写正文并收紧链接协议。 */
export function sanitizeReaderDocument(doc: Document): void {
	stripActiveReaderContent(doc);
	const body = doc.body;
	if (!body) return;
	try {
		const clean = String(DOMPurify.sanitize(body.innerHTML, {
			USE_PROFILES: { html: true, svg: true, svgFilters: true, mathMl: true },
			ADD_TAGS: ["style"],
			ADD_ATTR: EXTRA_ATTR,
			FORBID_TAGS,
			FORBID_ATTR,
			ALLOWED_URI_REGEXP,
		}));
		const parsed = new DOMParser().parseFromString(`<body>${clean}</body>`, "text/html");
		body.replaceChildren(...Array.from(parsed.body.childNodes));
	} catch {
		// DOMPurify 异常时宁可只留文字，也不能把未净化 DOM 送进同源 frame。
		body.textContent = body.textContent ?? "";
	}
	stripDangerousAttributes(doc);
	for (const anchor of Array.from(doc.querySelectorAll("a[href], area[href]"))) {
		const href = (anchor.getAttribute("href") ?? "").trim();
		if (!href || href.startsWith("#") || SAFE_ANCHOR_PROTOCOL.test(href)) continue;
		anchor.removeAttribute("href");
	}
}

/** 脚注片段进入宿主 DOM 前走同一条净化链。 */
export function sanitizeReaderFragment(html: string): string {
	const doc = new DOMParser().parseFromString(html, "text/html");
	sanitizeReaderDocument(doc);
	return doc.body?.innerHTML ?? "";
}

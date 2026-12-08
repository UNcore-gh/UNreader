/**
 * 批注图标诊断面板（仅调试用）。
 *
 * iPad / 手机上没有控制台，`console.warn` 看不到 —— 所以诊断信息直接画到屏幕上的
 * 浮层面板里，用户截图即可。
 *
 * 开关：`localStorage["unreader-marker-debug"] === "1"`。
 * 关闭时 `markerLog` 直接返回，零 DOM 开销。
 */

const PANEL_ID = "unreader-marker-debug-panel"
const LS_KEY = "unreader-marker-debug"
const MAX_LINES = 60

export function markerDebugOn(): boolean {
	try { return window.localStorage.getItem(LS_KEY) === "1" } catch { return false }
}

export function setMarkerDebug(on: boolean): void {
	try {
		if (on) window.localStorage.setItem(LS_KEY, "1")
		else window.localStorage.removeItem(LS_KEY)
	} catch { /* ignore */ }
}

function panel(): HTMLElement | null {
	const doc = window.document
	let el = doc.getElementById(PANEL_ID)
	if (el) return el
	el = doc.createElement("div")
	el.id = PANEL_ID
	el.style.cssText = [
		"position:fixed", "left:8px", "right:8px", "bottom:8px", "max-height:46vh",
		"overflow:auto", "z-index:99999",
		"background:rgba(0,0,0,.88)", "color:#9eff9e",
		"font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace",
		"padding:8px", "border-radius:8px",
		"white-space:pre-wrap", "word-break:break-all",
		"pointer-events:auto", "user-select:text", "-webkit-user-select:text",
	].join(";")
	// 关闭按钮（右上角）
	const close = doc.createElement("button")
	close.textContent = "×"
	close.style.cssText = [
		"position:sticky", "top:0", "float:right",
		"width:28px", "height:28px", "border:0", "border-radius:6px",
		"background:rgba(255,255,255,.16)", "color:#fff", "font-size:16px", "line-height:1",
	].join(";")
	close.addEventListener("click", ev => {
		ev.preventDefault()
		ev.stopPropagation()
		setMarkerDebug(false)
		el?.remove()
	})
	el.appendChild(close)
	doc.body.appendChild(el)
	return el
}

/** 往屏幕面板追加一行诊断信息。关闭时立即返回。 */
export function markerLog(label: string, data: unknown): void {
	if (!markerDebugOn()) return
	try {
		const el = panel()
		if (!el) return
		const doc = window.document
		const line = doc.createElement("div")
			line.className = "unreader-marker-debug-line"
		const text = typeof data === "string" ? data : JSON.stringify(data)
		line.textContent = `[${label}] ${text}`
		el.appendChild(line)
		while (el.children.length > MAX_LINES + 1) el.children[1]?.remove()
		el.scrollTop = el.scrollHeight
	} catch { /* 诊断失败不能影响阅读 */ }
}

/**
 * 正文点按的统一三态。
 *
 * 阅读器、Markdown 叠加层和 PDF 增强层共享这一份判据：隐藏 → 全显并展开
 * 功能轨；半隐藏 → 只展开功能轨；功能轨已完整展示 → 收走。沉浸模式用另一条
 * 显式状态机，不在这里模拟。
 */
export type NormalChromeTapAction = "show" | "expand" | "hide";

export function nextNormalChromeTapAction(
	hidden: boolean,
	revealed: boolean,
	actionsShown: boolean,
): NormalChromeTapAction {
	if (hidden) return "show";
	if (!revealed && !actionsShown) return "expand";
	return "hide";
}

/**
 * Markdown 叠加层的点按判据（与阅读器 / PDF 的三态略有不同：默认静止态是
 * 可见的 6px 把手，第一次点按先收起）。
 *
 * 开启「工具栏全隐藏」或「浮动目录条全隐藏」后，静止态（既非 chrome-hidden
 * 也非 chrome-revealed）在画面上已经不可见；此时第一下点按必须直接唤出，
 * 否则会先落进同样看不见的 chrome-hidden，用户以为「点了没反应」。
 */
export function nextMarkdownChromeTapAction(
	hidden: boolean,
	revealed: boolean,
	restVisuallyHidden: boolean,
): "show" | "hide" {
	if (hidden) return "show";
	if (revealed) return "hide";
	return restVisuallyHidden ? "show" : "hide";
}

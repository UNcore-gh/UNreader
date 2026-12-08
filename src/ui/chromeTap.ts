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

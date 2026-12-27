/** 与复制、翻译使用相同的图标容器，避开主题对原生 button 的额外装饰。 */
export function createSelectionIcon(parent: HTMLElement, cls: string, label: string, title = label): HTMLElement {
	const icon = parent.createDiv({
		cls: "unreader-selbar-btn " + cls,
		attr: { role: "button", tabindex: "0", "aria-label": label, title },
	});
	icon.addEventListener("keydown", event => {
		if (event.key !== "Enter" && event.key !== " ") return;
		event.preventDefault();
		event.stopPropagation();
		if (!event.repeat) icon.click();
	});
	return icon;
}

/**
 * 原生选区菜单消失时，有时只收到触摸序列，等不到兼容 click。
 * 在手指抬起时完成一次明确的轻点，阻止浏览器再补同一次 click。
 * 不拦截按下和移动，保留工具轨滚动。鼠标、键盘和读屏仍走原生 click。
 */
export function bindSelectionAction(button: HTMLElement, run: () => void): void {
	button.addEventListener("click", event => {
		event.stopPropagation();
		run();
	});
	let start: { id: number; x: number; y: number; time: number } | null = null;
	const cancel = (): void => { start = null; };
	button.addEventListener("touchstart", event => {
		const t = event.touches[0];
		start = t && event.touches.length === 1 && !event.defaultPrevented
			? { id: t.identifier, x: t.clientX, y: t.clientY, time: event.timeStamp } : null;
	}, { passive: true });
	const matches = (t: Touch | undefined): boolean => !!start && !!t && t.identifier === start.id
		&& Math.hypot(t.clientX - start.x, t.clientY - start.y) <= 10;
	button.addEventListener("touchmove", event => {
		if (event.touches.length !== 1 || !matches(event.touches[0])) cancel();
	}, { passive: true });
	button.addEventListener("touchcancel", cancel);
	button.addEventListener("pointercancel", cancel);
	button.addEventListener("touchend", event => {
		const t = event.changedTouches[0];
		const tap = start && event.timeStamp - start.time < 500 && matches(t);
		cancel();
		if (!tap || !t || event.touches.length || event.defaultPrevented || !event.cancelable) return;
		if (!button.contains(button.ownerDocument.elementFromPoint(t.clientX, t.clientY))) return;
		event.preventDefault();
		run();
	}, { passive: false });
}

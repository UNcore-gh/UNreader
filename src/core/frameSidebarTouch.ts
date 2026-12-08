/**
 * Touch events stay inside their iframe. Relay the horizontal stream to the
 * iframe element so Obsidian's workspace can use its regular touch handler.
 * The workspace owns the drag, velocity, thresholds, and final animation.
 */
type HostTouchPoint = Pick<Touch, "identifier" | "target" | "clientX" | "clientY" | "screenX" | "screenY">;

export function bindFrameSidebarTouch(
	frame: HTMLIFrameElement,
	doc: Document,
	readScale: () => number,
): () => void {
	const win = frame.ownerDocument.defaultView;
	if (!win) return () => {};
	const listeners = new AbortController();
	let gesture: { start: HostTouchPoint; last: HostTouchPoint; scale: number; selection: string; horizontal: boolean } | null = null;

	const relay = (type: string, touch: HostTouchPoint): boolean => {
		const active = type === "touchstart" || type === "touchmove" ? [touch] : [];
		// WebKit 可派发触摸事件，却不一定允许从脚本构造 Touch。Obsidian 只读取
		// 这些坐标与触点列表，合成事件由宿主文档创建以便使用它的 DOM 扩展。
		const event = new win.Event(type, { bubbles: true, cancelable: true });
		Object.defineProperties(event, {
			touches: { value: active },
			targetTouches: { value: active },
			changedTouches: { value: [touch] },
		});
		(frame.isConnected ? frame : win).dispatchEvent(event);
		return event.defaultPrevented;
	};

	const toHost = (touch: Touch, scale: number): HostTouchPoint => {
		const bounds = frame.getBoundingClientRect();
		return {
			identifier: touch.identifier, target: frame,
			clientX: bounds.left + touch.clientX * scale,
			clientY: bounds.top + touch.clientY * scale,
			screenX: touch.screenX, screenY: touch.screenY,
		};
	};

	const stop = (type: "touchend" | "touchcancel"): void => {
		const current = gesture;
		gesture = null;
		if (current) relay(type, current.last);
	};

	const selectionText = (): string => doc.getSelection()?.toString().trim() ?? "";
	const passive = { passive: true, signal: listeners.signal };
	doc.addEventListener("touchstart", event => {
		stop("touchcancel");
		if (event.touches.length !== 1) return;
		const target = event.target as Element | null;
		if (target?.closest?.("[data-ignore-swipe], audio, video, input, textarea, select, canvas")) return;
		const touch = event.touches[0] as Touch & { touchType?: string };
		if (touch.touchType === "stylus") return;
		const scale = readScale();
		const point = toHost(touch, scale);
		gesture = { start: point, last: point, scale, selection: selectionText(), horizontal: false };
		relay("touchstart", point);
	}, passive);

	doc.addEventListener("touchmove", event => {
		const current = gesture;
		if (!current) return;
		const touch = Array.from(event.changedTouches).find(t => t.identifier === current.start.identifier);
		if (!touch) return;
		const point = toHost(touch, current.scale);
		if (!current.horizontal) {
			const dx = Math.abs(point.clientX - current.start.clientX);
			const dy = Math.abs(point.clientY - current.start.clientY);
			if (dx === 0 && dy === 0) return;
			if (dy >= dx || selectionText().length > current.selection.length) {
				stop("touchcancel");
				return;
			}
			current.horizontal = true;
		}
		current.last = point;
		if (relay("touchmove", point)) {
			if (event.cancelable) event.preventDefault();
		} else {
			stop("touchcancel");
		}
	}, { passive: false, signal: listeners.signal });
	doc.addEventListener("touchend", () => stop("touchend"), passive);
	doc.addEventListener("touchcancel", () => stop("touchcancel"), passive);

	return () => {
		listeners.abort();
		stop("touchcancel");
	};
}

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
	const contentWin = doc.defaultView ?? win;
	const listeners = new AbortController();
	let gesture: {
		start: HostTouchPoint
		last: HostTouchPoint
		scale: number
		selection: string
		startLocalX: number
		startLocalY: number
		entity: Element | null
		horizontalScroll: Array<{ startLeft: number; max: number }>
		horizontal: boolean
	} | null = null;

	const relay = (type: string, touch: HostTouchPoint): boolean => {
		const active = type === "touchstart" || type === "touchmove" ? [touch] : [];
		// WebKit 可派发触摸事件，却不一定允许从脚本构造 Touch。Obsidian 只读取
		// 这些坐标与触点列表；必须用 UIEvent（普通 Event 没有 targetNode/win/doc，
		// 1.15/1.16 的滑动识别器和点按反馈会因此跳过来源检查甚至抛错）。
		const UIEventCtor = win.UIEvent ?? win.Event;
		let event: Event;
		try {
			event = new UIEventCtor(type, { bubbles: true, cancelable: true, view: win });
		} catch {
			event = new win.Event(type, { bubbles: true, cancelable: true });
		}
		Object.defineProperties(event, {
			touches: { value: active },
			targetTouches: { value: active },
			changedTouches: { value: [touch] },
			// 老版本没有发布 enhance 垫片、或无头 WebKit 下也保持与真实 UIEvent 相同的
			// 跨窗字段；观察器与手势来源检查都直接读这三项。
			targetNode: { value: frame.isConnected ? frame : win },
			win: { value: win },
			doc: { value: win.document },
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
	const ignoresSwipe = (target: Element | null): boolean => {
		if (!target) return false;
		if (target.closest?.("[data-ignore-swipe], audio, video, input, textarea, select, canvas")) return true;
		for (let node: Element | null = target; node && node !== doc.documentElement; node = node.parentElement) {
			try {
				if ((node as HTMLElement).style?.touchAction === "none") return true;
				if (contentWin.getComputedStyle(node).touchAction === "none") return true;
			} catch { /* ignore detached node */ }
		}
		return false;
	};
	const horizontalScrollAncestors = (target: Element | null): Array<{ startLeft: number; max: number }> => {
		const out: Array<{ startLeft: number; max: number }> = [];
		if (!target) return out;
		// 只认正文内部真正包裹内容的横向滚动容器；`html/body` 的 overflow-x 是引擎
		// frame CSS 固定开启的，哪怕只有几像素误差也会被当成可滚区域，误吞正常侧滑。
		for (let node: Element | null = target; node && node !== doc.body && node !== doc.documentElement; node = node.parentElement) {
			let max = 0;
			let overflowX = "";
			try {
				max = Math.max(0, node.scrollWidth - node.clientWidth);
				overflowX = contentWin.getComputedStyle(node).overflowX;
			} catch { continue; }
			if (max <= 1 || (overflowX !== "auto" && overflowX !== "scroll")) continue;
			out.push({ startLeft: node.scrollLeft, max });
		}
		return out;
	};
	/** 手指横滑方向正由 iframe 里的横向滚动容器消费时，不替 Obsidian 抢侧栏手势。
	 *  必须用 touchstart 时的 scrollLeft 快照：浏览器可能在首个 touchmove 到达 JS
	 *  之前就已把内容滚走，现读会误判成“已经在起点”。 */
	const consumesHorizontal = (
		scrollables: Array<{ startLeft: number; max: number }>,
		dx: number,
	): boolean => {
		if (dx === 0) return false;
		return scrollables.some(({ startLeft, max }) =>
			(dx > 0 && startLeft > 0) || (dx < 0 && startLeft < max - 1),
		);
	};
	const passive = { passive: true, signal: listeners.signal };
	doc.addEventListener("touchstart", event => {
		stop("touchcancel");
		if (event.touches.length !== 1) return;
		const target = event.target as Element | null;
		if (ignoresSwipe(target)) return;
		const touch = event.touches[0] as Touch & { touchType?: string };
		if (touch.touchType === "stylus") return;
		const scale = readScale();
		const point = toHost(touch, scale);
		gesture = {
			start: point,
			last: point,
			scale,
			selection: selectionText(),
			startLocalX: touch.clientX,
			startLocalY: touch.clientY,
			entity: target,
			horizontalScroll: horizontalScrollAncestors(target),
			horizontal: false,
		};
		relay("touchstart", point);
	}, passive);

	doc.addEventListener("touchmove", event => {
		const current = gesture;
		if (!current) return;
		const touch = Array.from(event.changedTouches).find(t => t.identifier === current.start.identifier);
		if (!touch) return;
		const point = toHost(touch, current.scale);
		if (!current.horizontal) {
			const rawX = touch.clientX - current.startLocalX;
			const rawY = touch.clientY - current.startLocalY;
			const dx = Math.abs(rawX);
			const dy = Math.abs(rawY);
			if (dx === 0 && dy === 0) return;
			if (dy >= dx
				|| consumesHorizontal(current.horizontalScroll, rawX)
				|| selectionText().length > current.selection.length) {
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

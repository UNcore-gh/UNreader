import { subscribePopoverGeometry } from "./growingPopover";

const QUICK_ROOT = ".UNagent-quick-root";
const RAILS = ".unreader-actions, .unreader-nav-nodes";
const SCROLL_AREA = ".unreader-actions-panel, .unreader-nav-cluster";
const FIT = "data-ur-quick-fit";
const HEIGHT = "--ur-quick-rail-height";
const SHIFT = "--ur-quick-rail-shift";

function clearFit(rail: HTMLElement): void {
	rail.removeAttribute(FIT);
	rail.style.removeProperty(HEIGHT);
	rail.style.removeProperty(SHIFT);
}

/** Keep the rail's upper edge in place and give up only the covered lower part. */
function fitRail(rail: HTMLElement, quick: DOMRect, cutoff: number): boolean {
	const scroller = rail.querySelector<HTMLElement>(SCROLL_AREA);
	const scrollTop = scroller?.scrollTop ?? 0;
	rail.removeAttribute(FIT);
	const rect = rail.getBoundingClientRect();
	if (!rect.height || rect.right <= quick.left || rect.left >= quick.right
		|| rect.bottom <= cutoff || rect.top >= quick.bottom) {
		clearFit(rail);
		return false;
	}

	const height = Math.max(0, Math.floor(cutoff - rect.top));
	const actions = rail.classList.contains("unreader-actions");
	rail.style.setProperty(HEIGHT, `${height}px`);
	rail.style.setProperty(SHIFT, `${(height - rect.height) / 2}px`);
	rail.setAttribute(FIT, height < (actions ? 38 : 12) ? "hidden" : actions && height < 68 ? "compact" : "");
	if (scroller && scroller.scrollTop !== scrollTop) scroller.scrollTop = scrollTop;
	return true;
}

/** UNbot mounts its quick composer in Obsidian's main document. Observe it only while open. */
export function watchQuickComposerClearance(doc: Document): () => void {
	const win = doc.defaultView;
	if (!win) return () => {};

	let frame = 0;
	let root: HTMLElement | null = null;
	let observed = new Set<Element>();
	let fitted = new Set<HTMLElement>();
	const schedule = (): void => {
		if (!frame) frame = win.requestAnimationFrame(update);
	};
	const size = new ResizeObserver(schedule);
	const quickChanges = new MutationObserver(records => {
		if (records.some(({ target, type }) => type === "childList"
			? !(target as Element).closest(".UNagent-quick-reply-body")
			: (target as Element).matches(
				`${QUICK_ROOT}, .UNagent-quick-panel, .UNagent-quick-shell, .UNagent-quick-reply-body`,
			))) schedule();
	});

	const update = (): void => {
		frame = 0;
		const nextRoot = doc.body.classList.contains("UNagent-quick-open")
			? doc.querySelector<HTMLElement>(QUICK_ROOT) : null;
		if (nextRoot !== root) {
			quickChanges.disconnect();
			root = nextRoot;
			if (root) quickChanges.observe(root, {
				childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"],
			});
		}

		const nextFitted = new Set<HTMLElement>();
		const nextObserved = new Set<Element>();
		const shell = root?.querySelector<HTMLElement>(".UNagent-quick-shell");
		if (shell) {
			const reply = shell.querySelector<HTMLElement>(".UNagent-quick-reply-body");
			const quick = shell.getBoundingClientRect();
			// In the collapsed state UNbot still reserves the reply body's separator border.
			// Subtract only the extra height so opening the answer preserves the same cutoff.
			const extra = reply ? Math.max(0, reply.getBoundingClientRect().height
				- (parseFloat(win.getComputedStyle(reply).borderTopWidth) || 0)) : 0;
			const cutoff = quick.top + extra;
			nextObserved.add(shell);
			if (reply) nextObserved.add(reply);
			for (const rail of doc.querySelectorAll<HTMLElement>(RAILS)) {
				nextObserved.add(rail);
				if (rail.parentElement) nextObserved.add(rail.parentElement);
				if (quick.width && quick.height && fitRail(rail, quick, cutoff)) nextFitted.add(rail);
			}
		}

		for (const rail of fitted) if (!nextFitted.has(rail)) clearFit(rail);
		fitted = nextFitted;
		for (const el of observed) if (!nextObserved.has(el)) size.unobserve(el);
		for (const el of nextObserved) if (!observed.has(el)) size.observe(el);
		observed = nextObserved;
	};

	const bodyState = new MutationObserver(() => {
		if (root || doc.body.classList.contains("UNagent-quick-open")) schedule();
	});
	bodyState.observe(doc.body, { attributes: true, attributeFilter: ["class", "style"] });
	const layoutChanged = (): void => { if (root) schedule(); };
	const motionEnded = (event: Event): void => {
		const target = event.target;
		if (root && target instanceof Element && (root.contains(target) || target.matches(RAILS))) schedule();
	};
	const stopGeometry = subscribePopoverGeometry(layoutChanged);
	doc.addEventListener("transitionend", motionEnded);
	doc.addEventListener("css-change", layoutChanged);
	win.addEventListener("resize", layoutChanged);
	win.visualViewport?.addEventListener("resize", layoutChanged);
	win.visualViewport?.addEventListener("scroll", layoutChanged);
	schedule();

	return () => {
		if (frame) win.cancelAnimationFrame(frame);
		bodyState.disconnect();
		quickChanges.disconnect();
		size.disconnect();
		stopGeometry();
		doc.removeEventListener("transitionend", motionEnded);
		doc.removeEventListener("css-change", layoutChanged);
		win.removeEventListener("resize", layoutChanged);
		win.visualViewport?.removeEventListener("resize", layoutChanged);
		win.visualViewport?.removeEventListener("scroll", layoutChanged);
		for (const rail of fitted) clearFit(rail);
	};
}

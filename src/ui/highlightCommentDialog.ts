import type { App } from "obsidian";
import { UnreaderModal } from "./modalSkin";

export function showHighlightComment(app: App, comment: string): void {
	if (!comment.trim()) return;
	const modal = new UnreaderModal(app);
	modal.titleEl.setText("批注");
	modal.contentEl.createDiv({ cls: "unreader-comment-body", text: comment });
	modal.open();
}

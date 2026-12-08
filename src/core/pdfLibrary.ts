import { TFile, type Vault } from "obsidian";
import { readAnnotations, writeAnnotations, type AnnotationFileData } from "./annotationStore";
import { BookIdentityStore } from "./bookIdentity";
import { pdfDigest } from "./pdfAnchors";

export interface PdfBook {
	file: TFile
	id: string
	version: string
	notePath: string
}

export function isPdfFile(file: unknown): file is TFile & { extension: `${"p" | "P"}${"d" | "D"}${"f" | "F"}` } {
	return file instanceof TFile && file.extension.toLowerCase() === "pdf";
}

export class PdfLibrary {
	private readonly opened = new WeakMap<TFile, { stamp: string; task: Promise<PdfBook> }>();
	private readonly writes = new Map<string, Promise<AnnotationFileData>>();

	constructor(private readonly vault: Vault, private readonly identity: () => BookIdentityStore) {}

	invalidate(file: TFile): void {
		this.opened.delete(file);
	}

	private stamp(file: TFile): string {
		return `${file.path}:${file.stat.mtime}:${file.stat.size}`;
	}

	open(file: TFile): Promise<PdfBook> {
		const stamp = this.stamp(file);
		const cached = this.opened.get(file);
		if (cached?.stamp === stamp) return cached.task;
		const task = this.resolve(file, stamp).catch(error => {
			if (this.opened.get(file)?.task === task) this.opened.delete(file);
			throw error;
		});
		this.opened.set(file, { stamp, task });
		return task;
	}

	private async resolve(file: TFile, stamp: string): Promise<PdfBook> {
		const store = this.identity();
		const bytes = await this.vault.readBinary(file);
		const version = await pdfDigest(bytes);
		if (stamp !== this.stamp(file) || this.vault.getFileByPath(file.path) !== file) throw new Error("PDF 已变化");
		await store.init();
		const permitsRecovery = !!store.getKnown(file.path) || !store.hasRecoverableFingerprint(version)
			|| await this.uniqueContent(file, version);
		const { record } = await store.resolve(file, undefined, version, permitsRecovery);
		if (store !== this.identity() || stamp !== this.stamp(file)) throw new Error("PDF 资料位置已变化");
		store.updateFingerprint(record, version);
		return { file, id: record.id, version, notePath: store.getNotePath(file.path) ?? record.notePath };
	}

	private async uniqueContent(file: TFile, version: string): Promise<boolean> {
		for (const candidate of this.vault.getFiles()) {
			if (candidate === file || !isPdfFile(candidate) || candidate.stat.size !== file.stat.size) continue;
			try {
				if (await pdfDigest(await this.vault.readBinary(candidate)) === version) return false;
			} catch {
				// 无法确认候选内容时按歧义处理。
				return false;
			}
		}
		return true;
	}

	async flush(): Promise<void> {
		await Promise.all(this.writes.values());
	}

	async locate(id: string): Promise<TFile | null> {
		const store = this.identity();
		await store.init();
		const record = store.getById(id);
		if (!record) return null;
		const live = record.aliases.map(path => this.vault.getFileByPath(path)).filter(isPdfFile);
		if (live.length > 0) return live.length === 1 ? live[0]! : null;
		const candidates: TFile[] = [];
		for (const file of this.vault.getFiles()) {
			if (!isPdfFile(file) || file.stat.size !== record.size || store.getKnown(file.path)) continue;
			const version = await pdfDigest(await this.vault.readBinary(file));
			if (version === record.fingerprint) candidates.push(file);
			if (candidates.length > 1) return null;
		}
		if (candidates.length !== 1) return null;
		const file = candidates[0]!;
		this.invalidate(file);
		return (await this.open(file)).id === id ? file : null;
	}

	read(book: PdfBook): Promise<AnnotationFileData> {
		return readAnnotations(this.vault, book.notePath, book.file.path).then(note => note.data);
	}

	edit(book: PdfBook, change: (data: AnnotationFileData) => void): Promise<AnnotationFileData> {
		const previous = this.writes.get(book.id);
		const next = (previous ?? Promise.resolve()).catch(() => undefined).then(async () => {
			const current = await this.open(book.file);
			if (current.id !== book.id || current.version !== book.version || current.notePath !== book.notePath) {
				throw new Error("PDF 或标注笔记已变化，请重新打开后再试。");
			}
			await this.identity().flush();
			const baseline = await readAnnotations(this.vault, book.notePath, book.file.path);
			change(baseline.data);
			await writeAnnotations(this.vault, book.notePath, book.file.path, baseline.data, baseline.exists ? baseline.raw : undefined, book.id);
			return this.read(book);
		});
		this.writes.set(book.id, next);
		void next.finally(() => {
			if (this.writes.get(book.id) === next) this.writes.delete(book.id);
		}).catch(() => undefined);
		return next;
	}
}

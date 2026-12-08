import { App, TFile, normalizePath } from "obsidian";
import { RESOURCES_FOLDER } from "./paths";

/** PDF 框选截图的图片仓库。
 *
 *  ## 为什么落在 `Data/Resources/Shots/`（2026-12-02）
 *
 *  - 截图是**标注的正文**，不是临时缓存：删掉图片，那条标注就只剩一句「截图 · 第 3 页」，
 *    所以它必须随库同步、跟着标注一起活 —— 放插件目录（真隐藏、不同步）会让换设备后
 *    标注集体变空。
 *  - 必须在 `Resources/` 之内而不是新开一个 `Data/Shots/`：数据目录迁移的范围是
 *    `DATA_SUBFOLDERS`（`paths.ts` 里那八个），另起目录会让「换资料文件夹」搬不走它，
 *    用户看到的就是标注里的图全丢。收到已有的 `Resources/` 下就自动被搬走。
 *  - **不能混进 `Resources/Images/`**：那个目录是外观面板「共享图片」的资源池，
 *    截图会以「可选背景图」的身份出现在下拉里，既污染列表也可能被用户误删。
 *
 *  文件名带书籍 ID 短码 + 标注 ID，天然唯一；被占时追加序号，绝不覆盖已有图片。 */
export function shotsFolder(): string {
	return normalizePath(`${RESOURCES_FOLDER}/Shots`);
}

export function isShotPath(path: string): boolean {
	return !!path && path.startsWith(`${shotsFolder()}/`);
}

/** 资源 URL（可直接塞进 `<img src>` / CSS `url()`）。文件不在了返回 null。 */
export function shotResourceUrl(app: App, path: string): string | null {
	if (!path) return null;
	const file = app.vault.getFileByPath(path);
	if (!(file instanceof TFile)) return null;
	try {
		return app.vault.getResourcePath(file);
	} catch {
		return null;
	}
}

function shortId(bookId: string): string {
	return (bookId.replace(/^book-/, "").replace(/[^a-z0-9]/gi, "").slice(0, 10) || "pdf").toLowerCase();
}

/** 把一张 PNG 落到 `Shots/`，返回库内相对路径。写盘失败直接抛错（调用方提示用户）。 */
export async function saveShotPng(app: App, bookId: string, annotationId: number, page: number, bytes: ArrayBuffer): Promise<string> {
	const folder = shotsFolder();
	if (!app.vault.getAbstractFileByPath(folder)) {
		try {
			await app.vault.createFolder(folder);
		} catch {
			// already exists
		}
	}
	const base = `shot-${shortId(bookId)}-p${page}-${annotationId}`;
	for (let index = 0; index < 50; index++) {
		const path = normalizePath(`${folder}/${base}${index ? `-${index + 1}` : ""}.png`);
		if (app.vault.getAbstractFileByPath(path)) continue;
		try {
			await app.vault.createBinary(path, bytes);
			return path;
		} catch (error) {
			// 并发下同名文件可能刚好被别人建出来：换一个序号再试，别把截图丢了。
			if (app.vault.getAbstractFileByPath(path)) continue;
			throw error;
		}
	}
	throw new Error("截图文件名冲突过多");
}

/** 删除标注时一并回收图片。只删 `Shots/` 里的文件 —— 绝不能因为一条脏数据把用户图片删掉。 */
export async function deleteShot(app: App, path: string): Promise<void> {
	if (!isShotPath(path)) return;
	const file = app.vault.getFileByPath(path);
	if (!(file instanceof TFile)) return;
	try {
		// 走 `FileManager.trashFile` 而不是 `Vault.delete`：尊重用户「删除进回收站」的偏好，
		// 误删了还能捞回来（这些图是标注正文，删错等于丢内容）。
		await app.fileManager.trashFile(file);
	} catch (error) {
		console.warn("[UNreader] 无法删除截图文件", error);
	}
}

/** UNagent 桥：检测旧版 AI 能力，并将选区交给新版 UNagent 聊天。
 *
 * 依赖方向单向（UNreader → UNagent）：全文工具沿用 `getAI()`，选区交接使用
 * `runReaderAiTask()`。两者能力分开检测，避免旧接口可用时误报全文工具不可用。
 * 检测实时进行、不缓存；**绝不读取 UNagent 的设置或 data.json**（安全边界，
 * `test:aitrans` 有源码不变量盯着）。 */
import type {
	UnagentAIApi,
	UnagentCompleteRequest,
	UnagentCompleteResult,
	UnagentDetection,
	UnagentUnavailableReason,
} from "../types";
import { getLang, t, type StrKey } from "./i18n";

/** 三态指引文案（入口点击时直接展示，告诉用户去哪里修）。
 *
 *  刻意做成**函数**而不是常量表：`reason`（`not-installed` / `no-method` /
 *  `not-configured`）是机器可读的契约，跨语言不变；但承载它的那句**人话**要跟
 *  界面语言走。做成常量表就只能在模块加载时定死语言，切换后拿不到新文案。 */
export function unagentGuidance(reason: UnagentUnavailableReason): string {
	const key = `guidance${reason.split("-").map(w => w.charAt(0).toUpperCase() + w.slice(1)).join("")}` as StrKey;
	return t(key);
}

interface UnagentPluginShape {
	getAI?: (...args: unknown[]) => unknown
	runReaderAiTask?: (request: { text: string; quickComposer: boolean; newConversation: false; signal?: AbortSignal }) => Promise<void>
	runPluginAiTask?: (request: {
		task: string
		args?: Record<string, unknown>
		quickComposer?: boolean
		newConversation?: boolean
		signal?: AbortSignal
	}) => Promise<void>
}

/** 选区 AI 按钮的类别：翻译是内置任务（提示词收在 UNbot 插件系统），
 *  其余是用户在 UNreader 里自写的工具（提示词随块载荷传过去）。 */
export type SelectionAiTask = { kind: "translate" } | { kind: "tool"; name?: string }

let selectionHandoffInFlight = false;

function getUnagentPlugin(host: unknown): UnagentPluginShape | undefined {
	const plugin = (host as { plugins?: { plugins?: { unagent?: unknown } } | null } | null | undefined)?.plugins?.plugins?.unagent;
	return plugin && typeof plugin === "object" ? plugin as UnagentPluginShape : undefined;
}

/** 只检查「选区交给聊天」所需的新接口；不影响全文工具使用的 getAI()。 */
export function hasUnagentSelectionHandoff(host: unknown): boolean {
	const plugin = getUnagentPlugin(host);
	return typeof plugin?.runReaderAiTask === "function" || typeof plugin?.runPluginAiTask === "function";
}

/** 选区入口和面板共用的说明，明确区分旧 getAI 与新交接接口。 */
export function unagentSelectionHandoffGuidance(host: unknown): string {
	const plugin = getUnagentPlugin(host);
	if (!plugin) return unagentGuidance("not-installed");
	if (typeof plugin.runReaderAiTask === "function" || typeof plugin.runPluginAiTask === "function") return "";
	if (typeof plugin.getAI !== "function") return unagentGuidance("no-method");
	if (detectUnagent(host).available) {
		return "全文工具仍可用。请更新 UNbot 后再处理选中文字。";
	}
	return "请更新 UNbot 并选择模型。";
}

/** 检测 UNagent 与可用模型。host 必传（生产调用方传 `this.app`，探针喂 fake）——
 *  故意不给默认值：core 层不摸全局，可测性靠参数注入。 */
export function detectUnagent(host: unknown): UnagentDetection {
	const plugins = (host as { plugins?: { plugins?: Record<string, unknown> } } | null | undefined)?.plugins?.plugins;
	const plugin = plugins?.unagent as UnagentPluginShape | undefined;
	if (!plugin || typeof plugin !== "object") return { available: false, reason: "not-installed" };
	if (typeof plugin.getAI !== "function") return { available: false, reason: "no-method" };
	try {
		const api = plugin.getAI() as UnagentAIApi | null | undefined;
		if (!api || typeof api.complete !== "function" || typeof api.describeModel !== "function") {
			return { available: false, reason: "not-configured" };
		}
		return { available: true, api };
	} catch {
		// getAI() 自己抛错也按「未配置」处理：检测层对任何形态都不得抛
		return { available: false, reason: "not-configured" };
	}
}

function selectionTranslationPrompt(): string {
	const language = getLang() === "en" ? "English" : "简体中文";
	return [
		`你是书内选区翻译引擎，把用户给出的文本翻译成${language}。`,
		"只输出译文正文：不要解释、不要前言结语、不要用引号包裹。",
		`若原文本身已是${language}，原样返回文本。`,
	].join("\n");
}

/** 选区翻译：M2 为单次调用（划词长度远小于单次上限；超限由 UNagent 抛错，
 *  message 已 friendlyMessage 化，直接展示即可），分块/缓存是 M3 的事。
 *  错误原样上抛 —— 由调用方决定展示位置（卡片 error 态 / Notice）。 */
export function translateViaUnagent(
	api: UnagentAIApi,
	text: string,
	options?: { signal?: AbortSignal; onChunk?: (delta: string) => void },
): Promise<UnagentCompleteResult> {
	const request: UnagentCompleteRequest = {
		system: selectionTranslationPrompt(),
		user: text,
		temperature: 0.2,
		onChunk: options?.onChunk,
		signal: options?.signal,
	};
	return api.complete(request);
}

function isTranslateInstruction(instruction: string): boolean {
	return /^翻译成.*只输出译文/.test(instruction.trim());
}

/** 只选择回答位置，旧设置也不能让 UNbot 新开对话。
 *  新版 UNbot 提供 `runPluginAiTask` 时只发一枚插件渲染块（提示词收在 UNbot 插件系统，
 *  气泡不再铺开长提示词）；旧版 UNbot 退回 `runReaderAiTask` 的长提示词正文。 */
export async function openUnagentSelectionChat(host: unknown, instruction: string, text: string, options?: { quickComposer?: boolean; signal?: AbortSignal; task?: SelectionAiTask }): Promise<boolean> {
	const plugin = getUnagentPlugin(host);
	if (!plugin) throw new Error(unagentGuidance("not-installed"));
	const pluginAiTask = plugin.runPluginAiTask;
	const readerAiTask = plugin.runReaderAiTask;
	if (typeof pluginAiTask !== "function" && typeof readerAiTask !== "function") throw new Error(unagentSelectionHandoffGuidance(host));
	if (options?.signal?.aborted) throw selectionHandoffAbortError();
	// 所有选区入口共用此锁：工具条连点、或多个入口同时触发，都只提交一次。
	// API 完成、失败或取消后释放，用户仍可再次运行。
	if (selectionHandoffInFlight) return false;
	selectionHandoffInFlight = true;
	try {
		if (typeof pluginAiTask === "function") {
			const task: SelectionAiTask = options?.task ??
				(isTranslateInstruction(instruction) ? { kind: "translate" } : { kind: "tool" });
			await pluginAiTask.call(plugin, {
				task: task.kind === "translate" ? "unreader.translate-selection" : "unreader.selection-tool",
				args: task.kind === "translate"
					? { text, lang: getLang() }
					: {
						instruction,
						text,
						lang: getLang(),
						...(task.kind === "tool" && task.name ? { name: task.name } : {}),
					},
				quickComposer: options?.quickComposer !== false,
				newConversation: false,
				signal: options?.signal,
			});
			return true;
		}
		if (typeof readerAiTask === "function") {
			await readerAiTask.call(plugin, {
				text: `${instruction}\n\n【UNreader 原文】\n${text}`,
				quickComposer: options?.quickComposer !== false,
				newConversation: false,
				signal: options?.signal,
			});
			return true;
		}
		throw new Error(unagentSelectionHandoffGuidance(host));
	} finally {
		selectionHandoffInFlight = false;
	}
}

function selectionHandoffAbortError(): Error {
	const error = new Error("选区交接已取消。");
	error.name = "AbortError";
	return error;
}

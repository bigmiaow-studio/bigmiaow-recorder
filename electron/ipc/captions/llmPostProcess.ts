export interface LlmBridgeConfig {
	baseUrl: string;
	apiKey: string;
	model: string;
	glossary?: string;
}

export interface PostProcessCaptionItem {
	id: string;
	text: string;
}

export interface PostProcessCaptionsRequest {
	mode: "proofread" | "translate";
	targetLanguage?: string;
	cues: PostProcessCaptionItem[];
	config: LlmBridgeConfig;
}

export interface PostProcessCaptionsResult {
	success: boolean;
	items?: PostProcessCaptionItem[];
	error?: string;
}

const DEFAULT_BATCH_SIZE = 40;
const CONTEXT_WINDOW = 2;
const REQUEST_TIMEOUT_MS = 120_000;

export function resolveChatCompletionsEndpoint(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, "");
	if (!trimmed) {
		throw new Error("请先填写 LLM Bridge Base URL（例如 https://bridge.bigmiaow.com/v1）。");
	}
	if (trimmed.endsWith("/chat/completions")) {
		return trimmed;
	}
	return `${trimmed}/chat/completions`;
}

function stripJsonCodeFence(raw: string): string {
	const trimmed = raw.trim();
	const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
	return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

export function parsePostProcessResponse(
	content: string,
	expectedIds: string[],
): PostProcessCaptionItem[] {
	const cleaned = stripJsonCodeFence(content);
	let parsed: unknown;
	try {
		parsed = JSON.parse(cleaned);
	} catch {
		throw new Error("LLM 返回内容不是有效的 JSON，请重试。");
	}

	const rawItems = Array.isArray(parsed)
		? parsed
		: parsed &&
				typeof parsed === "object" &&
				Array.isArray((parsed as { items?: unknown }).items)
			? (parsed as { items: unknown[] }).items
			: null;

	if (!rawItems) {
		throw new Error("LLM 返回 JSON 缺少 items 数组。");
	}

	const expectedSet = new Set(expectedIds);
	const byId = new Map<string, string>();
	for (const entry of rawItems) {
		if (!entry || typeof entry !== "object") continue;
		const id = (entry as { id?: unknown }).id;
		const text = (entry as { text?: unknown }).text;
		if (typeof id === "string" && typeof text === "string" && expectedSet.has(id)) {
			const trimmed = text.trim();
			if (trimmed) {
				byId.set(id, trimmed);
			}
		}
	}

	if (byId.size === 0) {
		throw new Error("LLM 未返回有效的字幕条目。");
	}

	return expectedIds.filter((id) => byId.has(id)).map((id) => ({ id, text: byId.get(id)! }));
}

function buildSystemPrompt(request: PostProcessCaptionsRequest): string {
	const glossaryLine = request.config.glossary?.trim()
		? `\n必须优先遵循以下专有名词/术语表：\n${request.config.glossary.trim()}`
		: "";

	if (request.mode === "translate") {
		const targetLabel =
			request.targetLanguage === "zh-CN"
				? "简体中文"
				: request.targetLanguage === "en"
					? "English"
					: request.targetLanguage || "English";
		return [
			`你是专业视频字幕翻译助手。请根据完整上下文，将目标字幕数组准确、自然地翻译为 ${targetLabel}。`,
			"要求：",
			"1. 表达简洁地道、符合字幕阅读习惯，前后术语与语气保持一致。",
			"2. 严格保留每条字幕的 id，不得合并、拆分、遗漏或新增条目。",
			'3. 只能返回纯 JSON 对象，格式严格为：{"items":[{"id":"...","text":"..."}]}，不要输出任何额外说明。',
			glossaryLine,
		]
			.filter(Boolean)
			.join("\n");
	}

	return [
		"你是专业中文/中英混排视频字幕校对助手。请根据完整上下文修正语音识别（ASR）字幕。",
		"要求：",
		"1. 修正同音错字、漏字/多字、专有名词拼写、标点符号，并将繁体字统一为简体中文。",
		"2. 保持原意和口语节奏，不要大幅改写或扩写句子。",
		"3. 严格保留每条字幕的 id 和分句边界，不得合并、拆分、遗漏或新增条目。",
		'4. 只能返回纯 JSON 对象，格式严格为：{"items":[{"id":"...","text":"..."}]}，不要输出任何额外说明。',
		glossaryLine,
	]
		.filter(Boolean)
		.join("\n");
}

function formatHttpError(status: number, bodyText: string): string {
	let detail = "";
	try {
		const parsed = JSON.parse(bodyText) as {
			error?: { message?: string; code?: string } | string;
			detail?: string;
		};
		if (typeof parsed.error === "string") detail = parsed.error;
		else if (typeof parsed.error?.message === "string") detail = parsed.error.message;
		else if (typeof parsed.detail === "string") detail = parsed.detail;
	} catch {
		detail = bodyText.slice(0, 200).trim();
	}

	if (status === 401) {
		return `LLM Bridge 鉴权失败（HTTP 401）：请检查 API Key 是否有效。${detail ? ` ${detail}` : ""}`;
	}
	if (status === 404 || status === 400) {
		return `LLM Bridge 请求或模型别名无效（HTTP ${status}）：${detail || "请检查 Base URL 与 Model 配置。"}`;
	}
	if (status === 503) {
		return `LLM Bridge 上游服务不可用（HTTP 503）：${detail || "请确认上游密钥与服务状态。"}`;
	}
	return `LLM Bridge 请求失败（HTTP ${status}）：${detail || "未知错误"}`;
}

export async function postProcessCaptions(
	request: PostProcessCaptionsRequest,
	fetchImpl: typeof fetch = fetch,
): Promise<PostProcessCaptionsResult> {
	try {
		const apiKey = request.config?.apiKey?.trim();
		if (!apiKey) {
			return {
				success: false,
				error: "请先在「模型与样式 → LLM Bridge 设置」中填写 API Key。",
			};
		}

		const model = request.config?.model?.trim();
		if (!model) {
			return {
				success: false,
				error: "请先填写 LLM 模型名称（例如 deepseek-v4.1-flash）。",
			};
		}

		const cues = request.cues.filter((cue) => cue.id && cue.text.trim());
		if (cues.length === 0) {
			return { success: false, error: "当前没有可处理的字幕。" };
		}

		const endpoint = resolveChatCompletionsEndpoint(request.config.baseUrl);
		const systemPrompt = buildSystemPrompt(request);
		const results: PostProcessCaptionItem[] = [];

		for (let start = 0; start < cues.length; start += DEFAULT_BATCH_SIZE) {
			const end = Math.min(cues.length, start + DEFAULT_BATCH_SIZE);
			const batch = cues.slice(start, end);
			const beforeContext = cues.slice(Math.max(0, start - CONTEXT_WINDOW), start);
			const afterContext = cues.slice(end, Math.min(cues.length, end + CONTEXT_WINDOW));

			const userPayload = {
				...(beforeContext.length > 0 ? { contextBefore: beforeContext } : {}),
				items: batch,
				...(afterContext.length > 0 ? { contextAfter: afterContext } : {}),
			};

			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
			let response: Response;
			try {
				response = await fetchImpl(endpoint, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${apiKey}`,
					},
					body: JSON.stringify({
						model,
						stream: false,
						temperature: 0.2,
						reasoning_effort: "low",
						messages: [
							{ role: "system", content: systemPrompt },
							{
								role: "user",
								content:
									"仅处理 items 中的字幕（contextBefore/contextAfter 仅作上下文参考，不要输出）。\n" +
									JSON.stringify(userPayload),
							},
						],
					}),
					signal: controller.signal,
				});
			} catch (error) {
				const message =
					error instanceof Error && error.name === "AbortError"
						? "LLM Bridge 请求超时，请稍后重试。"
						: `无法连接 LLM Bridge 服务（${endpoint}），请确认服务已启动。`;
				return { success: false, error: message };
			} finally {
				clearTimeout(timer);
			}

			if (!response.ok) {
				const bodyText = await response.text().catch(() => "");
				return { success: false, error: formatHttpError(response.status, bodyText) };
			}

			const payload = (await response.json()) as {
				choices?: Array<{ message?: { content?: string } }>;
			};
			const content = payload?.choices?.[0]?.message?.content;
			if (typeof content !== "string" || !content.trim()) {
				return { success: false, error: "LLM 返回为空响应。" };
			}

			const batchItems = parsePostProcessResponse(
				content,
				batch.map((item) => item.id),
			);
			results.push(...batchItems);
		}

		return { success: true, items: results };
	} catch (error) {
		return {
			success: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

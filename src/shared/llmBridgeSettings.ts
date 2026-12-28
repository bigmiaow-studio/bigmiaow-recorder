export const LLM_BRIDGE_SETTING_KEYS = {
	baseUrl: "recordly.captions.llmBridge.baseUrl",
	apiKey: "recordly.captions.llmBridge.apiKey",
	model: "recordly.captions.llmBridge.model",
	glossary: "recordly.captions.llmBridge.glossary",
} as const;

export const DEFAULT_LLM_BRIDGE_BASE_URL = "https://bridge.bigmiaow.com/v1";
export const DEFAULT_LLM_BRIDGE_MODEL = "deepseek-v4.1-flash";

export interface LlmBridgeClientConfig {
	baseUrl: string;
	apiKey: string;
	model: string;
	glossary: string;
}

export function loadLlmBridgeConfig(): LlmBridgeClientConfig {
	const get = typeof window !== "undefined" ? window.electronAPI?.getAppSetting : undefined;
	const baseUrl = get?.(LLM_BRIDGE_SETTING_KEYS.baseUrl);
	const apiKey = get?.(LLM_BRIDGE_SETTING_KEYS.apiKey);
	const model = get?.(LLM_BRIDGE_SETTING_KEYS.model);
	const glossary = get?.(LLM_BRIDGE_SETTING_KEYS.glossary);

	return {
		baseUrl:
			typeof baseUrl === "string" && baseUrl.trim() ? baseUrl : DEFAULT_LLM_BRIDGE_BASE_URL,
		apiKey: typeof apiKey === "string" ? apiKey : "",
		model: typeof model === "string" && model.trim() ? model : DEFAULT_LLM_BRIDGE_MODEL,
		glossary: typeof glossary === "string" ? glossary : "",
	};
}

export function saveLlmBridgeConfig(partial: Partial<LlmBridgeClientConfig>): void {
	const set = typeof window !== "undefined" ? window.electronAPI?.setAppSetting : undefined;
	if (!set) return;
	if (partial.baseUrl !== undefined) {
		set(LLM_BRIDGE_SETTING_KEYS.baseUrl, partial.baseUrl.trim());
	}
	if (partial.apiKey !== undefined) {
		set(LLM_BRIDGE_SETTING_KEYS.apiKey, partial.apiKey.trim());
	}
	if (partial.model !== undefined) {
		set(LLM_BRIDGE_SETTING_KEYS.model, partial.model.trim());
	}
	if (partial.glossary !== undefined) {
		set(LLM_BRIDGE_SETTING_KEYS.glossary, partial.glossary);
	}
}

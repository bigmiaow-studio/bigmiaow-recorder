import { describe, expect, it, vi } from "vitest";
import {
	parsePostProcessResponse,
	postProcessCaptions,
	resolveChatCompletionsEndpoint,
} from "./llmPostProcess";

describe("llmPostProcess", () => {
	it("normalizes base URL to chat/completions endpoint", () => {
		expect(resolveChatCompletionsEndpoint("http://127.0.0.1:8310/v1")).toBe(
			"http://127.0.0.1:8310/v1/chat/completions",
		);
		expect(resolveChatCompletionsEndpoint("http://127.0.0.1:8310/v1/")).toBe(
			"http://127.0.0.1:8310/v1/chat/completions",
		);
		expect(resolveChatCompletionsEndpoint("http://127.0.0.1:8310/v1/chat/completions")).toBe(
			"http://127.0.0.1:8310/v1/chat/completions",
		);
	});

	it("strips markdown json fences and validates expected IDs", () => {
		const raw =
			'```json\n{"items":[{"id":"c1","text":"你好！"},{"id":"unknown","text":"skip"},{"id":"c2","text":"世界。"}]}\n```';
		expect(parsePostProcessResponse(raw, ["c1", "c2"])).toEqual([
			{ id: "c1", text: "你好！" },
			{ id: "c2", text: "世界。" },
		]);
	});

	it("fails with clear message when apiKey is missing", async () => {
		const res = await postProcessCaptions({
			mode: "proofread",
			cues: [{ id: "c1", text: "测试" }],
			config: {
				baseUrl: "http://127.0.0.1:8310/v1",
				apiKey: "",
				model: "deepseek-v4.1-flash",
			},
		});
		expect(res.success).toBe(false);
		expect(res.error).toContain("API Key");
	});

	it("sends authenticated batch requests and parses translation output", async () => {
		const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				model: string;
				messages: Array<{ role: string; content: string }>;
			};
			expect(body.model).toBe("deepseek-v4.1-flash");
			const auth = (init?.headers as Record<string, string>)?.Authorization;
			expect(auth).toBe("Bearer test-key");
			const userJson = JSON.parse(
				body.messages[1].content.split("\n").slice(1).join("\n"),
			) as { items: Array<{ id: string; text: string }> };
			return new Response(
				JSON.stringify({
					choices: [
						{
							message: {
								content: JSON.stringify({
									items: userJson.items.map((item) => ({
										id: item.id,
										text: `EN:${item.id}`,
									})),
								}),
							},
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});

		const cues = Array.from({ length: 45 }, (_, i) => ({
			id: `c${i + 1}`,
			text: `句子 ${i + 1}`,
		}));
		const res = await postProcessCaptions(
			{
				mode: "translate",
				targetLanguage: "en",
				cues,
				config: {
					baseUrl: "http://127.0.0.1:8310/v1",
					apiKey: "test-key",
					model: "deepseek-v4.1-flash",
					glossary: "Recordly, BigMiaow",
				},
			},
			mockFetch as unknown as typeof fetch,
		);

		expect(mockFetch).toHaveBeenCalledTimes(2);
		expect(res.success).toBe(true);
		expect(res.items).toHaveLength(45);
		expect(res.items?.[0]).toEqual({ id: "c1", text: "EN:c1" });
		expect(res.items?.[44]).toEqual({ id: "c45", text: "EN:c45" });
	});

	it("surfaces actionable 401 and network errors", async () => {
		const authFail = vi.fn(
			async () => new Response('{"error":"invalid key"}', { status: 401 }),
		);
		const res401 = await postProcessCaptions(
			{
				mode: "proofread",
				cues: [{ id: "c1", text: "测试" }],
				config: {
					baseUrl: "http://127.0.0.1:8310/v1",
					apiKey: "bad-key",
					model: "deepseek-v4.1-flash",
				},
			},
			authFail as unknown as typeof fetch,
		);
		expect(res401.success).toBe(false);
		expect(res401.error).toContain("401");

		const netFail = vi.fn(async () => {
			throw new TypeError("fetch failed");
		});
		const resNet = await postProcessCaptions(
			{
				mode: "proofread",
				cues: [{ id: "c1", text: "测试" }],
				config: {
					baseUrl: "http://127.0.0.1:8310/v1",
					apiKey: "ok-key",
					model: "deepseek-v4.1-flash",
				},
			},
			netFail as unknown as typeof fetch,
		);
		expect(resNet.success).toBe(false);
		expect(resNet.error).toContain("无法连接");
	});
});

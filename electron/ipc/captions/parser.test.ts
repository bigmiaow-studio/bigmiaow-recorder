import { expect, it } from "vitest";
import { buildCaptionTextFromWords, parseWhisperJsonCues, parseWhisperJsonWords } from "./parser";

const timed = (text: string, from: number, to: number) => ({ text, offsets: { from, to } });
it("retains token-aligned word boundaries in Chinese without introducing spaces or times", () => {
	const words = parseWhisperJsonWords([
		timed("你", 0, 100),
		timed("好", 100, 180),
		timed("世界", 200, 500),
		timed("！", 0, 0),
	]);
	expect(words).toEqual([
		{ text: "你好", startMs: 0, endMs: 180 },
		{ text: "世界！", startMs: 200, endMs: 500 },
	]);
	expect(buildCaptionTextFromWords(words)).toBe("你好世界！");
});
it("preserves a model token containing multiple words rather than fabricating alignments", () => {
	const words = parseWhisperJsonWords([timed("你好世界", 50, 600)]);
	expect(words).toEqual([{ text: "你好世界", startMs: 50, endMs: 600 }]);
});
it("handles Japanese token boundaries and mixed Latin text without adding whitespace", () => {
	const words = parseWhisperJsonWords([
		timed("私", 0, 100),
		timed("は", 100, 200),
		timed("東京", 200, 500),
		timed("です", 500, 700),
	]);
	expect(words.map((word) => word.text)).toEqual(["私", "は", "東京", "です"]);
	expect(buildCaptionTextFromWords(words)).toBe("私は東京です");
	expect(words.map((word) => word.startMs)).toEqual([0, 100, 200, 500]);
});
it("keeps English subwords, punctuation and real spaces unchanged", () => {
	const words = parseWhisperJsonWords([
		timed("[_BEG_]", 0, 0),
		timed("Hel", 0, 120),
		timed("lo", 120, 220),
		timed(",", 0, 0),
		timed(" world", 250, 600),
		timed("!", 0, 0),
	]);
	expect(words).toEqual([
		{ text: "Hello,", startMs: 0, endMs: 220 },
		{ text: "world!", startMs: 250, endMs: 600, leadingSpace: true },
	]);
});

it("reassembles split UTF-8 byte-level BPE tokens from raw Whisper JSON buffers", () => {
	const token = (rawBytes: Buffer | string, from: number, to: number) =>
		Buffer.concat([
			Buffer.from('{"text":"', "utf8"),
			Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes, "utf8"),
			Buffer.from(`","offsets":{"from":${from},"to":${to}}}`, "utf8"),
		]);
	// Real byte splits observed in ggml-large-v3-turbo-q8_0.bin:
	// 喵 = e5 96 b5, 质 = e8 b4 a8, 疑 = e7 96 91, 术 = e6 9c af, 序 = e5 ba 8f, 员 = e5 91 98
	const rawTokens = [
		token("[_BEG_]", 0, 0),
		token("大家好", 540, 4240),
		token(",", 4270, 4320),
		token("这里是", 4320, 4710),
		token("大", 4710, 4840),
		token(Buffer.from("e596", "hex"), 4840, 4920),
		token(Buffer.from("b5", "hex"), 4920, 5000),
		token(",", 5000, 5150),
		token("被", 7180, 7350),
		token(Buffer.from("e8b4", "hex"), 7360, 7480),
		token(Buffer.from("a8", "hex"), 7480, 7540),
		token(Buffer.from("e796", "hex"), 7540, 7580),
		token(Buffer.from("91", "hex"), 7680, 7720),
		token("技", 7720, 7900),
		token(Buffer.from("e69c", "hex"), 7900, 8020),
		token(Buffer.from("af", "hex"), 8020, 8080),
		token("程", 8620, 8720),
		token(Buffer.from("e5ba", "hex"), 8770, 8910),
		token(Buffer.from("8f", "hex"), 8910, 8980),
		token(Buffer.from("e591", "hex"), 8980, 9100),
		token(Buffer.from("98", "hex"), 9100, 9210),
		token("。", 9220, 9220),
		token("[_TT_461]", 9220, 9220),
	];
	const rawJson = Buffer.concat([
		Buffer.from(
			'{"transcription":[{"offsets":{"from":0,"to":9220},"text":"大家好,这里是大喵,被质疑技术程序员。","tokens":[',
			"utf8",
		),
		...rawTokens.flatMap((buf, idx) => (idx > 0 ? [Buffer.from(",", "utf8"), buf] : [buf])),
		Buffer.from("]}]}", "utf8"),
	]);

	const cues = parseWhisperJsonCues(rawJson);
	expect(cues).toHaveLength(1);
	expect(cues[0].text).toBe("大家好,这里是大喵,被质疑技术程序员。");
	expect(cues[0].text).not.toContain("\uFFFD");
	expect(cues[0].words?.every((word) => !word.leadingSpace)).toBe(true);
	const miaoWord = cues[0].words?.find((word) => word.text.includes("喵"));
	expect(miaoWord).toBeDefined();
	expect(miaoWord?.startMs).toBeLessThanOrEqual(4840);
	expect(miaoWord?.endMs).toBe(5000);
});

it("falls back to clean segment text when pre-decoded string tokens contain replacement characters", () => {
	const json = JSON.stringify({
		transcription: [
			{
				offsets: { from: 0, to: 5000 },
				text: "这里是大喵。",
				tokens: [
					{ text: "这里是", offsets: { from: 0, to: 2000 } },
					{ text: "大", offsets: { from: 2000, to: 3000 } },
					{ text: "\uFFFD\uFFFD", offsets: { from: 3000, to: 4500 } },
					{ text: "。", offsets: { from: 4500, to: 5000 } },
				],
			},
		],
	});
	const cues = parseWhisperJsonCues(json);
	expect(cues).toEqual([{ id: "caption-1", startMs: 0, endMs: 5000, text: "这里是大喵。" }]);
});

it("keeps timestamps strictly monotonic for mixed tokens with complete prefix and trailing split bytes", () => {
	const makeToken = (rawBytes: Buffer, from: number, to: number) =>
		Buffer.concat([
			Buffer.from('{"text":"', "utf8"),
			rawBytes,
			Buffer.from(`","offsets":{"from":${from},"to":${to}}}`, "utf8"),
		]);
	const rawJson = Buffer.concat([
		Buffer.from(
			'{"transcription":[{"offsets":{"from":1000,"to":3000},"text":"你好喵世界","tokens":[',
			"utf8",
		),
		makeToken(
			Buffer.concat([Buffer.from("你好", "utf8"), Buffer.from("e596", "hex")]),
			1000,
			2000,
		),
		Buffer.from(",", "utf8"),
		makeToken(
			Buffer.concat([Buffer.from("b5", "hex"), Buffer.from("世界", "utf8")]),
			2000,
			3000,
		),
		Buffer.from("]}]}", "utf8"),
	]);

	const cues = parseWhisperJsonCues(rawJson);
	expect(cues).toHaveLength(1);
	expect(cues[0].text).toBe("你好喵世界");
	expect(cues[0].words).toEqual([
		{ text: "你好", startMs: 1000, endMs: 2000 },
		{ text: "喵世界", startMs: 2000, endMs: 3000 },
	]);
});

it("reassembles 2-byte and 4-byte UTF-8 sequences split across tokens", () => {
	const makeToken = (rawBytes: Buffer, from: number, to: number) =>
		Buffer.concat([
			Buffer.from('{"text":"', "utf8"),
			rawBytes,
			Buffer.from(`","offsets":{"from":${from},"to":${to}}}`, "utf8"),
		]);
	// é = c3 a9, 😀 = f0 9f 98 80
	const rawJson = Buffer.concat([
		Buffer.from(
			'{"transcription":[{"offsets":{"from":0,"to":1200},"text":"café 😀","tokens":[',
			"utf8",
		),
		makeToken(Buffer.concat([Buffer.from("caf", "utf8"), Buffer.from("c3", "hex")]), 0, 200),
		Buffer.from(",", "utf8"),
		makeToken(Buffer.from("a9", "hex"), 200, 400),
		Buffer.from(",", "utf8"),
		makeToken(Buffer.from(" ", "utf8"), 400, 500),
		Buffer.from(",", "utf8"),
		makeToken(Buffer.from("f09f", "hex"), 500, 800),
		Buffer.from(",", "utf8"),
		makeToken(Buffer.from("9880", "hex"), 800, 1200),
		Buffer.from("]}]}", "utf8"),
	]);

	const cues = parseWhisperJsonCues(rawJson);
	expect(cues).toHaveLength(1);
	expect(cues[0].text).toBe("café 😀");
	expect(cues[0].words).toEqual([
		{ text: "café", startMs: 0, endMs: 400 },
		{ text: "😀", startMs: 500, endMs: 1200, leadingSpace: true },
	]);
});

it("flushes malformed bytes and falls back cleanly to segment text when special tokens interrupt split bytes", () => {
	const makeToken = (rawBytes: Buffer | string, from: number, to: number) =>
		Buffer.concat([
			Buffer.from('{"text":"', "utf8"),
			Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes, "utf8"),
			Buffer.from(`","offsets":{"from":${from},"to":${to}}}`, "utf8"),
		]);

	const malformedJson = Buffer.concat([
		Buffer.from(
			'{"transcription":[{"offsets":{"from":0,"to":2000},"text":"你好","tokens":[',
			"utf8",
		),
		makeToken(Buffer.from("80c0ff", "hex"), 0, 500),
		Buffer.from(",", "utf8"),
		makeToken(Buffer.from("e080", "hex"), 500, 900),
		Buffer.from(",", "utf8"),
		makeToken("好", 900, 2000),
		Buffer.from("]}]}", "utf8"),
	]);
	const malformedCues = parseWhisperJsonCues(malformedJson);
	expect(malformedCues).toEqual([{ id: "caption-1", startMs: 0, endMs: 2000, text: "你好" }]);

	const interruptedJson = Buffer.concat([
		Buffer.from(
			'{"transcription":[{"offsets":{"from":0,"to":2000},"text":"大喵","tokens":[',
			"utf8",
		),
		makeToken("大", 0, 1000),
		Buffer.from(",", "utf8"),
		makeToken(Buffer.from("e596", "hex"), 1000, 1800),
		Buffer.from(",", "utf8"),
		makeToken("[_TT_100]", 2000, 2000),
		Buffer.from("]}]}", "utf8"),
	]);
	const interruptedCues = parseWhisperJsonCues(interruptedJson);
	expect(interruptedCues).toEqual([{ id: "caption-1", startMs: 0, endMs: 2000, text: "大喵" }]);
});

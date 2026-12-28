import { describe, expect, it } from "vitest";
import { alignEditedTextToWords, tokenizeCaptionText } from "./captionWordAlignment";
import type { CaptionCueWord } from "./types";

describe("captionWordAlignment", () => {
	it("tokenizes English with leadingSpace flags", () => {
		expect(tokenizeCaptionText("Hello world, test.")).toEqual([
			{ text: "Hello", leadingSpace: false },
			{ text: "world,", leadingSpace: true },
			{ text: "test.", leadingSpace: true },
		]);
	});

	it("tokenizes Chinese without spaces and attaches punctuation", () => {
		const tokens = tokenizeCaptionText("大家好，今天测试一下。");
		expect(tokens.map((t) => t.text).join("")).toBe("大家好，今天测试一下。");
		expect(tokens.length).toBeGreaterThanOrEqual(2);
		expect(tokens.every((t) => !/^[，。]$/.test(t.text))).toBe(true);
	});

	it("preserves exact word timings on punctuation and casing edits", () => {
		const oldWords: CaptionCueWord[] = [
			{ text: "hello", startMs: 100, endMs: 400 },
			{ text: "world", startMs: 700, endMs: 1000, leadingSpace: true },
		];
		const aligned = alignEditedTextToWords(oldWords, "Hello, world!", 100, 1000);
		expect(aligned).toEqual([
			{ text: "Hello,", startMs: 100, endMs: 400 },
			{ text: "world!", startMs: 700, endMs: 1000, leadingSpace: true },
		]);
	});

	it("preserves anchor timings when fixing a Chinese homophone typo", () => {
		const oldWords: CaptionCueWord[] = [
			{ text: "今天", startMs: 1000, endMs: 1300 },
			{ text: "演示", startMs: 1300, endMs: 1700 },
			{ text: "一个", startMs: 1700, endMs: 1950 },
			{ text: "鹿瓶", startMs: 1950, endMs: 2400 },
			{ text: "工具", startMs: 2400, endMs: 2900 },
		];
		const aligned = alignEditedTextToWords(oldWords, "今天演示一个录屏工具。", 1000, 2900);
		expect(aligned.map((w) => w.text).join("")).toBe("今天演示一个录屏工具。");
		const start = aligned[0];
		const end = aligned[aligned.length - 1];
		expect(start.startMs).toBe(1000);
		expect(end.endMs).toBe(2900);
		for (let i = 1; i < aligned.length; i += 1) {
			expect(aligned[i].startMs).toBeGreaterThanOrEqual(aligned[i - 1].endMs);
			expect(aligned[i].endMs).toBeGreaterThan(aligned[i].startMs);
		}
	});

	it("interpolates inserted words between anchors without breaking monotonicity", () => {
		const oldWords: CaptionCueWord[] = [
			{ text: "I", startMs: 0, endMs: 150 },
			{ text: "like", startMs: 200, endMs: 450, leadingSpace: true },
			{ text: "cats", startMs: 800, endMs: 1200, leadingSpace: true },
		];
		const aligned = alignEditedTextToWords(oldWords, "I really really like cats", 0, 1200);
		expect(aligned).toHaveLength(5);
		expect(aligned[0]).toMatchObject({ text: "I", startMs: 0, endMs: 150 });
		expect(aligned[3]).toMatchObject({ text: "like", startMs: 200, endMs: 450 });
		expect(aligned[4]).toMatchObject({ text: "cats", startMs: 800, endMs: 1200 });
		for (let i = 1; i < aligned.length; i += 1) {
			expect(aligned[i].startMs).toBeGreaterThanOrEqual(aligned[i - 1].endMs);
		}
	});

	it("handles cues with no prior word timings", () => {
		const aligned = alignEditedTextToWords([], "One two three", 1000, 1900);
		expect(aligned).toHaveLength(3);
		expect(aligned[0].startMs).toBe(1000);
		expect(aligned[2].endMs).toBe(1900);
	});
});

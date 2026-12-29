import { describe, expect, it } from "vitest";

import {
	type CaptionEditTarget,
	editCueTextPreservingWords,
	normalizeCaptionEditText,
	updateCaptionCuesForEditedTarget,
} from "./captionEditing";
import { buildActiveCaptionLayout } from "./captionLayout";
import { type CaptionCue, DEFAULT_AUTO_CAPTION_SETTINGS as DEFAULT_SETTINGS } from "./types";

const LEGACY_CAPTION_SETTINGS = { ...DEFAULT_SETTINGS, style: "classic" as const };

const visibleTarget: CaptionEditTarget = {
	id: "visible-page",
	startMs: 1_000,
	endMs: 2_400,
	text: "Hello Hello 你们好啊",
	words: [
		{
			cueId: "a",
			cueWordIndex: 0,
			startMs: 1_000,
			endMs: 1_500,
			text: "Hello",
			leadingSpace: false,
		},
		{
			cueId: "a",
			cueWordIndex: 1,
			startMs: 1_500,
			endMs: 2_000,
			text: "Hello",
			leadingSpace: true,
		},
		{
			cueId: "b",
			cueWordIndex: 0,
			startMs: 2_000,
			endMs: 2_400,
			text: "你们好啊",
			leadingSpace: true,
		},
	],
};

describe("captionEditing", () => {
	it("normalizes edited caption text", () => {
		expect(normalizeCaptionEditText("  hello \n edited\tcaption  ")).toBe(
			"hello edited caption",
		);
		expect(normalizeCaptionEditText(" \n\t ")).toBe("");
	});

	it("keeps text-only captions text-only after editing", () => {
		const updated = updateCaptionCuesForEditedTarget(
			[
				{ id: "a", startMs: 1_000, endMs: 2_000, text: "Hello Hello" },
				{ id: "b", startMs: 2_000, endMs: 3_000, text: "你们好啊 这个是我的屏幕" },
			],
			visibleTarget,
			"Hi 大家好",
		);

		expect(updated.map((caption) => caption.text)).toEqual(["Hi", "大家好 这个是我的屏幕"]);
		expect(updated.every((caption) => caption.words === undefined)).toBe(true);

		const layout = buildActiveCaptionLayout({
			cues: updated,
			timeMs: 1_500,
			settings: LEGACY_CAPTION_SETTINGS,
			maxWidthPx: 500,
			measureText: (text) => text.length * 10,
		});
		expect(layout?.hasWordTimings).toBe(false);
	});

	it("preserves cue bounds and drops word timings only where the edited word count changes", () => {
		const cues: CaptionCue[] = [
			{
				id: "a",
				startMs: 1_000,
				endMs: 2_000,
				text: "Hello Hello",
				words: [
					{ text: "Hello", startMs: 1_000, endMs: 1_500 },
					{ text: "Hello", startMs: 1_500, endMs: 2_000, leadingSpace: true },
				],
			},
			{
				id: "b",
				startMs: 2_000,
				endMs: 3_000,
				text: "你们好啊 这个是我的屏幕",
				words: [
					{ text: "你们好啊", startMs: 2_000, endMs: 2_400 },
					{ text: "这个是我的屏幕", startMs: 2_400, endMs: 3_000, leadingSpace: true },
				],
			},
		];

		const updated = updateCaptionCuesForEditedTarget(cues, visibleTarget, "Hi 大家好");

		expect(updated.map((caption) => [caption.id, caption.startMs, caption.endMs])).toEqual([
			["a", 1_000, 2_000],
			["b", 2_000, 3_000],
		]);
		expect(updated[0].words).toBeUndefined();
		expect(updated[1].words).toEqual([
			{ text: "大家好", startMs: 2_000, endMs: 2_400 },
			{ text: "这个是我的屏幕", startMs: 2_400, endMs: 3_000, leadingSpace: true },
		]);
	});

	it("preserves acoustic pauses and uneven word durations for same-count replacements", () => {
		const cue: CaptionCue = {
			id: "timed",
			startMs: 0,
			endMs: 1000,
			text: "hello world",
			words: [
				{ text: "hello", startMs: 0, endMs: 120 },
				{ text: "world", startMs: 700, endMs: 1000, leadingSpace: true },
			],
		};
		const layout = buildActiveCaptionLayout({
			cues: [cue],
			timeMs: 100,
			settings: LEGACY_CAPTION_SETTINGS,
			maxWidthPx: 500,
			measureText: (text) => text.length * 10,
		});
		const cues = [cue];
		if (!layout) throw new Error("Expected visible caption");
		expect(updateCaptionCuesForEditedTarget(cues, layout.editTarget, " hello  world ")).toBe(
			cues,
		);
		const updated = updateCaptionCuesForEditedTarget(cues, layout.editTarget, "Hello everyone");
		expect(updated[0].words).toEqual([
			{ text: "Hello", startMs: 0, endMs: 120 },
			{ text: "everyone", startMs: 700, endMs: 1000, leadingSpace: true },
		]);
	});

	it("does not invent word timing when a partial-page edit changes word count", () => {
		const cue: CaptionCue = {
			id: "timed",
			startMs: 0,
			endMs: 1000,
			text: "one two three",
			words: [
				{ text: "one", startMs: 0, endMs: 150 },
				{ text: "two", startMs: 500, endMs: 700, leadingSpace: true },
				{ text: "three", startMs: 800, endMs: 1000, leadingSpace: true },
			],
		};
		const target: CaptionEditTarget = {
			id: "partial",
			startMs: 500,
			endMs: 700,
			text: "two",
			words: [
				{
					cueId: cue.id,
					cueWordIndex: 1,
					text: "two",
					startMs: 500,
					endMs: 700,
					leadingSpace: true,
				},
			],
		};
		const updated = updateCaptionCuesForEditedTarget([cue], target, "second word");
		expect(updated[0].text).toBe("one second word three");
		expect(updated[0].words).toBeUndefined();
		const layout = buildActiveCaptionLayout({
			cues: updated,
			timeMs: 550,
			settings: LEGACY_CAPTION_SETTINGS,
			maxWidthPx: 500,
			measureText: (text) => text.length * 10,
		});
		expect(layout?.hasWordTimings).toBe(false);
	});

	it("does not update captions when edited text is blank", () => {
		const cues: CaptionCue[] = [{ id: "a", startMs: 1_000, endMs: 2_000, text: "Hello Hello" }];

		expect(updateCaptionCuesForEditedTarget(cues, visibleTarget, " \n\t ")).toBe(cues);
	});

	it("keeps sound-effect style captions editable when word entries are blank", () => {
		const cues: CaptionCue[] = [
			{
				id: "sound-effect",
				startMs: 1_000,
				endMs: 2_000,
				text: "clears throat",
				words: [{ text: "", startMs: 1_000, endMs: 2_000 }],
			},
		];

		const layout = buildActiveCaptionLayout({
			cues,
			timeMs: 1_500,
			settings: LEGACY_CAPTION_SETTINGS,
			maxWidthPx: 500,
			measureText: (text) => text.length * 10,
		});

		expect(layout?.editTarget.text).toBe("clears throat");

		const updated = updateCaptionCuesForEditedTarget(cues, layout!.editTarget, "coughs");

		expect(updated[0].text).toBe("coughs");
		expect(updated[0].words).toBeUndefined();
	});

	it("preserves source and never synthesizes words for manual or imported cues", () => {
		for (const source of ["manual", "imported"] as const) {
			const cue: CaptionCue = {
				id: `cue-${source}`,
				source,
				startMs: 1_000,
				endMs: 3_000,
				text: "Original note",
			};
			const updated = editCueTextPreservingWords([cue], cue.id, "Edited note");
			expect(updated[0].source).toBe(source);
			expect(updated[0].text).toBe("Edited note");
			expect(updated[0].words).toBeUndefined();
		}

		const asrCue: CaptionCue = {
			id: "cue-asr",
			source: "asr",
			startMs: 0,
			endMs: 2_000,
			text: "hello world",
			words: [
				{ text: "hello", startMs: 0, endMs: 900 },
				{ text: "world", startMs: 900, endMs: 2_000, leadingSpace: true },
			],
		};
		const updatedAsr = editCueTextPreservingWords([asrCue], asrCue.id, "hello everyone");
		expect(updatedAsr[0].source).toBe("asr");
		expect(updatedAsr[0].words).toBeDefined();
		expect(updatedAsr[0].words?.[0].startMs).toBe(0);
	});

	it("never synthesizes words for ASR cues missing real words or on translated tracks", () => {
		const srtOnlyAsr: CaptionCue = {
			id: "cue-asr-no-words",
			source: "asr",
			startMs: 0,
			endMs: 2_000,
			text: "hello world",
		};
		const updatedSrt = editCueTextPreservingWords([srtOnlyAsr], srtOnlyAsr.id, "hello there");
		expect(updatedSrt[0].source).toBe("asr");
		expect(updatedSrt[0].text).toBe("hello there");
		expect(updatedSrt[0].words).toBeUndefined();

		const blankWordsAsr: CaptionCue = {
			id: "cue-asr-blank-words",
			source: "asr",
			startMs: 0,
			endMs: 2_000,
			text: "hello world",
			words: [{ text: "   ", startMs: 0, endMs: 2_000 }],
		};
		const updatedBlank = editCueTextPreservingWords(
			[blankWordsAsr],
			blankWordsAsr.id,
			"hello there",
		);
		expect(updatedBlank[0].words).toBeUndefined();

		for (const badWords of [
			[{ text: "hello", startMs: Number.NaN, endMs: 1_000 }],
			[{ text: "hello", startMs: 1_000, endMs: 1_000 }],
			[{ text: "hello", startMs: 2_000, endMs: 1_500 }],
		]) {
			const invalidAsr: CaptionCue = {
				id: "cue-asr-invalid-words",
				source: "asr",
				startMs: 0,
				endMs: 2_000,
				text: "hello world",
				words: badWords,
			};
			const updatedInvalid = editCueTextPreservingWords(
				[invalidAsr],
				invalidAsr.id,
				"hello there",
			);
			expect(updatedInvalid[0].source).toBe("asr");
			expect(updatedInvalid[0].words).toBeUndefined();
		}

		const translatedAsr: CaptionCue = {
			id: "cue-asr-translated",
			source: "asr",
			language: "en",
			startMs: 0,
			endMs: 2_000,
			text: "hello world",
			alternates: [
				{
					language: "original",
					text: "你好世界",
					words: [
						{ text: "你好", startMs: 0, endMs: 1_000 },
						{ text: "世界", startMs: 1_000, endMs: 2_000 },
					],
				},
			],
		};
		const updatedTranslated = editCueTextPreservingWords(
			[translatedAsr],
			translatedAsr.id,
			"hello everyone",
		);
		expect(updatedTranslated[0].source).toBe("asr");
		expect(updatedTranslated[0].language).toBe("en");
		expect(updatedTranslated[0].words).toBeUndefined();
		expect(updatedTranslated[0].alternates?.[0].words).toEqual(
			translatedAsr.alternates?.[0].words,
		);
	});

	it("preserves explicit cue source in updateCaptionCuesForEditedTarget", () => {
		const importedCue: CaptionCue = {
			id: "a",
			source: "imported",
			startMs: 1_000,
			endMs: 2_000,
			text: "Hello Hello",
			words: [
				{ text: "Hello", startMs: 1_000, endMs: 1_500 },
				{ text: "Hello", startMs: 1_500, endMs: 2_000, leadingSpace: true },
			],
		};
		const wordlessAsrCue: CaptionCue = {
			id: "b",
			source: "asr",
			startMs: 2_000,
			endMs: 3_000,
			text: "你们好啊 这个是我的屏幕",
		};
		const updated = updateCaptionCuesForEditedTarget(
			[importedCue, wordlessAsrCue],
			visibleTarget,
			"Hi 大家好",
		);
		expect(updated[0].source).toBe("imported");
		expect(updated[1].source).toBe("asr");
		expect(updated[1].words).toBeUndefined();
	});

	it("drops words instead of synthesizing uniform timestamps on zero-anchor edits or DP overflow", () => {
		const asrCue: CaptionCue = {
			id: "cue-asr-rewrite",
			source: "asr",
			startMs: 0,
			endMs: 4_000,
			text: "hello world",
			words: [
				{ text: "hello", startMs: 0, endMs: 1_500 },
				{ text: "world", startMs: 1_500, endMs: 4_000, leadingSpace: true },
			],
		};
		const rewritten = editCueTextPreservingWords([asrCue], asrCue.id, "one two three four");
		expect(rewritten[0].source).toBe("asr");
		expect(rewritten[0].text).toBe("one two three four");
		expect(rewritten[0].words).toBeUndefined();

		const hugeWords = Array.from({ length: 501 }, (_, i) => ({
			text: `w${i}`,
			startMs: i * 10,
			endMs: i * 10 + 10,
			...(i > 0 ? { leadingSpace: true } : {}),
		}));
		const hugeCue: CaptionCue = {
			id: "cue-huge",
			source: "asr",
			startMs: 0,
			endMs: 5_010,
			text: hugeWords.map((w) => w.text).join(" "),
			words: hugeWords,
		};
		const hugeEdited = editCueTextPreservingWords(
			[hugeCue],
			hugeCue.id,
			[...hugeWords.map((w) => w.text), "extra"].join(" "),
		);
		expect(hugeEdited[0].source).toBe("asr");
		expect(hugeEdited[0].words).toBeUndefined();
	});
});

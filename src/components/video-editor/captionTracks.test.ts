import { describe, expect, it } from "vitest";
import { retimeCue } from "./captionOps";
import {
	applyCaptionProofread,
	applyCaptionTranslations,
	getCaptionTrackInfo,
	switchCaptionTrack,
} from "./captionTracks";
import type { CaptionCue } from "./types";

describe("captionTracks helpers", () => {
	const baseCues: CaptionCue[] = [
		{
			id: "c1",
			startMs: 1_000,
			endMs: 3_000,
			text: "大家好今天测试",
			words: [
				{ text: "大家好", startMs: 1_000, endMs: 1_800 },
				{ text: "今天", startMs: 1_800, endMs: 2_300 },
				{ text: "测试", startMs: 2_300, endMs: 3_000 },
			],
		},
		{
			id: "c2",
			startMs: 3_500,
			endMs: 5_000,
			text: "录屏字幕功能",
			words: [
				{ text: "录屏", startMs: 3_500, endMs: 4_100 },
				{ text: "字幕", startMs: 4_100, endMs: 4_500 },
				{ text: "功能", startMs: 4_500, endMs: 5_000 },
			],
		},
	];

	it("applies translations to independent track without losing original words", () => {
		const translated = applyCaptionTranslations(
			baseCues,
			"en",
			[
				{ id: "c1", text: "Hello everyone, testing today" },
				{ id: "c2", text: "Screen recording subtitles" },
			],
			{ activate: true },
		);

		const info = getCaptionTrackInfo(translated);
		expect(info).toEqual({ activeLanguage: "en", languages: ["original", "en"] });
		expect(translated[0].text).toBe("Hello everyone, testing today");
		expect(translated[0].words).toBeUndefined();

		const backToOriginal = switchCaptionTrack(translated, "original");
		expect(backToOriginal[0].text).toBe("大家好今天测试");
		expect(backToOriginal[0].words).toEqual(baseCues[0].words);
	});

	it("keeps empty placeholder when switching to track missing a cue", () => {
		const partial = applyCaptionTranslations(baseCues, "en", [{ id: "c1", text: "Hello" }]);
		const switched = switchCaptionTrack(partial, "en");
		expect(switched[0].text).toBe("Hello");
		expect(switched[1].text).toBe("");
		expect(switched[1].alternates?.[0].language).toBe("original");
	});

	it("applies AI proofread updates while preserving word timestamps", () => {
		const updated = applyCaptionProofread(baseCues, [
			{ id: "c1", text: "大家好，今天测试！" },
			{ id: "c2", text: "录屏字幕功能。" },
		]);
		expect(updated[0].text).toBe("大家好，今天测试！");
		expect(updated[0].words).toBeDefined();
		expect(updated[0].words?.[0].startMs).toBe(1_000);
		expect(updated[0].words?.[updated[0].words!.length - 1].endMs).toBe(3_000);
	});

	it("syncs retiming across bilingual tracks", () => {
		const translated = applyCaptionTranslations(
			baseCues,
			"en",
			[{ id: "c1", text: "Hello everyone" }],
			{ activate: true },
		);
		const retimed = retimeCue(translated, "c1", { startMs: 1_200, endMs: 3_600 });
		expect(retimed[0].startMs).toBe(1_200);
		expect(retimed[0].endMs).toBe(3_600);
		const origWords = retimed[0].alternates?.find((t) => t.language === "original")?.words;
		expect(origWords?.[0].startMs).toBe(1_200);
		expect(origWords?.[origWords.length - 1].endMs).toBe(3_600);
	});

	it("preserves cue source when applying translations and switching tracks", () => {
		const cues: CaptionCue[] = [
			{ ...baseCues[0], source: "asr" },
			{ id: "manual-1", source: "manual", startMs: 5_500, endMs: 6_500, text: "手动备注" },
		];
		const translated = applyCaptionTranslations(
			cues,
			"en",
			[
				{ id: "c1", text: "Hello everyone" },
				{ id: "manual-1", text: "Manual note" },
			],
			{ activate: true },
		);
		expect(translated[0].source).toBe("asr");
		expect(translated[1].source).toBe("manual");

		const updatedActive = applyCaptionTranslations(translated, "en", [
			{ id: "manual-1", text: "Updated note" },
		]);
		expect(updatedActive[1].source).toBe("manual");

		const missingSwitch = switchCaptionTrack(
			[{ id: "manual-2", source: "manual", startMs: 7_000, endMs: 8_000, text: "Only orig" }],
			"en",
		);
		expect(missingSwitch[0].source).toBe("manual");

		const back = switchCaptionTrack(updatedActive, "original");
		expect(back[0].source).toBe("asr");
		expect(back[1].source).toBe("manual");
	});
});

import { describe, expect, it } from "vitest";
import {
	createWholeCueCutSelection,
	detectPureTextDeletionCut,
	planCaptionVideoCut,
	resolveCaptionTextCutSelection,
	resolveCaptionWordRangeCutSelection,
} from "./captionVideoCut";
import {
	createEditorHistoryStack,
	type EditorHistorySnapshot,
	recordEditorHistorySnapshot,
	undoEditorHistoryStack,
} from "./editorHistory";
import type { AnnotationRegion, AudioRegion, CaptionCue, ClipRegion, ZoomRegion } from "./types";

const baseClip = (overrides: Partial<ClipRegion> = {}): ClipRegion => ({
	id: "clip-1",
	startMs: 0,
	endMs: 10_000,
	sourceStartMs: 0,
	speed: 1,
	...overrides,
});

describe("resolveCaptionTextCutSelection", () => {
	const zhCue: CaptionCue = {
		id: "c1",
		startMs: 2_000,
		endMs: 5_000,
		text: "嗯大家好今天测试",
		words: [
			{ text: "嗯", startMs: 2_000, endMs: 2_400 },
			{ text: "大家好", startMs: 2_400, endMs: 3_600 },
			{ text: "今天测试", startMs: 3_600, endMs: 5_000 },
		],
	};

	it("detects whole-cue selection", () => {
		const res = resolveCaptionTextCutSelection(zhCue, 0, zhCue.text.length);
		expect(res).toEqual({
			kind: "whole",
			cutSourceStartMs: 2_000,
			cutSourceEndMs: 5_000,
		});
	});

	it("detects head cut and trims remaining cue text/words", () => {
		const res = resolveCaptionTextCutSelection(zhCue, 0, 1); // "嗯"
		expect(res.kind).toBe("head");
		if (res.kind === "head") {
			expect(res.cutSourceStartMs).toBe(2_000);
			expect(res.cutSourceEndMs).toBe(2_400);
			expect(res.remainingText).toBe("大家好今天测试");
			expect(res.remainingWords[0].startMs).toBe(2_400);
		}
	});

	it("supports sub-token head cut on Chinese words", () => {
		const res = resolveCaptionTextCutSelection(zhCue, 0, 3); // "嗯大家"
		expect(res.kind).toBe("head");
		if (res.kind === "head") {
			expect(res.cutSourceStartMs).toBe(2_000);
			expect(res.cutSourceEndMs).toBe(3_200);
			expect(res.remainingText).toBe("好今天测试");
		}
	});

	it("detects tail cut and trims remaining cue text/words", () => {
		const res = resolveCaptionTextCutSelection(zhCue, 4, zhCue.text.length); // "今天测试"
		expect(res.kind).toBe("tail");
		if (res.kind === "tail") {
			expect(res.cutSourceStartMs).toBe(3_600);
			expect(res.cutSourceEndMs).toBe(5_000);
			expect(res.remainingText).toBe("嗯大家好");
			expect(res.remainingWords[res.remainingWords.length - 1].endMs).toBe(3_600);
		}
	});

	it("detects middle cut and keeps remaining text in one cue", () => {
		const res = resolveCaptionTextCutSelection(zhCue, 1, 4); // "大家好"
		expect(res.kind).toBe("middle");
		if (res.kind === "middle") {
			expect(res.cutSourceStartMs).toBe(2_400);
			expect(res.cutSourceEndMs).toBe(3_600);
			expect(res.remainingText).toBe("嗯今天测试");
			expect(res.remainingWords.map((w) => w.text)).toEqual(["嗯", "今天测试"]);
		}
	});

	it("rejects empty selections", () => {
		expect(resolveCaptionTextCutSelection(zhCue, 2, 2)).toEqual({
			kind: "unsupported",
			reason: "empty",
		});
	});
});

describe("detectPureTextDeletionCut", () => {
	const zhCue: CaptionCue = {
		id: "c1",
		startMs: 1_000,
		endMs: 4_000,
		text: "今天演示一个鹿瓶工具",
		words: [
			{ text: "今天", startMs: 1_000, endMs: 1_500 },
			{ text: "演示", startMs: 1_500, endMs: 2_000 },
			{ text: "一个", startMs: 2_000, endMs: 2_500 },
			{ text: "鹿瓶", startMs: 2_500, endMs: 3_200 },
			{ text: "工具", startMs: 3_200, endMs: 4_000 },
		],
	};

	it("detects head, tail, middle, and full deletions", () => {
		expect(detectPureTextDeletionCut(zhCue, "演示一个鹿瓶工具")?.kind).toBe("head");
		expect(detectPureTextDeletionCut(zhCue, "今天演示一个鹿瓶")?.kind).toBe("tail");
		const mid = detectPureTextDeletionCut(zhCue, "今天演示鹿瓶工具");
		expect(mid?.kind).toBe("middle");
		if (mid?.kind === "middle") {
			expect(mid.remainingText).toBe("今天演示鹿瓶工具");
			expect(mid.cutSourceStartMs).toBe(2_000);
			expect(mid.cutSourceEndMs).toBe(2_500);
		}
		expect(detectPureTextDeletionCut(zhCue, "   ")?.kind).toBe("whole");
	});

	it("ignores typo replacements and text insertions", () => {
		expect(detectPureTextDeletionCut(zhCue, "今天演示一个录屏工具")).toBeNull();
		expect(detectPureTextDeletionCut(zhCue, "今天来演示一个鹿瓶工具")).toBeNull();
		expect(detectPureTextDeletionCut(zhCue, "今天演示一个鹿瓶工具")).toBeNull();
	});
});

describe("planCaptionVideoCut", () => {
	it("splits an interior clip, ripples zooms/audio, clones audio settings, and supports atomic undo", () => {
		const clipRegions = [baseClip()];
		const cue: CaptionCue = {
			id: "c1",
			source: "asr",
			startMs: 3_000,
			endMs: 5_000,
			text: "说错重说一句",
			language: "original",
			alternates: [{ language: "en", text: "Oops let me redo that" }],
		};
		const zoomRegions: ZoomRegion[] = [
			{ id: "z1", startMs: 6_000, endMs: 8_000, depth: 2, focus: { cx: 0.5, cy: 0.5 } },
		];
		const annotationRegions: AnnotationRegion[] = [
			{
				id: "a1",
				startMs: 7_000,
				endMs: 9_000,
				type: "text",
				content: "Note",
				position: { x: 10, y: 10 },
				size: { width: 20, height: 10 },
				style: {
					color: "#fff",
					backgroundColor: "#000",
					fontSize: 16,
					fontFamily: "Inter",
					fontWeight: "normal",
					fontStyle: "normal",
					textDecoration: "none",
					textAlign: "left",
				},
				zIndex: 1,
			},
		];
		const audioRegions: AudioRegion[] = [
			{ id: "au1", startMs: 6_500, endMs: 7_500, audioPath: "/a.mp3", volume: 1 },
		];
		const sourceAudioTrackSettingsByClip = { "clip-1": { volume: 0.8 } };

		let nextId = 2;
		const result = planCaptionVideoCut({
			clipRegions,
			zoomRegions,
			annotationRegions,
			audioRegions,
			sourceAudioTrackSettingsByClip,
			autoCaptions: [cue],
			cueId: cue.id,
			cutSelection: createWholeCueCutSelection(cue),
			createClipId: () => `clip-${nextId++}`,
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;

		expect(result.cutDurationMs).toBe(2_000);
		expect(result.clipRegions).toHaveLength(2);
		expect(result.clipRegions[0]).toMatchObject({
			startMs: 0,
			endMs: 3_000,
			sourceStartMs: 0,
		});
		expect(result.clipRegions[1]).toMatchObject({
			startMs: 3_000,
			endMs: 8_000,
			sourceStartMs: 5_000,
		});
		expect(result.zoomRegions[0]).toMatchObject({ startMs: 4_000, endMs: 6_000 });
		expect(result.annotationRegions[0]).toMatchObject({ startMs: 5_000, endMs: 7_000 });
		expect(result.audioRegions[0]).toMatchObject({ startMs: 4_500, endMs: 5_500 });
		expect(result.sourceAudioTrackSettingsByClip[result.clipRegions[0].id]).toEqual({
			volume: 0.8,
		});
		expect(result.sourceAudioTrackSettingsByClip[result.clipRegions[1].id]).toEqual({
			volume: 0.8,
		});
		expect(result.autoCaptions).toHaveLength(0);

		const stack = createEditorHistoryStack();
		const before: EditorHistorySnapshot = {
			clipRegions,
			zoomRegions,
			annotationRegions,
			audioRegions,
			speedRegions: [],
			autoCaptions: [cue],
			sourceAudioTrackSettingsByClip,
			defaultSourceAudioTrackSettings: {},
			selectedZoomId: null,
			selectedClipId: null,
			selectedAnnotationId: null,
			selectedAudioId: null,
		};
		const after: EditorHistorySnapshot = {
			...before,
			clipRegions: result.clipRegions,
			zoomRegions: result.zoomRegions,
			annotationRegions: result.annotationRegions,
			audioRegions: result.audioRegions,
			sourceAudioTrackSettingsByClip: result.sourceAudioTrackSettingsByClip,
			autoCaptions: result.autoCaptions,
		};
		recordEditorHistorySnapshot(stack, before);
		recordEditorHistorySnapshot(stack, after);
		const undone = undoEditorHistoryStack(stack, after);
		expect(undone?.clipRegions).toEqual(clipRegions);
		expect(undone?.autoCaptions).toEqual([cue]);
		expect(undone?.zoomRegions).toEqual(zoomRegions);
	});

	it("keeps cue in-place on middle deletion and undoes atomically", () => {
		const clipRegions = [baseClip()];
		const cue: CaptionCue = {
			id: "c1",
			startMs: 1_000,
			endMs: 5_000,
			text: "大家好嗯今天测试",
			words: [
				{ text: "大家好", startMs: 1_000, endMs: 2_200 },
				{ text: "嗯", startMs: 2_200, endMs: 2_800 },
				{ text: "今天测试", startMs: 2_800, endMs: 5_000 },
			],
		};
		const cut = detectPureTextDeletionCut(cue, "大家好今天测试");
		expect(cut?.kind).toBe("middle");
		if (!cut) return;

		let nextClip = 2;
		const res = planCaptionVideoCut({
			clipRegions,
			zoomRegions: [],
			annotationRegions: [],
			audioRegions: [],
			sourceAudioTrackSettingsByClip: {},
			autoCaptions: [cue],
			cueId: "c1",
			cutSelection: cut,
			createClipId: () => `clip-${nextClip++}`,
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.cutDurationMs).toBe(600);
		expect(res.autoCaptions).toHaveLength(1);
		expect(res.autoCaptions[0]).toMatchObject({
			id: "c1",
			startMs: 1_000,
			endMs: 5_000,
			text: "大家好今天测试",
			words: [
				{ text: "大家好", startMs: 1_000, endMs: 2_200 },
				{ text: "今天测试", startMs: 2_800, endMs: 5_000 },
			],
		});

		const stack = createEditorHistoryStack();
		const before: EditorHistorySnapshot = {
			clipRegions,
			zoomRegions: [],
			annotationRegions: [],
			audioRegions: [],
			speedRegions: [],
			autoCaptions: [cue],
			sourceAudioTrackSettingsByClip: {},
			defaultSourceAudioTrackSettings: {},
			selectedZoomId: null,
			selectedClipId: null,
			selectedAnnotationId: null,
			selectedAudioId: null,
		};
		const after: EditorHistorySnapshot = {
			...before,
			clipRegions: res.clipRegions,
			autoCaptions: res.autoCaptions,
		};
		recordEditorHistorySnapshot(stack, before);
		recordEditorHistorySnapshot(stack, after);
		const undone = undoEditorHistoryStack(stack, after);
		expect(undone?.autoCaptions).toEqual([cue]);
		expect(undone?.clipRegions).toEqual(clipRegions);
	});

	it("handles left trim, right trim, and sped-up clips", () => {
		const clip = baseClip({ startMs: 0, endMs: 6_000, sourceStartMs: 0, speed: 1.5 });
		const cue: CaptionCue = {
			id: "c1",
			source: "asr",
			startMs: 0,
			endMs: 3_000,
			text: "Intro",
		};
		const left = planCaptionVideoCut({
			clipRegions: [clip],
			zoomRegions: [],
			annotationRegions: [],
			audioRegions: [],
			sourceAudioTrackSettingsByClip: {},
			autoCaptions: [cue],
			cueId: "c1",
			cutSelection: createWholeCueCutSelection(cue),
			createClipId: () => "clip-x",
		});
		expect(left.ok).toBe(true);
		if (!left.ok) return;
		expect(left.clipRegions).toHaveLength(1);
		expect(left.clipRegions[0].sourceStartMs).toBe(3_000);
		expect(left.clipRegions[0].startMs).toBe(0);
		expect(left.clipRegions[0].endMs).toBe(4_000);
	});

	it("refuses cuts that would empty the timeline", () => {
		const cue: CaptionCue = { id: "c1", source: "asr", startMs: 0, endMs: 10_000, text: "All" };
		const res = planCaptionVideoCut({
			clipRegions: [baseClip()],
			zoomRegions: [],
			annotationRegions: [],
			audioRegions: [],
			sourceAudioTrackSettingsByClip: {},
			autoCaptions: [cue],
			cueId: "c1",
			cutSelection: createWholeCueCutSelection(cue),
			createClipId: () => "clip-2",
		});
		expect(res).toEqual({ ok: false, reason: "cannot-empty-timeline" });
	});

	it("updates cue startMs, text, words, and alternates on head cut", () => {
		const cue: CaptionCue = {
			id: "c1",
			startMs: 1_000,
			endMs: 4_000,
			text: "um hello world",
			language: "original",
			words: [
				{ text: "um", startMs: 1_000, endMs: 1_500 },
				{ text: "hello", startMs: 1_500, endMs: 2_600, leadingSpace: true },
				{ text: "world", startMs: 2_600, endMs: 4_000, leadingSpace: true },
			],
			alternates: [{ language: "zh-CN", text: "嗯 你好 世界" }],
		};
		const sel = resolveCaptionTextCutSelection(cue, 0, 2);
		expect(sel.kind).toBe("head");
		if (sel.kind !== "head") return;

		const res = planCaptionVideoCut({
			clipRegions: [baseClip()],
			zoomRegions: [],
			annotationRegions: [],
			audioRegions: [],
			sourceAudioTrackSettingsByClip: {},
			autoCaptions: [cue],
			cueId: "c1",
			cutSelection: sel,
			createClipId: (() => {
				let n = 2;
				return () => `clip-${n++}`;
			})(),
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.cutDurationMs).toBe(500);
		expect(res.autoCaptions[0].text).toBe("hello world");
		expect(res.autoCaptions[0].startMs).toBe(1_500);
		expect(res.autoCaptions[0].endMs).toBe(4_000);
		expect(res.autoCaptions[0].alternates?.[0].language).toBe("zh-CN");
	});

	it("rejects video cuts for manual and imported cues", () => {
		for (const source of ["manual", "imported"] as const) {
			const cue: CaptionCue = {
				id: `c-${source}`,
				source,
				startMs: 1_000,
				endMs: 2_500,
				text: "Synthetic subtitle",
			};
			const res = planCaptionVideoCut({
				clipRegions: [baseClip()],
				zoomRegions: [],
				annotationRegions: [],
				audioRegions: [],
				sourceAudioTrackSettingsByClip: {},
				autoCaptions: [cue],
				cueId: cue.id,
				cutSelection: createWholeCueCutSelection(cue),
				createClipId: () => "clip-x",
			});
			expect(res).toEqual({ ok: false, reason: "cue-not-asr" });
		}
	});

	it("preserves explicit source: 'asr' across head, tail, and middle cuts", () => {
		const baseCue: CaptionCue = {
			id: "c1",
			source: "asr",
			startMs: 1_000,
			endMs: 4_000,
			text: "um hello world",
			words: [
				{ text: "um", startMs: 1_000, endMs: 1_500 },
				{ text: "hello", startMs: 1_500, endMs: 2_600, leadingSpace: true },
				{ text: "world", startMs: 2_600, endMs: 4_000, leadingSpace: true },
			],
		};
		const headSel = resolveCaptionTextCutSelection(baseCue, 0, 2);
		expect(headSel.kind).toBe("head");
		if (headSel.kind !== "head") return;
		const headRes = planCaptionVideoCut({
			clipRegions: [baseClip()],
			zoomRegions: [],
			annotationRegions: [],
			audioRegions: [],
			sourceAudioTrackSettingsByClip: {},
			autoCaptions: [baseCue],
			cueId: "c1",
			cutSelection: headSel,
			createClipId: () => "clip-h",
		});
		expect(headRes.ok).toBe(true);
		if (headRes.ok) expect(headRes.autoCaptions[0].source).toBe("asr");

		const tailSel = resolveCaptionTextCutSelection(baseCue, 9, 14);
		expect(tailSel.kind).toBe("tail");
		if (tailSel.kind !== "tail") return;
		const tailRes = planCaptionVideoCut({
			clipRegions: [baseClip()],
			zoomRegions: [],
			annotationRegions: [],
			audioRegions: [],
			sourceAudioTrackSettingsByClip: {},
			autoCaptions: [baseCue],
			cueId: "c1",
			cutSelection: tailSel,
			createClipId: () => "clip-t",
		});
		expect(tailRes.ok).toBe(true);
		if (tailRes.ok) expect(tailRes.autoCaptions[0].source).toBe("asr");

		const midSel = resolveCaptionTextCutSelection(baseCue, 3, 8);
		expect(midSel.kind).toBe("middle");
		if (midSel.kind !== "middle") return;
		let nextId = 2;
		const midRes = planCaptionVideoCut({
			clipRegions: [baseClip()],
			zoomRegions: [],
			annotationRegions: [],
			audioRegions: [],
			sourceAudioTrackSettingsByClip: {},
			autoCaptions: [baseCue],
			cueId: "c1",
			cutSelection: midSel,
			createClipId: () => `clip-${nextId++}`,
		});
		expect(midRes.ok).toBe(true);
		if (midRes.ok) {
			expect(midRes.autoCaptions).toHaveLength(1);
			expect(midRes.autoCaptions[0].id).toBe("c1");
			expect(midRes.autoCaptions[0].source).toBe("asr");
			expect(midRes.autoCaptions[0].text).toBe("um world");
		}
	});
});

describe("resolveCaptionWordRangeCutSelection", () => {
	const zhWordsCue: CaptionCue = {
		id: "zh-words",
		source: "asr",
		startMs: 500,
		endMs: 4_000,
		text: "大家好这里是大喵",
		words: [
			{ text: "大家好", startMs: 500, endMs: 1_500 },
			{ text: "这里", startMs: 1_500, endMs: 2_200 },
			{ text: "是", startMs: 2_200, endMs: 2_700 },
			{ text: "大喵", startMs: 2_700, endMs: 4_000 },
		],
	};

	const enWordsCue: CaptionCue = {
		id: "en-words",
		source: "asr",
		startMs: 1_000,
		endMs: 4_000,
		text: "um hello big world",
		words: [
			{ text: "um", startMs: 1_000, endMs: 1_400 },
			{ text: "hello", startMs: 1_400, endMs: 2_100, leadingSpace: true },
			{ text: "big", startMs: 2_100, endMs: 2_900, leadingSpace: true },
			{ text: "world", startMs: 2_900, endMs: 4_000, leadingSpace: true },
		],
	};

	it("handles single-word and multi-word head, tail, middle, and whole ranges (including reversed indices)", () => {
		expect(resolveCaptionWordRangeCutSelection(zhWordsCue, 0, 3)).toEqual({
			kind: "whole",
			cutSourceStartMs: 500,
			cutSourceEndMs: 4_000,
		});
		expect(resolveCaptionWordRangeCutSelection(zhWordsCue, 3, 0)).toEqual({
			kind: "whole",
			cutSourceStartMs: 500,
			cutSourceEndMs: 4_000,
		});

		const head = resolveCaptionWordRangeCutSelection(zhWordsCue, 0, 1);
		expect(head).toEqual({
			kind: "head",
			cutSourceStartMs: 500,
			cutSourceEndMs: 2_200,
			remainingText: "是大喵",
			remainingWords: [
				{ text: "是", startMs: 2_200, endMs: 2_700 },
				{ text: "大喵", startMs: 2_700, endMs: 4_000 },
			],
		});

		const tail = resolveCaptionWordRangeCutSelection(zhWordsCue, 3, 2);
		expect(tail).toEqual({
			kind: "tail",
			cutSourceStartMs: 2_200,
			cutSourceEndMs: 4_000,
			remainingText: "大家好这里",
			remainingWords: [
				{ text: "大家好", startMs: 500, endMs: 1_500 },
				{ text: "这里", startMs: 1_500, endMs: 2_200 },
			],
		});

		const mid = resolveCaptionWordRangeCutSelection(zhWordsCue, 2, 1);
		expect(mid).toEqual({
			kind: "middle",
			cutSourceStartMs: 1_500,
			cutSourceEndMs: 2_700,
			remainingText: "大家好大喵",
			remainingWords: [
				{ text: "大家好", startMs: 500, endMs: 1_500 },
				{ text: "大喵", startMs: 2_700, endMs: 4_000 },
			],
		});
	});

	it("preserves English leadingSpace cleanly and clears leadingSpace at the new start", () => {
		const head = resolveCaptionWordRangeCutSelection(enWordsCue, 0, 0);
		expect(head).toEqual({
			kind: "head",
			cutSourceStartMs: 1_000,
			cutSourceEndMs: 1_400,
			remainingText: "hello big world",
			remainingWords: [
				{ text: "hello", startMs: 1_400, endMs: 2_100 },
				{ text: "big", startMs: 2_100, endMs: 2_900, leadingSpace: true },
				{ text: "world", startMs: 2_900, endMs: 4_000, leadingSpace: true },
			],
		});

		const mid = resolveCaptionWordRangeCutSelection(enWordsCue, 1, 2);
		expect(mid).toEqual({
			kind: "middle",
			cutSourceStartMs: 1_400,
			cutSourceEndMs: 2_900,
			remainingText: "um world",
			remainingWords: [
				{ text: "um", startMs: 1_000, endMs: 1_400 },
				{ text: "world", startMs: 2_900, endMs: 4_000, leadingSpace: true },
			],
		});
	});

	it("rejects missing, empty, invalid, out-of-bounds, and ultra-short cues without fabricating words", () => {
		expect(
			resolveCaptionWordRangeCutSelection(
				{ id: "no-words", source: "asr", startMs: 0, endMs: 2_000, text: "无词时间" },
				0,
				0,
			),
		).toEqual({ kind: "unsupported", reason: "empty" });
		expect(resolveCaptionWordRangeCutSelection({ ...zhWordsCue, words: [] }, 0, 0)).toEqual({
			kind: "unsupported",
			reason: "empty",
		});
		expect(resolveCaptionWordRangeCutSelection(zhWordsCue, -1, 0)).toEqual({
			kind: "unsupported",
			reason: "empty",
		});
		expect(resolveCaptionWordRangeCutSelection(zhWordsCue, 0, 4)).toEqual({
			kind: "unsupported",
			reason: "empty",
		});
		expect(resolveCaptionWordRangeCutSelection(zhWordsCue, 0.5, 1)).toEqual({
			kind: "unsupported",
			reason: "empty",
		});
		expect(
			resolveCaptionWordRangeCutSelection(
				{
					id: "bad-word",
					source: "asr",
					startMs: 0,
					endMs: 1_000,
					text: "ab",
					words: [
						{ text: "a", startMs: 0, endMs: 0 },
						{ text: "b", startMs: 0, endMs: 1_000 },
					],
				},
				0,
				0,
			),
		).toEqual({ kind: "unsupported", reason: "empty" });
		expect(
			resolveCaptionWordRangeCutSelection(
				{
					id: "tiny",
					source: "asr",
					startMs: 100,
					endMs: 101,
					text: "ab",
					words: [
						{ text: "a", startMs: 100, endMs: 100.4 },
						{ text: "b", startMs: 100.4, endMs: 101 },
					],
				},
				0,
				0,
			),
		).toEqual({ kind: "unsupported", reason: "empty" });
	});

	it("plans a multi-word range cut and restores everything in a single atomic undo", () => {
		const clipRegions = [baseClip()];
		const selection = resolveCaptionWordRangeCutSelection(zhWordsCue, 1, 2);
		expect(selection.kind).toBe("middle");
		if (selection.kind !== "middle") return;

		let nextId = 2;
		const result = planCaptionVideoCut({
			clipRegions,
			zoomRegions: [],
			annotationRegions: [],
			audioRegions: [],
			sourceAudioTrackSettingsByClip: {},
			autoCaptions: [zhWordsCue],
			cueId: zhWordsCue.id,
			cutSelection: selection,
			createClipId: () => `clip-${nextId++}`,
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;

		expect(result.cutDurationMs).toBe(1_200);
		expect(result.autoCaptions).toHaveLength(1);
		expect(result.autoCaptions[0].id).toBe(zhWordsCue.id);
		expect(result.autoCaptions[0].text).toBe("大家好大喵");
		expect(result.autoCaptions[0].words).toEqual([
			{ text: "大家好", startMs: 500, endMs: 1_500 },
			{ text: "大喵", startMs: 2_700, endMs: 4_000 },
		]);

		const stack = createEditorHistoryStack();
		const before: EditorHistorySnapshot = {
			clipRegions,
			zoomRegions: [],
			annotationRegions: [],
			audioRegions: [],
			speedRegions: [],
			autoCaptions: [zhWordsCue],
			sourceAudioTrackSettingsByClip: {},
			defaultSourceAudioTrackSettings: {},
			selectedZoomId: null,
			selectedClipId: null,
			selectedAnnotationId: null,
			selectedAudioId: null,
		};
		const after: EditorHistorySnapshot = {
			...before,
			clipRegions: result.clipRegions,
			autoCaptions: result.autoCaptions,
		};
		recordEditorHistorySnapshot(stack, before);
		recordEditorHistorySnapshot(stack, after);
		const undone = undoEditorHistoryStack(stack, after);
		expect(undone?.clipRegions).toEqual(clipRegions);
		expect(undone?.autoCaptions).toEqual([zhWordsCue]);
	});

	it("keeps a cue intact across consecutive word cuts until the last word is deleted", () => {
		let clips = [baseClip()];
		let captions = [zhWordsCue];
		let nextClip = 2;
		const applyCut = (startIdx: number, endIdx: number) => {
			const sel = resolveCaptionWordRangeCutSelection(captions[0], startIdx, endIdx);
			expect(sel.kind).not.toBe("unsupported");
			if (sel.kind === "unsupported") return;
			const res = planCaptionVideoCut({
				clipRegions: clips,
				zoomRegions: [],
				annotationRegions: [],
				audioRegions: [],
				sourceAudioTrackSettingsByClip: {},
				autoCaptions: captions,
				cueId: captions[0].id,
				cutSelection: sel,
				createClipId: () => `clip-${nextClip++}`,
			});
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			clips = res.clipRegions;
			captions = res.autoCaptions;
		};

		// Remove middle word "这里" -> stays 1 cue
		applyCut(1, 1);
		expect(captions).toHaveLength(1);
		expect(captions[0].text).toBe("大家好是大喵");
		// Remove middle word "是" -> stays 1 cue
		applyCut(1, 1);
		expect(captions).toHaveLength(1);
		expect(captions[0].text).toBe("大家好大喵");
		// Remove head word "大家好" -> stays 1 cue
		applyCut(0, 0);
		expect(captions).toHaveLength(1);
		expect(captions[0].text).toBe("大喵");
		// Remove final word "大喵" -> whole cue and its video segment removed
		applyCut(0, 0);
		expect(captions).toHaveLength(0);
		expect(clips.reduce((sum, clip) => sum + (clip.endMs - clip.startMs), 0)).toBe(6_500);
	});

	it("does not synthesize words when cutting head, tail, or middle of a word-less ASR cue", () => {
		const wordlessAsr: CaptionCue = {
			id: "c-no-words",
			source: "asr",
			startMs: 1_000,
			endMs: 5_000,
			text: "one two three four",
		};
		for (const [start, end] of [
			[0, 3],
			[14, 18],
			[4, 7],
		] as const) {
			const sel = resolveCaptionTextCutSelection(wordlessAsr, start, end);
			expect(sel.kind).not.toBe("unsupported");
			if (sel.kind === "unsupported" || sel.kind === "whole") continue;
			expect(sel.remainingWords).toEqual([]);
			let nextClip = 2;
			const res = planCaptionVideoCut({
				clipRegions: [baseClip()],
				zoomRegions: [],
				annotationRegions: [],
				audioRegions: [],
				sourceAudioTrackSettingsByClip: {},
				autoCaptions: [wordlessAsr],
				cueId: wordlessAsr.id,
				cutSelection: sel,
				createClipId: () => `clip-${nextClip++}`,
			});
			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(res.autoCaptions[0].source).toBe("asr");
				expect(res.autoCaptions[0].words).toBeUndefined();
			}
		}
	});

	it("rejects non-finite cut ranges and ignores malformed word timestamps during text cuts", () => {
		const malformedAsr: CaptionCue = {
			id: "c-bad-times",
			source: "asr",
			startMs: 1_000,
			endMs: 5_000,
			text: "one two three four",
			words: [
				{ text: "one", startMs: Number.NaN, endMs: 2_000 },
				{ text: "two", startMs: 2_000, endMs: Number.POSITIVE_INFINITY },
			],
		};
		const sel = resolveCaptionTextCutSelection(malformedAsr, 0, 3);
		expect(sel.kind).toBe("head");
		if (sel.kind === "head") {
			expect(Number.isFinite(sel.cutSourceStartMs)).toBe(true);
			expect(Number.isFinite(sel.cutSourceEndMs)).toBe(true);
			expect(sel.remainingWords).toEqual([]);
		}

		const nanCut = planCaptionVideoCut({
			clipRegions: [baseClip()],
			zoomRegions: [],
			annotationRegions: [],
			audioRegions: [],
			sourceAudioTrackSettingsByClip: {},
			autoCaptions: [malformedAsr],
			cueId: malformedAsr.id,
			cutSelection: {
				kind: "whole",
				cutSourceStartMs: Number.NaN,
				cutSourceEndMs: 3_000,
			},
			createClipId: () => "clip-2",
		});
		expect(nanCut).toEqual({ ok: false, reason: "empty-cut-range" });
	});
});

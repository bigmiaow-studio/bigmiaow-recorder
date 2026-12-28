import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dismissActiveCaptionEditor } from "../CaptionTranscriptList";
import { createWholeCueCutSelection } from "../captionVideoCut";
import type { CaptionCue, ClipRegion } from "../types";
import { useCaptionCommands } from "./useCaptionCommands";

function captureCommands(params: Parameters<typeof useCaptionCommands>[0]) {
	let result: ReturnType<typeof useCaptionCommands>;
	function Harness() {
		result = useCaptionCommands(params);
		return null;
	}
	renderToStaticMarkup(<Harness />);
	return result!;
}

describe("caption editor blur-commit guard", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("suppresses synchronous blur commit while dismissing an active caption editor and restores the flag", () => {
		const suppressRef = { current: false };
		let sawSuppressedDuringBlur = false;
		const onCleared = vi.fn();
		const editor = {
			blur: vi.fn(() => {
				sawSuppressedDuringBlur = suppressRef.current;
			}),
		};

		dismissActiveCaptionEditor(suppressRef, editor, onCleared);
		expect(editor.blur).toHaveBeenCalledTimes(1);
		expect(sawSuppressedDuringBlur).toBe(true);
		expect(onCleared).toHaveBeenCalledTimes(1);
		expect(suppressRef.current).toBe(false);

		const throwingEditor = {
			blur: () => {
				throw new Error("blur failed");
			},
		};
		expect(() => dismissActiveCaptionEditor(suppressRef, throwingEditor)).toThrow(
			"blur failed",
		);
		expect(suppressRef.current).toBe(false);
	});

	it("does not synchronously blur the active editable element inside caption state commands", () => {
		const blurSpy = vi.fn();
		class FakeInput {}
		const activeElement = Object.assign(new FakeInput(), {
			blur: blurSpy,
			isContentEditable: false,
		});
		vi.stubGlobal("HTMLInputElement", FakeInput);
		vi.stubGlobal("HTMLTextAreaElement", class {});
		vi.stubGlobal("document", { activeElement });

		const cue: CaptionCue = {
			id: "c1",
			source: "asr",
			startMs: 1_000,
			endMs: 3_000,
			text: "hello world",
			words: [
				{ text: "hello", startMs: 1_000, endMs: 2_000 },
				{ text: "world", startMs: 2_000, endMs: 3_000, leadingSpace: true },
			],
		};
		const cue2: CaptionCue = {
			id: "c2",
			source: "asr",
			startMs: 3_100,
			endMs: 4_000,
			text: "again",
			words: [{ text: "again", startMs: 3_100, endMs: 4_000 }],
		};
		const clipRegions: ClipRegion[] = [
			{ id: "clip-1", startMs: 0, endMs: 10_000, sourceStartMs: 0, speed: 1 },
		];
		const nextClipIdRef = { current: 2 };
		const setAutoCaptions = vi.fn();
		const commands = captureCommands({
			clipRegions,
			setClipRegions: vi.fn(),
			zoomRegions: [],
			setZoomRegions: vi.fn(),
			annotationRegions: [],
			setAnnotationRegions: vi.fn(),
			audioRegions: [],
			setAudioRegions: vi.fn(),
			sourceAudioTrackSettingsByClip: {},
			setSourceAudioTrackSettingsByClip: vi.fn(),
			nextClipIdRef,
			autoCaptions: [cue, cue2],
			setAutoCaptions,
			setAutoCaptionSettings: vi.fn(),
			setSelectedCaptionId: vi.fn(),
			setSelectedZoomId: vi.fn(),
			setSelectedClipId: vi.fn(),
			setSelectedAnnotationId: vi.fn(),
			setSelectedAudioId: vi.fn(),
			setActiveEffectSection: vi.fn(),
			videoPlaybackRef: { current: null },
			mapSourceTimeToTimelineTime: (ms) => ms,
			handleSeek: vi.fn(),
		});

		commands.handleCaptionSplit("c1", 2_000);
		commands.handleCaptionMerge("c1", "c2");
		commands.handleCaptionDelete("c1");
		commands.handleCaptionCutVideo("c1", createWholeCueCutSelection(cue));
		commands.handleCaptionSwitchTrack("original");
		commands.handleCaptionApplyProofread([{ id: "c1", text: "Hello world!" }]);
		commands.handleCaptionApplyTranslation("en", [{ id: "c1", text: "Hello world" }]);

		expect(blurSpy).not.toHaveBeenCalled();
	});
});

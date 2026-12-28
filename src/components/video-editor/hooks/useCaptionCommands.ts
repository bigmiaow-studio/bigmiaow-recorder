import type { Span } from "dnd-timeline";
import {
	type Dispatch,
	type MutableRefObject,
	type RefObject,
	type SetStateAction,
	useCallback,
} from "react";
import { toast } from "@/components/ui/toast";
import type { SourceAudioTrackSettings } from "../audio/audioTypes";
import { editCueTextPreservingWords } from "../captionEditing";
import {
	addCue,
	type CaptionRetimeSpan,
	createCaptionCue,
	deleteCue,
	mergeCues,
	retimeCue,
	splitCue,
} from "../captionOps";
import { captionSpanToSource } from "../captionTimeline";
import {
	applyCaptionProofread,
	applyCaptionTranslations,
	getCaptionTrackInfo,
	switchCaptionTrack,
} from "../captionTracks";
import { type CaptionCutSelection, planCaptionVideoCut } from "../captionVideoCut";
import {
	type AnnotationRegion,
	type AudioRegion,
	type AutoCaptionSettings,
	type CaptionCue,
	type ClipRegion,
	type EditorEffectSection,
	findClipAtTimelineTime,
	type ZoomRegion,
} from "../types";
import type { VideoPlaybackRef } from "../VideoPlayback";

interface UseCaptionCommandsParams {
	clipRegions: ClipRegion[];
	setClipRegions?: Dispatch<SetStateAction<ClipRegion[]>>;
	zoomRegions?: ZoomRegion[];
	setZoomRegions?: Dispatch<SetStateAction<ZoomRegion[]>>;
	annotationRegions?: AnnotationRegion[];
	setAnnotationRegions?: Dispatch<SetStateAction<AnnotationRegion[]>>;
	audioRegions?: AudioRegion[];
	setAudioRegions?: Dispatch<SetStateAction<AudioRegion[]>>;
	sourceAudioTrackSettingsByClip?: Record<string, SourceAudioTrackSettings>;
	setSourceAudioTrackSettingsByClip?: Dispatch<
		SetStateAction<Record<string, SourceAudioTrackSettings>>
	>;
	nextClipIdRef?: MutableRefObject<number>;
	autoCaptions: CaptionCue[];
	setAutoCaptions: Dispatch<SetStateAction<CaptionCue[]>>;
	setAutoCaptionSettings: Dispatch<SetStateAction<AutoCaptionSettings>>;
	setSelectedCaptionId: Dispatch<SetStateAction<string | null>>;
	setSelectedZoomId: Dispatch<SetStateAction<string | null>>;
	setSelectedClipId: Dispatch<SetStateAction<string | null>>;
	setSelectedAnnotationId: Dispatch<SetStateAction<string | null>>;
	setSelectedAudioId: Dispatch<SetStateAction<string | null>>;
	setActiveEffectSection: Dispatch<SetStateAction<EditorEffectSection>>;
	videoPlaybackRef: RefObject<VideoPlaybackRef | null>;
	mapSourceTimeToTimelineTime: (timeMs: number) => number;
	handleSeek: (time: number, options?: { pause?: boolean }) => void;
	currentTimelineMs?: number;
	handleUndo?: () => void;
}

function blurActiveEditable(): void {
	if (typeof document === "undefined") return;
	const el = document.activeElement as HTMLElement | null;
	if (
		el instanceof HTMLInputElement ||
		el instanceof HTMLTextAreaElement ||
		el?.isContentEditable
	) {
		el.blur();
	}
}

export function useCaptionCommands({
	clipRegions,
	setClipRegions,
	zoomRegions = [],
	setZoomRegions,
	annotationRegions = [],
	setAnnotationRegions,
	audioRegions = [],
	setAudioRegions,
	sourceAudioTrackSettingsByClip = {},
	setSourceAudioTrackSettingsByClip,
	nextClipIdRef,
	autoCaptions,
	setAutoCaptions,
	setAutoCaptionSettings,
	setSelectedCaptionId,
	setSelectedZoomId,
	setSelectedClipId,
	setSelectedAnnotationId,
	setSelectedAudioId,
	setActiveEffectSection: _setActiveEffectSection,
	videoPlaybackRef,
	mapSourceTimeToTimelineTime,
	handleSeek,
	currentTimelineMs = 0,
	handleUndo,
}: UseCaptionCommandsParams) {
	const handleSelectCaption = useCallback(
		(id: string | null) => {
			setSelectedCaptionId(id);
			if (!id) {
				return;
			}
			setSelectedZoomId(null);
			setSelectedClipId(null);
			setSelectedAnnotationId(null);
			setSelectedAudioId(null);
			const cue = autoCaptions.find((value) => value.id === id);
			if (cue) {
				handleSeek(mapSourceTimeToTimelineTime(cue.startMs) / 1000, { pause: true });
			}
		},
		[
			autoCaptions,
			handleSeek,
			mapSourceTimeToTimelineTime,
			setSelectedAnnotationId,
			setSelectedAudioId,
			setSelectedCaptionId,
			setSelectedClipId,
			setSelectedZoomId,
		],
	);

	const handleBeginCaptionEdit = useCallback(
		(id: string) => {
			videoPlaybackRef.current?.cancelCaptionEdit();
			setSelectedCaptionId(id);
		},
		[setSelectedCaptionId, videoPlaybackRef],
	);

	const handleCaptionTextEdit = useCallback(
		(id: string, text: string) => {
			setAutoCaptions((captions) => editCueTextPreservingWords(captions, id, text));
		},
		[setAutoCaptions],
	);

	const cancelEdit = useCallback(
		() => videoPlaybackRef.current?.cancelCaptionEdit(),
		[videoPlaybackRef],
	);
	const handleCaptionRetime = useCallback(
		(id: string, span: CaptionRetimeSpan) => {
			cancelEdit();
			setAutoCaptions((captions) => retimeCue(captions, id, span));
		},
		[cancelEdit, setAutoCaptions],
	);
	const handleCaptionSplit = useCallback(
		(id: string, atMs: number) => {
			cancelEdit();
			setAutoCaptions((captions) => splitCue(captions, id, atMs));
			blurActiveEditable();
		},
		[cancelEdit, setAutoCaptions],
	);
	const handleCaptionMerge = useCallback(
		(idA: string, idB: string) => {
			cancelEdit();
			setAutoCaptions((captions) => mergeCues(captions, idA, idB));
			blurActiveEditable();
		},
		[cancelEdit, setAutoCaptions],
	);
	const handleCaptionDelete = useCallback(
		(id: string) => {
			cancelEdit();
			setSelectedCaptionId((current) => (current === id ? null : current));
			setAutoCaptions((captions) => deleteCue(captions, id));
			blurActiveEditable();
		},
		[cancelEdit, setAutoCaptions, setSelectedCaptionId],
	);

	const handleCaptionCutVideo = useCallback(
		(cueId: string, cutSelection: CaptionCutSelection) => {
			if (
				!setClipRegions ||
				!setZoomRegions ||
				!setAnnotationRegions ||
				!setAudioRegions ||
				!setSourceAudioTrackSettingsByClip ||
				!nextClipIdRef
			) {
				return false;
			}
			cancelEdit();
			const result = planCaptionVideoCut({
				clipRegions,
				zoomRegions,
				annotationRegions,
				audioRegions,
				sourceAudioTrackSettingsByClip,
				autoCaptions,
				cueId,
				cutSelection,
				createClipId: () => `clip-${nextClipIdRef.current++}`,
			});
			if (!result.ok) {
				const reasonMessage =
					result.reason === "cue-not-asr"
						? "手动添加的字幕未绑定语音时间，不支持同步剪视频。"
						: result.reason === "cannot-empty-timeline"
							? "无法剪掉这段视频：剩余时长过短。"
							: result.reason === "no-clip-overlap"
								? "这段字幕不在当前时间轴片段范围内。"
								: "无法执行视频剪切。";
				toast.warning(reasonMessage);
				return false;
			}

			// Commit all timeline updates in one synchronous React batch so
			// useEditorHistory captures a single atomic undo snapshot.
			setClipRegions(result.clipRegions);
			setZoomRegions(result.zoomRegions);
			setAnnotationRegions(result.annotationRegions);
			setAudioRegions(result.audioRegions);
			setSourceAudioTrackSettingsByClip(result.sourceAudioTrackSettingsByClip);
			setAutoCaptions(result.autoCaptions);
			if (cutSelection.kind === "whole") {
				setSelectedCaptionId((current) => (current === cueId ? null : current));
			}
			blurActiveEditable();

			const cutSec = (result.cutDurationMs / 1000).toFixed(2);
			const kindLabel =
				cutSelection.kind === "head"
					? "句头"
					: cutSelection.kind === "tail"
						? "句尾"
						: cutSelection.kind === "middle"
							? "句中"
							: "整句";
			toast.info(`已剪掉${kindLabel}视频（-${cutSec}s）· ⌘Z 可撤销`, {
				duration: 6000,
				...(handleUndo
					? {
							action: {
								label: "撤销",
								onClick: handleUndo,
							},
						}
					: {}),
			});
			return true;
		},
		[
			annotationRegions,
			audioRegions,
			autoCaptions,
			cancelEdit,
			clipRegions,
			handleUndo,
			nextClipIdRef,
			setAnnotationRegions,
			setAudioRegions,
			setAutoCaptions,
			setClipRegions,
			setSelectedCaptionId,
			setSourceAudioTrackSettingsByClip,
			setZoomRegions,
			sourceAudioTrackSettingsByClip,
			zoomRegions,
		],
	);

	const handleCaptionSwitchTrack = useCallback(
		(language: string) => {
			cancelEdit();
			setAutoCaptions((captions) => switchCaptionTrack(captions, language));
			blurActiveEditable();
		},
		[cancelEdit, setAutoCaptions],
	);

	const handleCaptionApplyProofread = useCallback(
		(items: Array<{ id: string; text: string }>) => {
			cancelEdit();
			setAutoCaptions((captions) => applyCaptionProofread(captions, items));
			blurActiveEditable();
		},
		[cancelEdit, setAutoCaptions],
	);

	const handleCaptionApplyTranslation = useCallback(
		(targetLanguage: string, items: Array<{ id: string; text: string }>) => {
			cancelEdit();
			setAutoCaptions((captions) =>
				applyCaptionTranslations(captions, targetLanguage, items, { activate: true }),
			);
			blurActiveEditable();
		},
		[cancelEdit, setAutoCaptions],
	);

	const handleCaptionAdded = useCallback(
		(span: Span) => {
			const clip = findClipAtTimelineTime(span.start, clipRegions);
			if (!clip) return;
			cancelEdit();
			const baseCue = createCaptionCue(captionSpanToSource(clip, span));
			const trackInfo = getCaptionTrackInfo(autoCaptions);
			const newCue: CaptionCue =
				trackInfo.languages.length > 1
					? {
							...baseCue,
							language: trackInfo.activeLanguage,
							alternates: trackInfo.languages
								.filter((lang) => lang !== trackInfo.activeLanguage)
								.map((language) => ({ language, text: "" })),
						}
					: baseCue;
			setAutoCaptions((captions) => addCue(captions, newCue));
			setSelectedCaptionId(newCue.id);
			setSelectedZoomId(null);
			setSelectedClipId(null);
			setSelectedAnnotationId(null);
			setSelectedAudioId(null);
			handleSeek(span.start / 1000, { pause: true });
		},
		[
			autoCaptions,
			cancelEdit,
			handleSeek,
			clipRegions,
			setAutoCaptions,
			setSelectedAnnotationId,
			setSelectedAudioId,
			setSelectedCaptionId,
			setSelectedClipId,
			setSelectedZoomId,
		],
	);

	const handleCaptionAddAtCurrentTime = useCallback(() => {
		const start = Math.max(0, Math.round(currentTimelineMs));
		const clip = findClipAtTimelineTime(start, clipRegions) ?? clipRegions[0];
		if (!clip) return;
		const clampedStart = Math.max(clip.startMs, Math.min(clip.endMs - 200, start));
		const clampedEnd = Math.min(clip.endMs, clampedStart + 2_000);
		if (clampedEnd <= clampedStart) return;
		handleCaptionAdded({ start: clampedStart, end: clampedEnd });
	}, [clipRegions, currentTimelineMs, handleCaptionAdded]);

	const handleClearAutoCaptions = useCallback(() => {
		setAutoCaptions([]);
		setAutoCaptionSettings((current) => ({ ...current, enabled: false }));
	}, [setAutoCaptionSettings, setAutoCaptions]);

	return {
		handleSelectCaption,
		handleBeginCaptionEdit,
		handleCaptionTextEdit,
		handleCaptionRetime,
		handleCaptionSplit,
		handleCaptionMerge,
		handleCaptionDelete,
		handleCaptionCutVideo,
		handleCaptionSwitchTrack,
		handleCaptionApplyProofread,
		handleCaptionApplyTranslation,
		handleCaptionAdded,
		handleCaptionAddAtCurrentTime,
		handleClearAutoCaptions,
	};
}

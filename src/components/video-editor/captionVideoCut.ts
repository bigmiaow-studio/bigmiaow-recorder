import type { SourceAudioTrackSettings } from "./audio/audioTypes";
import { captionWordsToText, normalizeCaptionWords } from "./captionEditing";
import { retimedAlternates } from "./captionTracks";
import { packClipSequence, rippleRegionAnchors, rippleRegions } from "./clipSequence";
import { withSourceEnd } from "./clipSpanChange";
import {
	type AnnotationRegion,
	type AudioRegion,
	type CaptionCue,
	type CaptionCueWord,
	type ClipRegion,
	canCueDriveVideoCut,
	getClipSourceEndMs,
	getClipSourceStartMs,
	sortClipRegions,
	type ZoomRegion,
} from "./types";

export type CaptionCutSelection =
	| {
			kind: "whole";
			cutSourceStartMs: number;
			cutSourceEndMs: number;
	  }
	| {
			kind: "head";
			cutSourceStartMs: number;
			cutSourceEndMs: number;
			remainingText: string;
			remainingWords: CaptionCueWord[];
	  }
	| {
			kind: "tail";
			cutSourceStartMs: number;
			cutSourceEndMs: number;
			remainingText: string;
			remainingWords: CaptionCueWord[];
	  }
	| {
			kind: "middle";
			cutSourceStartMs: number;
			cutSourceEndMs: number;
			leftText: string;
			leftWords: CaptionCueWord[];
			rightText: string;
			rightWords: CaptionCueWord[];
	  };

export type CaptionCutSelectionResolution =
	| CaptionCutSelection
	| { kind: "unsupported"; reason: "empty" };

export function createWholeCueCutSelection(cue: CaptionCue): CaptionCutSelection {
	return {
		kind: "whole",
		cutSourceStartMs: Math.round(cue.startMs),
		cutSourceEndMs: Math.round(cue.endMs),
	};
}

interface WordCharSpan {
	word: CaptionCueWord;
	charStart: number;
	charEnd: number;
}

function mapWordsToCharSpans(text: string, words: CaptionCueWord[]): WordCharSpan[] {
	const spans: WordCharSpan[] = [];
	let cursor = 0;

	for (const word of words) {
		const idx = text.indexOf(word.text, cursor);
		if (idx < 0) {
			return buildProportionalWordCharSpans(text, words);
		}
		spans.push({ word, charStart: idx, charEnd: idx + word.text.length });
		cursor = idx + word.text.length;
	}

	return spans;
}

function buildProportionalWordCharSpans(text: string, words: CaptionCueWord[]): WordCharSpan[] {
	const totalLen = Math.max(1, text.length);
	const totalWordChars = Math.max(
		1,
		words.reduce((sum, w) => sum + Math.max(1, w.text.length), 0),
	);
	let offset = 0;
	return words.map((word, index) => {
		const charStart = Math.floor((offset / totalWordChars) * totalLen);
		offset += Math.max(1, word.text.length);
		const charEnd =
			index === words.length - 1
				? text.length
				: Math.max(charStart + 1, Math.floor((offset / totalWordChars) * totalLen));
		return { word, charStart, charEnd };
	});
}

function interpolateTimeAtChar(span: WordCharSpan, charOffset: number): number {
	const len = Math.max(1, span.charEnd - span.charStart);
	const ratio = Math.max(0, Math.min(1, (charOffset - span.charStart) / len));
	return Math.round(span.word.startMs + (span.word.endMs - span.word.startMs) * ratio);
}

function cleanLeadingSpaces(words: CaptionCueWord[]): CaptionCueWord[] {
	return words.map((w, idx) => ({
		text: w.text,
		startMs: w.startMs,
		endMs: w.endMs,
		...(idx > 0 && w.leadingSpace ? { leadingSpace: true } : {}),
	}));
}

function splitWordsOutsideSpan(
	text: string,
	spans: WordCharSpan[],
	selStart: number,
	selEnd: number,
	cue: CaptionCue,
): {
	cutStartMs: number;
	cutEndMs: number;
	leftWords: CaptionCueWord[];
	rightWords: CaptionCueWord[];
} {
	const leftWords: CaptionCueWord[] = [];
	const rightWords: CaptionCueWord[] = [];
	let cutStartMs: number | null = null;
	let cutEndMs: number | null = null;

	const recordCut = (start: number, end: number) => {
		cutStartMs = cutStartMs === null ? start : Math.min(cutStartMs, start);
		cutEndMs = cutEndMs === null ? end : Math.max(cutEndMs, end);
	};

	for (const span of spans) {
		if (span.charEnd <= selStart) {
			leftWords.push(span.word);
			continue;
		}
		if (span.charStart >= selEnd) {
			rightWords.push(span.word);
			continue;
		}

		// Span overlaps [selStart, selEnd]
		const startsBefore = span.charStart < selStart;
		const endsAfter = span.charEnd > selEnd;
		const partStartMs = startsBefore
			? Math.max(
					span.word.startMs + 1,
					Math.min(span.word.endMs - 1, interpolateTimeAtChar(span, selStart)),
				)
			: span.word.startMs;
		const partEndMs = endsAfter
			? Math.max(
					partStartMs + 1,
					Math.min(span.word.endMs - 1, interpolateTimeAtChar(span, selEnd)),
				)
			: span.word.endMs;

		if (startsBefore) {
			const headText = text.slice(span.charStart, selStart).trim();
			if (headText) {
				leftWords.push({
					text: headText,
					startMs: span.word.startMs,
					endMs: Math.max(span.word.startMs + 1, partStartMs),
					...(leftWords.length > 0 && span.word.leadingSpace
						? { leadingSpace: true }
						: {}),
				});
			}
		}

		recordCut(partStartMs, Math.max(partStartMs + 1, partEndMs));

		if (endsAfter) {
			const tailText = text.slice(selEnd, span.charEnd).trim();
			if (tailText) {
				rightWords.push({
					text: tailText,
					startMs: partEndMs,
					endMs: Math.max(partEndMs + 1, span.word.endMs),
				});
			}
		}
	}

	const boundedStart = Math.max(cue.startMs, Math.min(cue.endMs - 1, cutStartMs ?? cue.startMs));
	const boundedEnd = Math.min(
		cue.endMs,
		Math.max(boundedStart + 1, cutEndMs ?? boundedStart + 1),
	);

	return {
		cutStartMs: boundedStart,
		cutEndMs: boundedEnd,
		leftWords: cleanLeadingSpaces(leftWords),
		rightWords: cleanLeadingSpaces(rightWords),
	};
}

/**
 * Resolve a text selection inside a caption cue textarea into a cut specification.
 * Supports whole-sentence, head (句头), tail (句尾), and middle (句中) cuts.
 */
export function resolveCaptionTextCutSelection(
	cue: CaptionCue,
	rawSelectionStart: number,
	rawSelectionEnd: number,
): CaptionCutSelectionResolution {
	const text = cue.text;
	const lo = Math.max(0, Math.min(rawSelectionStart, rawSelectionEnd));
	const hi = Math.min(text.length, Math.max(rawSelectionStart, rawSelectionEnd));
	if (hi <= lo || !text.slice(lo, hi).trim()) {
		return { kind: "unsupported", reason: "empty" };
	}

	const firstNonSpace = text.search(/\S/);
	const lastNonSpace = text.trimEnd().length;
	if (firstNonSpace < 0) {
		return { kind: "unsupported", reason: "empty" };
	}

	// Trim leading/trailing whitespace within the user's selection
	const leadingWs = text.slice(lo, hi).search(/\S/);
	const selStart = lo + Math.max(0, leadingWs);
	const selEnd = lo + text.slice(lo, hi).trimEnd().length;

	const touchesHead = selStart <= firstNonSpace;
	const touchesTail = selEnd >= lastNonSpace;

	if (touchesHead && touchesTail) {
		return createWholeCueCutSelection(cue);
	}

	const words = normalizeCaptionWords(cue);
	if (words.length === 0) {
		return createWholeCueCutSelection(cue);
	}
	const spans = mapWordsToCharSpans(text, words);
	const split = splitWordsOutsideSpan(text, spans, selStart, selEnd, cue);

	if (touchesHead) {
		const remainingText = text.slice(selEnd).trim();
		if (!remainingText) {
			return createWholeCueCutSelection(cue);
		}
		return {
			kind: "head",
			cutSourceStartMs: cue.startMs,
			cutSourceEndMs: Math.min(cue.endMs - 1, Math.max(cue.startMs + 1, split.cutEndMs)),
			remainingText,
			remainingWords: split.rightWords,
		};
	}

	if (touchesTail) {
		const remainingText = text.slice(0, selStart).trim();
		if (!remainingText) {
			return createWholeCueCutSelection(cue);
		}
		return {
			kind: "tail",
			cutSourceStartMs: Math.max(cue.startMs + 1, Math.min(cue.endMs - 1, split.cutStartMs)),
			cutSourceEndMs: cue.endMs,
			remainingText,
			remainingWords: split.leftWords,
		};
	}

	const leftText = text.slice(0, selStart).trim();
	const rightText = text.slice(selEnd).trim();
	if (!leftText && !rightText) return createWholeCueCutSelection(cue);
	if (!leftText) {
		return {
			kind: "head",
			cutSourceStartMs: cue.startMs,
			cutSourceEndMs: Math.min(cue.endMs - 1, Math.max(cue.startMs + 1, split.cutEndMs)),
			remainingText: rightText,
			remainingWords: split.rightWords,
		};
	}
	if (!rightText) {
		return {
			kind: "tail",
			cutSourceStartMs: Math.max(cue.startMs + 1, Math.min(cue.endMs - 1, split.cutStartMs)),
			cutSourceEndMs: cue.endMs,
			remainingText: leftText,
			remainingWords: split.leftWords,
		};
	}

	return {
		kind: "middle",
		cutSourceStartMs: Math.max(cue.startMs + 1, Math.min(cue.endMs - 2, split.cutStartMs)),
		cutSourceEndMs: Math.min(cue.endMs - 1, Math.max(split.cutStartMs + 1, split.cutEndMs)),
		leftText,
		leftWords: split.leftWords,
		rightText,
		rightWords: split.rightWords,
	};
}

export function hasValidWordTimings(words: CaptionCue["words"]): words is CaptionCueWord[] {
	return (
		Array.isArray(words) &&
		words.length > 0 &&
		words.every(
			(word) =>
				Boolean(word && typeof word.text === "string") &&
				word.text.trim().length > 0 &&
				Number.isFinite(word.startMs) &&
				Number.isFinite(word.endMs) &&
				word.endMs > word.startMs,
		)
	);
}

/**
 * Resolve a contiguous range of word-chip indices (`[rawStartIndex, rawEndIndex]`)
 * into a whole, head, tail, or middle cut specification using real word timings.
 * Never fabricates timestamps for cues without valid word timings.
 */
export function resolveCaptionWordRangeCutSelection(
	cue: CaptionCue,
	rawStartIndex: number,
	rawEndIndex: number,
): CaptionCutSelectionResolution {
	if (!hasValidWordTimings(cue.words)) {
		return { kind: "unsupported", reason: "empty" };
	}

	const words = cue.words;
	const lo = Math.min(rawStartIndex, rawEndIndex);
	const hi = Math.max(rawStartIndex, rawEndIndex);
	if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || hi >= words.length) {
		return { kind: "unsupported", reason: "empty" };
	}

	if (lo === 0 && hi === words.length - 1) {
		return createWholeCueCutSelection(cue);
	}

	if (lo === 0) {
		const remainingWords = cleanLeadingSpaces(words.slice(hi + 1));
		const remainingText = captionWordsToText(remainingWords);
		const cutSourceStartMs = cue.startMs;
		const cutSourceEndMs = Math.min(
			cue.endMs - 1,
			Math.max(cue.startMs + 1, Math.round(words[hi].endMs)),
		);
		if (!remainingText || cutSourceEndMs <= cutSourceStartMs) {
			return { kind: "unsupported", reason: "empty" };
		}
		return {
			kind: "head",
			cutSourceStartMs,
			cutSourceEndMs,
			remainingText,
			remainingWords,
		};
	}

	if (hi === words.length - 1) {
		const remainingWords = cleanLeadingSpaces(words.slice(0, lo));
		const remainingText = captionWordsToText(remainingWords);
		const cutSourceStartMs = Math.max(
			cue.startMs + 1,
			Math.min(cue.endMs - 1, Math.round(words[lo].startMs)),
		);
		const cutSourceEndMs = cue.endMs;
		if (!remainingText || cutSourceEndMs <= cutSourceStartMs) {
			return { kind: "unsupported", reason: "empty" };
		}
		return {
			kind: "tail",
			cutSourceStartMs,
			cutSourceEndMs,
			remainingText,
			remainingWords,
		};
	}

	const leftWords = cleanLeadingSpaces(words.slice(0, lo));
	const rightWords = cleanLeadingSpaces(words.slice(hi + 1));
	const leftText = captionWordsToText(leftWords);
	const rightText = captionWordsToText(rightWords);
	const cutSourceStartMs = Math.max(
		cue.startMs + 1,
		Math.min(cue.endMs - 2, Math.round(words[lo].startMs)),
	);
	const cutSourceEndMs = Math.min(
		cue.endMs - 1,
		Math.max(cutSourceStartMs + 1, Math.round(words[hi].endMs)),
	);
	if (!leftText || !rightText || cutSourceEndMs <= cutSourceStartMs) {
		return { kind: "unsupported", reason: "empty" };
	}
	return {
		kind: "middle",
		cutSourceStartMs,
		cutSourceEndMs,
		leftText,
		leftWords,
		rightText,
		rightWords,
	};
}

/**
 * Detect whether an edit to a cue's text is a pure deletion (no characters added
 * or substituted). Typo replacements like "鹿瓶" -> "录屏" return `null` so
 * normal proofreading never accidentally cuts video.
 */
export function detectPureTextDeletionCut(
	cue: CaptionCue,
	editedText: string,
): CaptionCutSelection | null {
	const raw = cue.text;
	const leadingOffset = raw.search(/\S/);
	const oldTrimmed = raw.trim();
	const newTrimmed = editedText.trim();

	if (!oldTrimmed || newTrimmed === oldTrimmed) {
		return null;
	}
	if (newTrimmed.length === 0) {
		return createWholeCueCutSelection(cue);
	}
	if (newTrimmed.length >= oldTrimmed.length) {
		return null;
	}

	let prefixLen = 0;
	while (
		prefixLen < newTrimmed.length &&
		oldTrimmed.charCodeAt(prefixLen) === newTrimmed.charCodeAt(prefixLen)
	) {
		prefixLen += 1;
	}

	let suffixLen = 0;
	while (
		suffixLen < newTrimmed.length - prefixLen &&
		oldTrimmed.charCodeAt(oldTrimmed.length - 1 - suffixLen) ===
			newTrimmed.charCodeAt(newTrimmed.length - 1 - suffixLen)
	) {
		suffixLen += 1;
	}

	if (prefixLen + suffixLen !== newTrimmed.length) {
		return null;
	}

	const startOffset = Math.max(0, leadingOffset) + prefixLen;
	const endOffset = Math.max(0, leadingOffset) + (oldTrimmed.length - suffixLen);
	const resolved = resolveCaptionTextCutSelection(cue, startOffset, endOffset);
	return resolved.kind === "unsupported" ? null : resolved;
}

export interface PlanCaptionVideoCutParams {
	clipRegions: ClipRegion[];
	zoomRegions: ZoomRegion[];
	annotationRegions: AnnotationRegion[];
	audioRegions: AudioRegion[];
	sourceAudioTrackSettingsByClip: Record<string, SourceAudioTrackSettings>;
	autoCaptions: CaptionCue[];
	cueId: string;
	cutSelection: CaptionCutSelection;
	createClipId: () => string;
	createCueId?: () => string;
}

export type PlanCaptionVideoCutResult =
	| {
			ok: true;
			clipRegions: ClipRegion[];
			zoomRegions: ZoomRegion[];
			annotationRegions: AnnotationRegion[];
			audioRegions: AudioRegion[];
			sourceAudioTrackSettingsByClip: Record<string, SourceAudioTrackSettings>;
			autoCaptions: CaptionCue[];
			cutDurationMs: number;
	  }
	| {
			ok: false;
			reason:
				| "cue-not-found"
				| "cue-not-asr"
				| "empty-cut-range"
				| "no-clip-overlap"
				| "cannot-empty-timeline";
	  };

const MIN_REMAINING_TIMELINE_MS = 100;

function safeSpeed(clip: ClipRegion): number {
	return Number.isFinite(clip.speed) && clip.speed > 0 ? clip.speed : 1;
}

function makeClipPiece(
	base: ClipRegion,
	id: string,
	startMs: number,
	sourceStartMs: number,
	sourceEndMs: number,
): ClipRegion | null {
	if (sourceEndMs <= sourceStartMs) return null;
	const speed = safeSpeed(base);
	const displayDuration = Math.max(1, Math.round((sourceEndMs - sourceStartMs) / speed));
	return withSourceEnd(
		{
			...base,
			id,
			startMs,
			endMs: startMs + displayDuration,
			sourceStartMs,
		},
		sourceEndMs,
	);
}

function clampWordsToRange(words: CaptionCueWord[], startMs: number, endMs: number) {
	return words.map((w) => {
		const ws = Math.max(startMs, Math.min(endMs - 1, w.startMs));
		return {
			...w,
			startMs: ws,
			endMs: Math.max(ws + 1, Math.min(endMs, w.endMs)),
		};
	});
}

/**
 * Plan a non-destructive video cut driven by a caption cue (whole, head, tail,
 * or middle). Produces all updated timeline collections in one result so the
 * caller can commit them synchronously as a single atomic editor history snapshot.
 */
export function planCaptionVideoCut(params: PlanCaptionVideoCutParams): PlanCaptionVideoCutResult {
	const {
		clipRegions,
		zoomRegions,
		annotationRegions,
		audioRegions,
		sourceAudioTrackSettingsByClip,
		autoCaptions,
		cueId,
		cutSelection,
		createClipId,
		createCueId = () => `caption-${globalThis.crypto.randomUUID()}`,
	} = params;

	const cue = autoCaptions.find((item) => item.id === cueId);
	if (!cue) {
		return { ok: false, reason: "cue-not-found" };
	}
	if (!canCueDriveVideoCut(cue)) {
		return { ok: false, reason: "cue-not-asr" };
	}

	const cutStart = Math.round(cutSelection.cutSourceStartMs);
	const cutEnd = Math.round(cutSelection.cutSourceEndMs);
	if (cutEnd <= cutStart) {
		return { ok: false, reason: "empty-cut-range" };
	}

	const sortedClips = sortClipRegions(clipRegions);
	const nextTrackSettings: Record<string, SourceAudioTrackSettings> = {
		...sourceAudioTrackSettingsByClip,
	};
	const beforeForRipple: ClipRegion[] = [];
	const editedClips: ClipRegion[] = [];
	let overlapped = false;

	for (const clip of sortedClips) {
		const clipSrcStart = getClipSourceStartMs(clip);
		const clipSrcEnd = getClipSourceEndMs(clip);
		const speed = safeSpeed(clip);
		const ovStart = Math.max(clipSrcStart, cutStart);
		const ovEnd = Math.min(clipSrcEnd, cutEnd);

		if (ovEnd <= ovStart) {
			beforeForRipple.push(clip);
			editedClips.push(clip);
			continue;
		}

		overlapped = true;

		if (ovStart <= clipSrcStart && ovEnd >= clipSrcEnd) {
			beforeForRipple.push(clip);
			delete nextTrackSettings[clip.id];
			continue;
		}

		if (ovStart <= clipSrcStart) {
			beforeForRipple.push(clip);
			const trimmedStartTimeline = clip.startMs + Math.round((ovEnd - clipSrcStart) / speed);
			const piece = makeClipPiece(clip, clip.id, trimmedStartTimeline, ovEnd, clipSrcEnd);
			if (piece) editedClips.push(piece);
			else delete nextTrackSettings[clip.id];
			continue;
		}

		if (ovEnd >= clipSrcEnd) {
			beforeForRipple.push(clip);
			const piece = makeClipPiece(clip, clip.id, clip.startMs, clipSrcStart, ovStart);
			if (piece) editedClips.push(piece);
			else delete nextTrackSettings[clip.id];
			continue;
		}

		const leftId = createClipId();
		const rightId = createClipId();
		const leftPiece = makeClipPiece(clip, leftId, clip.startMs, clipSrcStart, ovStart);
		const rightTimelineStart = clip.startMs + Math.round((ovEnd - clipSrcStart) / speed);
		const rightPiece = makeClipPiece(clip, rightId, rightTimelineStart, ovEnd, clipSrcEnd);

		const inherited = sourceAudioTrackSettingsByClip[clip.id];
		delete nextTrackSettings[clip.id];
		delete nextTrackSettings[leftId];
		delete nextTrackSettings[rightId];

		if (leftPiece) {
			beforeForRipple.push(leftPiece);
			editedClips.push(leftPiece);
			if (inherited) nextTrackSettings[leftId] = globalThis.structuredClone(inherited);
		}
		if (rightPiece) {
			beforeForRipple.push(rightPiece);
			editedClips.push(rightPiece);
			if (inherited) nextTrackSettings[rightId] = globalThis.structuredClone(inherited);
		}
	}

	if (!overlapped) {
		return { ok: false, reason: "no-clip-overlap" };
	}

	const totalRemainingMs = editedClips.reduce(
		(sum, clip) => sum + (clip.endMs - clip.startMs),
		0,
	);
	if (editedClips.length === 0 || totalRemainingMs < MIN_REMAINING_TIMELINE_MS) {
		return { ok: false, reason: "cannot-empty-timeline" };
	}

	const packedClips = packClipSequence(editedClips);
	const beforeTotalMs = sortedClips.reduce((sum, clip) => sum + (clip.endMs - clip.startMs), 0);
	const cutDurationMs = Math.max(0, beforeTotalMs - totalRemainingMs);

	const nextZooms = rippleRegions(zoomRegions, beforeForRipple, packedClips);
	const nextAnnotations = rippleRegions(annotationRegions, beforeForRipple, packedClips);
	const nextAudio = rippleRegionAnchors(audioRegions, beforeForRipple, packedClips);

	let nextCaptions: CaptionCue[];
	if (cutSelection.kind === "whole") {
		nextCaptions = autoCaptions.filter((item) => item.id !== cueId);
	} else if (cutSelection.kind === "head") {
		nextCaptions = autoCaptions.map((item) => {
			if (item.id !== cueId) return item;
			const newStartMs = Math.min(
				item.endMs - 1,
				Math.max(
					item.startMs,
					cutSelection.remainingWords[0]?.startMs ?? cutSelection.cutSourceEndMs,
				),
			);
			const nextWords = clampWordsToRange(
				cutSelection.remainingWords,
				newStartMs,
				item.endMs,
			);
			return {
				...retimedAlternates(item, newStartMs, item.endMs),
				...(item.source ? { source: item.source } : {}),
				id: item.id,
				startMs: newStartMs,
				endMs: item.endMs,
				text: cutSelection.remainingText,
				...(nextWords.length > 0 ? { words: nextWords } : {}),
			};
		});
	} else if (cutSelection.kind === "tail") {
		nextCaptions = autoCaptions.map((item) => {
			if (item.id !== cueId) return item;
			const newEndMs = Math.max(
				item.startMs + 1,
				Math.min(
					item.endMs,
					cutSelection.remainingWords[cutSelection.remainingWords.length - 1]?.endMs ??
						cutSelection.cutSourceStartMs,
				),
			);
			const nextWords = clampWordsToRange(
				cutSelection.remainingWords,
				item.startMs,
				newEndMs,
			);
			return {
				...retimedAlternates(item, item.startMs, newEndMs),
				...(item.source ? { source: item.source } : {}),
				id: item.id,
				startMs: item.startMs,
				endMs: newEndMs,
				text: cutSelection.remainingText,
				...(nextWords.length > 0 ? { words: nextWords } : {}),
			};
		});
	} else {
		nextCaptions = autoCaptions.flatMap((item) => {
			if (item.id !== cueId) return [item];
			const leftEndMs = Math.max(
				item.startMs + 1,
				Math.min(
					item.endMs - 1,
					cutSelection.leftWords[cutSelection.leftWords.length - 1]?.endMs ??
						cutSelection.cutSourceStartMs,
				),
			);
			const rightStartMs = Math.min(
				item.endMs - 1,
				Math.max(
					leftEndMs,
					cutSelection.rightWords[0]?.startMs ?? cutSelection.cutSourceEndMs,
				),
			);
			const leftWords = clampWordsToRange(cutSelection.leftWords, item.startMs, leftEndMs);
			const rightWords = clampWordsToRange(cutSelection.rightWords, rightStartMs, item.endMs);
			const leftCue: CaptionCue = {
				...retimedAlternates(item, item.startMs, leftEndMs),
				...(item.source ? { source: item.source } : {}),
				id: item.id,
				startMs: item.startMs,
				endMs: leftEndMs,
				text: cutSelection.leftText,
				...(leftWords.length > 0 ? { words: leftWords } : {}),
			};
			const rightCue: CaptionCue = {
				...retimedAlternates(item, rightStartMs, item.endMs),
				...(item.source ? { source: item.source } : {}),
				id: createCueId(),
				startMs: rightStartMs,
				endMs: item.endMs,
				text: cutSelection.rightText,
				...(rightWords.length > 0 ? { words: rightWords } : {}),
			};
			return [leftCue, rightCue];
		});
	}

	return {
		ok: true,
		clipRegions: packedClips,
		zoomRegions: nextZooms,
		annotationRegions: nextAnnotations,
		audioRegions: nextAudio,
		sourceAudioTrackSettingsByClip: nextTrackSettings,
		autoCaptions: nextCaptions,
		cutDurationMs,
	};
}

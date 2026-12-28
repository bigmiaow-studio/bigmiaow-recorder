import { editCueTextPreservingWords, normalizeCaptionWordSpacing } from "./captionEditing";
import type { CaptionCue, CaptionCueWord, CaptionVariant } from "./types";

export function validTrack(language: unknown): language is string {
	if (typeof language !== "string" || language.length > 35) return false;
	if (language === "original") return true;
	try {
		return Intl.getCanonicalLocales(language)[0] === language;
	} catch {
		return false;
	}
}

export function variants(cue: CaptionCue): CaptionVariant[] {
	return [
		{
			language: cue.language ?? "original",
			text: cue.text,
			...(cue.words ? { words: cue.words } : {}),
		},
		...(cue.alternates ?? []),
	];
}

export function chooseVariant(cue: CaptionCue, language: string) {
	const tracks = variants(cue);
	const selected = tracks.find((track) => track.language === language);
	if (!selected) return null;
	if (tracks.length === 1) return cue;
	return {
		id: cue.id,
		...(cue.source ? { source: cue.source } : {}),
		startMs: cue.startMs,
		endMs: cue.endMs,
		...selected,
		alternates: tracks.filter((track) => track !== selected),
	};
}

export function rescaleWordsIntoSpan(
	words: CaptionCueWord[],
	oldStartMs: number,
	oldEndMs: number,
	newStartMs: number,
	newEndMs: number,
): CaptionCueWord[] {
	const oldSpan = oldEndMs - oldStartMs;
	const newSpan = newEndMs - newStartMs;
	const factor = oldSpan > 0 ? newSpan / oldSpan : 0;

	let cursorMs = newStartMs;
	const rescaled: CaptionCueWord[] = [];

	words.forEach((word, index) => {
		const mappedStartMs =
			oldSpan > 0
				? newStartMs + (word.startMs - oldStartMs) * factor
				: newStartMs + (newSpan * index) / Math.max(1, words.length);
		const mappedEndMs =
			oldSpan > 0
				? newStartMs + (word.endMs - oldStartMs) * factor
				: newStartMs + (newSpan * (index + 1)) / Math.max(1, words.length);

		const latestEnd = newEndMs - (words.length - index - 1);
		const startMs = Math.min(latestEnd - 1, Math.max(cursorMs, Math.round(mappedStartMs)));
		const endMs = Math.min(latestEnd, Math.max(startMs + 1, Math.round(mappedEndMs)));
		cursorMs = endMs;

		rescaled.push({
			text: word.text,
			startMs,
			endMs,
			...(word.leadingSpace ? { leadingSpace: true } : {}),
		});
	});

	return normalizeCaptionWordSpacing(rescaled);
}

export function retimedAlternates(cue: CaptionCue, startMs: number, endMs: number) {
	if (!cue.alternates) return {};
	return {
		language: cue.language,
		alternates: cue.alternates.map((track) =>
			track.words?.length
				? {
						...track,
						words: rescaleWordsIntoSpan(
							track.words,
							cue.startMs,
							cue.endMs,
							startMs,
							endMs,
						),
					}
				: track,
		),
	};
}

export interface CaptionTrackInfo {
	activeLanguage: string;
	languages: string[];
}

/**
 * Summarize the currently active language track and all available tracks across
 * the cue list. Always keeps "original" first when present.
 */
export function getCaptionTrackInfo(cues: CaptionCue[]): CaptionTrackInfo {
	if (cues.length === 0) {
		return { activeLanguage: "original", languages: ["original"] };
	}

	const activeCounts = new Map<string, number>();
	const languageSet = new Set<string>();
	for (const cue of cues) {
		const active = cue.language ?? "original";
		activeCounts.set(active, (activeCounts.get(active) ?? 0) + 1);
		languageSet.add(active);
		for (const alt of cue.alternates ?? []) {
			languageSet.add(alt.language);
		}
	}

	let activeLanguage = cues[0].language ?? "original";
	let bestCount = -1;
	for (const [lang, count] of activeCounts) {
		if (count > bestCount) {
			bestCount = count;
			activeLanguage = lang;
		}
	}

	const languages = Array.from(languageSet).sort((left, right) => {
		if (left === "original") return -1;
		if (right === "original") return 1;
		return left.localeCompare(right);
	});

	return { activeLanguage, languages };
}

/**
 * Activate `targetLanguage` across all cues on the shared timeline while
 * preserving the original text/word timings and other language tracks in
 * `alternates`. Cues missing `targetLanguage` receive an empty placeholder
 * variant so timeline alignment is preserved.
 */
export function switchCaptionTrack(cues: CaptionCue[], targetLanguage: string): CaptionCue[] {
	if (!validTrack(targetLanguage) || cues.length === 0) {
		return cues;
	}

	return cues.map((cue) => {
		const currentLang = cue.language ?? "original";
		if (currentLang === targetLanguage) {
			return cue;
		}
		const switched = chooseVariant(cue, targetLanguage);
		if (switched) {
			return switched;
		}
		const tracks = variants(cue);
		return {
			id: cue.id,
			...(cue.source ? { source: cue.source } : {}),
			startMs: cue.startMs,
			endMs: cue.endMs,
			language: targetLanguage,
			text: "",
			alternates: tracks,
		};
	});
}

/**
 * Write translated texts into `targetLanguage` without overwriting the
 * original track's text or word timings.
 */
export function applyCaptionTranslations(
	cues: CaptionCue[],
	targetLanguage: string,
	items: Array<{ id: string; text: string }>,
	options?: { activate?: boolean },
): CaptionCue[] {
	if (!validTrack(targetLanguage) || targetLanguage === "original") {
		return cues;
	}

	const byId = new Map<string, string>();
	for (const item of items) {
		const cleaned = item.text.trim();
		if (cleaned) {
			byId.set(item.id, cleaned);
		}
	}

	const updated = cues.map((cue) => {
		const translated = byId.get(cue.id);
		if (!translated) {
			return cue;
		}
		const active = cue.language ?? "original";
		if (active === targetLanguage) {
			return {
				id: cue.id,
				...(cue.source ? { source: cue.source } : {}),
				startMs: cue.startMs,
				endMs: cue.endMs,
				language: active,
				text: translated,
				...(cue.alternates ? { alternates: cue.alternates } : {}),
			};
		}
		const otherAlternates = (cue.alternates ?? []).filter(
			(track) => track.language !== targetLanguage,
		);
		return {
			...cue,
			language: active,
			alternates: [...otherAlternates, { language: targetLanguage, text: translated }],
		};
	});

	return options?.activate ? switchCaptionTrack(updated, targetLanguage) : updated;
}

/**
 * Apply proofread text updates to the active track of matching cues while
 * preserving word-level timestamps via LCS alignment.
 */
export function applyCaptionProofread(
	cues: CaptionCue[],
	items: Array<{ id: string; text: string }>,
): CaptionCue[] {
	let next = cues;
	for (const item of items) {
		next = editCueTextPreservingWords(next, item.id, item.text);
	}
	return next;
}

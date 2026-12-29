import { normalizeCaptionEditText } from "./captionEditing";
import type { CaptionCueWord } from "./types";

const UNSPACED_SCRIPT_PATTERN =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

export interface CaptionTextToken {
	text: string;
	leadingSpace: boolean;
}

export function isUnspacedScript(text: string): boolean {
	return UNSPACED_SCRIPT_PATTERN.test(text);
}

/**
 * Split caption text into tokens matching Recordly's parser behavior.
 * Unspaced scripts (CJK, Thai, etc.) use Intl.Segmenter word boundaries;
 * punctuation attaches to the preceding token.
 */
export function tokenizeCaptionText(text: string): CaptionTextToken[] {
	const normalized = normalizeCaptionEditText(text);
	if (!normalized) return [];

	if (!isUnspacedScript(normalized) || typeof Intl === "undefined" || !Intl.Segmenter) {
		return (normalized.match(/\S+/g) ?? []).map((token, index) => ({
			text: token,
			leadingSpace: index > 0,
		}));
	}

	const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
	const tokens: CaptionTextToken[] = [];
	let pendingSpace = false;

	for (const part of segmenter.segment(normalized)) {
		const raw = part.segment;
		if (!raw.trim()) {
			pendingSpace = pendingSpace || tokens.length > 0;
			continue;
		}
		const trimmed = raw.trim();
		const isPunctuation = /^\p{P}+$/u.test(trimmed);
		if (tokens.length > 0 && isPunctuation && !pendingSpace) {
			tokens[tokens.length - 1].text += trimmed;
			continue;
		}
		tokens.push({
			text: trimmed,
			leadingSpace: tokens.length > 0 && pendingSpace,
		});
		pendingSpace = false;
	}

	return tokens;
}

function normalizeMatchKey(text: string): string {
	return text
		.toLocaleLowerCase()
		.replace(/\p{P}+/gu, "")
		.trim();
}

function distributeTokens(
	tokens: CaptionTextToken[],
	startMs: number,
	endMs: number,
): CaptionCueWord[] {
	if (tokens.length === 0) return [];
	const safeStart = Math.max(0, Math.round(startMs));
	const safeEnd = Math.max(safeStart + tokens.length, Math.round(endMs));
	const duration = safeEnd - safeStart;

	let cursor = safeStart;
	return tokens.map((token, index) => {
		const remaining = tokens.length - index - 1;
		const idealStart = Math.round(safeStart + (duration * index) / tokens.length);
		const idealEnd =
			index === tokens.length - 1
				? safeEnd
				: Math.round(safeStart + (duration * (index + 1)) / tokens.length);
		const latestStart = safeEnd - remaining - 1;
		const wordStartMs = Math.min(latestStart, Math.max(cursor, idealStart));
		const wordEndMs = Math.min(safeEnd - remaining, Math.max(wordStartMs + 1, idealEnd));
		cursor = wordEndMs;

		return {
			text: token.text,
			startMs: wordStartMs,
			endMs: wordEndMs,
			...(index > 0 && token.leadingSpace ? { leadingSpace: true } : {}),
		};
	});
}

function clampMonotonicWords(
	words: CaptionCueWord[],
	cueStartMs: number,
	cueEndMs: number,
): CaptionCueWord[] {
	if (words.length === 0) return [];
	const safeStart = Math.max(0, Math.round(cueStartMs));
	const safeEnd = Math.max(safeStart + words.length, Math.round(cueEndMs));
	let cursor = safeStart;

	return words.map((word, index) => {
		const remaining = words.length - index - 1;
		const latestStart = safeEnd - remaining - 1;
		const startMs = Math.min(latestStart, Math.max(cursor, Math.round(word.startMs)));
		const endMs = Math.min(safeEnd - remaining, Math.max(startMs + 1, Math.round(word.endMs)));
		cursor = endMs;
		return {
			text: word.text,
			startMs,
			endMs,
			...(index > 0 && word.leadingSpace ? { leadingSpace: true } : {}),
		};
	});
}

/**
 * Align edited caption text back onto existing word timestamps using LCS anchors.
 * Matched tokens keep their exact acoustic timing; edited runs interpolate smoothly
 * between neighboring matched anchors so head/tail video cutting survives text edits
 * and AI proofreading.
 */
export function alignEditedTextToWords(
	oldWords: CaptionCueWord[],
	newText: string,
	cueStartMs: number,
	cueEndMs: number,
	options?: { requireAnchors?: boolean },
): CaptionCueWord[] {
	const requireAnchors = Boolean(options?.requireAnchors);
	const tokens = tokenizeCaptionText(newText);
	if (tokens.length === 0) return [];

	const validOld = oldWords.filter(
		(w) =>
			typeof w.text === "string" &&
			w.text.trim().length > 0 &&
			Number.isFinite(w.startMs) &&
			Number.isFinite(w.endMs) &&
			w.endMs > w.startMs,
	);

	if (validOld.length === 0) {
		return requireAnchors ? [] : distributeTokens(tokens, cueStartMs, cueEndMs);
	}

	const m = validOld.length;
	const n = tokens.length;
	if (m * n > 250_000) {
		return requireAnchors ? [] : distributeTokens(tokens, cueStartMs, cueEndMs);
	}

	const oldKeys = validOld.map((w) => normalizeMatchKey(w.text));
	const newKeys = tokens.map((t) => normalizeMatchKey(t.text));

	// Fast path: identical token count and exact sequence (only punctuation/case changed)
	if (m === n && oldKeys.every((key, i) => key === newKeys[i])) {
		return clampMonotonicWords(
			tokens.map((token, i) => ({
				text: token.text,
				startMs: validOld[i].startMs,
				endMs: validOld[i].endMs,
				...(i > 0 && token.leadingSpace ? { leadingSpace: true } : {}),
			})),
			cueStartMs,
			cueEndMs,
		);
	}

	// Standard LCS DP table
	const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
	for (let i = m - 1; i >= 0; i -= 1) {
		for (let j = n - 1; j >= 0; j -= 1) {
			if (oldKeys[i] && oldKeys[i] === newKeys[j]) {
				dp[i][j] = dp[i + 1][j + 1] + 1;
			} else {
				dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
			}
		}
	}

	const matches: Array<{ oldIdx: number; newIdx: number }> = [];
	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (oldKeys[i] && oldKeys[i] === newKeys[j]) {
			matches.push({ oldIdx: i, newIdx: j });
			i += 1;
			j += 1;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			i += 1;
		} else {
			j += 1;
		}
	}

	const aligned: CaptionCueWord[] = new Array(n);
	let prevOldEndIdx = -1;
	let prevNewIdx = -1;
	let prevEndMs = Math.max(0, Math.round(cueStartMs));

	const fillGap = (newStartIdx: number, newEndIdx: number, startMs: number, endMs: number) => {
		const count = newEndIdx - newStartIdx;
		if (count <= 0) return;
		const gapTokens = tokens.slice(newStartIdx, newEndIdx);
		const distributed = distributeTokens(gapTokens, startMs, Math.max(startMs + count, endMs));
		for (let k = 0; k < count; k += 1) {
			aligned[newStartIdx + k] = distributed[k];
		}
	};

	for (const match of matches) {
		const matchedWord = validOld[match.oldIdx];
		// If the gap has exact 1:1 replacement count against the old gap, inherit timings directly.
		const oldGapCount = match.oldIdx - (prevOldEndIdx + 1);
		const newGapCount = match.newIdx - (prevNewIdx + 1);
		if (oldGapCount > 0 && oldGapCount === newGapCount) {
			for (let k = 0; k < newGapCount; k += 1) {
				const oldWord = validOld[prevOldEndIdx + 1 + k];
				const token = tokens[prevNewIdx + 1 + k];
				aligned[prevNewIdx + 1 + k] = {
					text: token.text,
					startMs: oldWord.startMs,
					endMs: oldWord.endMs,
					...(prevNewIdx + 1 + k > 0 && token.leadingSpace ? { leadingSpace: true } : {}),
				};
			}
		} else if (newGapCount > 0) {
			fillGap(prevNewIdx + 1, match.newIdx, prevEndMs, matchedWord.startMs);
		}

		aligned[match.newIdx] = {
			text: tokens[match.newIdx].text,
			startMs: matchedWord.startMs,
			endMs: matchedWord.endMs,
			...(match.newIdx > 0 && tokens[match.newIdx].leadingSpace
				? { leadingSpace: true }
				: {}),
		};
		prevOldEndIdx = match.oldIdx;
		prevNewIdx = match.newIdx;
		prevEndMs = matchedWord.endMs;
	}

	const tailOldCount = m - (prevOldEndIdx + 1);
	const tailNewCount = n - (prevNewIdx + 1);
	if (requireAnchors && matches.length === 0 && m !== n) {
		return [];
	}
	if (tailOldCount > 0 && tailOldCount === tailNewCount) {
		for (let k = 0; k < tailNewCount; k += 1) {
			const oldWord = validOld[prevOldEndIdx + 1 + k];
			const token = tokens[prevNewIdx + 1 + k];
			aligned[prevNewIdx + 1 + k] = {
				text: token.text,
				startMs: oldWord.startMs,
				endMs: oldWord.endMs,
				...(prevNewIdx + 1 + k > 0 && token.leadingSpace ? { leadingSpace: true } : {}),
			};
		}
	} else if (tailNewCount > 0) {
		fillGap(prevNewIdx + 1, n, prevEndMs, cueEndMs);
	}

	return clampMonotonicWords(aligned, cueStartMs, cueEndMs);
}

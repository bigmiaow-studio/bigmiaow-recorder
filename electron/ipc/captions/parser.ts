import type {
	CaptionCuePayload,
	CaptionWordPayload,
	WhisperJsonSegment,
	WhisperJsonToken,
} from "../types";

const SPECIAL_WHISPER_TOKEN = /^\[_[^\]]+\]$/;
const PUA_BYTE_BASE = 0xe000;
const PUA_BYTE_MIN = 0xe080;
const PUA_BYTE_MAX = 0xe0ff;
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/**
 * Tag raw bytes >= 0x80 as PUA code points (U+E080..U+E0FF) so JSON.parse can
 * succeed without destroying split multi-byte UTF-8 sequences inside token strings.
 */
function tagRawHighBytes(buffer: Buffer): string {
	const parts: string[] = [];
	let asciiStart = 0;
	for (let index = 0; index < buffer.length; index += 1) {
		const byte = buffer[index];
		if (byte >= 0x80) {
			if (index > asciiStart) {
				parts.push(buffer.toString("ascii", asciiStart, index));
			}
			parts.push(`\\uE0${byte.toString(16).padStart(2, "0")}`);
			asciiStart = index + 1;
		}
	}
	if (asciiStart < buffer.length) {
		parts.push(buffer.toString("ascii", asciiStart));
	}
	return parts.join("");
}

function taggedStringToBytes(value: string): Buffer {
	const chunks: Buffer[] = [];
	for (const char of value) {
		const code = char.codePointAt(0) ?? 0;
		if (code >= PUA_BYTE_MIN && code <= PUA_BYTE_MAX) {
			chunks.push(Buffer.from([code - PUA_BYTE_BASE]));
		} else {
			chunks.push(Buffer.from(char, "utf8"));
		}
	}
	return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

function decodeTaggedUtf8String(value: string): string {
	return taggedStringToBytes(value).toString("utf8");
}

function expectedUtf8SequenceLength(leadByte: number): number | null {
	if (leadByte >= 0xc2 && leadByte <= 0xdf) return 2;
	if (leadByte >= 0xe0 && leadByte <= 0xef) return 3;
	if (leadByte >= 0xf0 && leadByte <= 0xf4) return 4;
	return null;
}

/**
 * Return the length of the prefix containing complete UTF-8 sequences, holding
 * back a valid trailing incomplete sequence (1..3 bytes) so it can merge with
 * the next BPE token. Corrupted lone bytes are flushed rather than stalled.
 */
function findCompleteUtf8PrefixLength(bytes: Buffer): number {
	const minIndex = Math.max(0, bytes.length - 3);
	for (let index = bytes.length - 1; index >= minIndex; index -= 1) {
		const byte = bytes[index];
		if ((byte & 0xc0) === 0x80) {
			continue;
		}
		const expected = expectedUtf8SequenceLength(byte);
		if (expected !== null && bytes.length - index < expected) {
			return index;
		}
		return bytes.length;
	}
	return bytes.length;
}

function reassembleSplitUtf8Tokens(tokens: unknown): unknown {
	if (!Array.isArray(tokens)) {
		return tokens;
	}
	const output: unknown[] = [];
	let carryBytes: Buffer = Buffer.alloc(0);
	let carryStartMs: number | null = null;
	let lastEndMs: number | null = null;

	const flushCarry = () => {
		if (carryBytes.length === 0) return;
		const endMs = lastEndMs ?? carryStartMs;
		const startMs = carryStartMs ?? endMs;
		output.push({
			text: carryBytes.toString("utf8"),
			...(startMs !== null && endMs !== null
				? { offsets: { from: startMs, to: endMs } }
				: {}),
		});
		carryBytes = Buffer.alloc(0);
		carryStartMs = null;
	};

	for (const token of tokens) {
		if (!token || typeof token !== "object") {
			continue;
		}
		const tokenData = token as WhisperJsonToken;
		const rawText = typeof tokenData.text === "string" ? tokenData.text : "";
		const tokenFrom = isFiniteNumber(tokenData.offsets?.from)
			? Math.round(tokenData.offsets.from)
			: null;
		const tokenTo = isFiniteNumber(tokenData.offsets?.to)
			? Math.round(tokenData.offsets.to)
			: null;

		if (SPECIAL_WHISPER_TOKEN.test(rawText)) {
			flushCarry();
			output.push(tokenData);
			if (tokenTo !== null) lastEndMs = tokenTo;
			continue;
		}
		if (!rawText) {
			continue;
		}

		const tokenBytes = taggedStringToBytes(rawText);
		const combined =
			carryBytes.length > 0 ? Buffer.concat([carryBytes, tokenBytes]) : tokenBytes;
		const completeLen = findCompleteUtf8PrefixLength(combined);

		if (completeLen > 0) {
			const emittedStart = carryStartMs ?? tokenFrom;
			const emittedEnd = tokenTo ?? lastEndMs ?? emittedStart;
			output.push({
				...tokenData,
				text: combined.subarray(0, completeLen).toString("utf8"),
				...(emittedStart !== null && emittedEnd !== null
					? { offsets: { from: emittedStart, to: emittedEnd } }
					: {}),
			});
			carryStartMs = null;
		}

		if (completeLen < combined.length) {
			carryBytes = combined.subarray(completeLen);
			carryStartMs = completeLen > 0 ? (tokenTo ?? tokenFrom) : (carryStartMs ?? tokenFrom);
		} else {
			carryBytes = Buffer.alloc(0);
		}

		if (tokenTo !== null) {
			lastEndMs = tokenTo;
		}
	}

	flushCarry();
	return output;
}

function decodeWhisperJsonContent(content: string | Buffer): {
	parsed: { transcription?: unknown };
	hasTaggedBytes: boolean;
} {
	if (Buffer.isBuffer(content)) {
		try {
			const utf8 = utf8FatalDecoder.decode(content);
			return {
				parsed: JSON.parse(utf8) as { transcription?: unknown },
				hasTaggedBytes: false,
			};
		} catch {
			const tagged = tagRawHighBytes(content);
			return {
				parsed: JSON.parse(tagged) as { transcription?: unknown },
				hasTaggedBytes: true,
			};
		}
	}
	return {
		parsed: JSON.parse(content) as { transcription?: unknown },
		hasTaggedBytes: false,
	};
}

export function buildCaptionTextFromWords(words: CaptionWordPayload[]): string {
	return words
		.map((word, index) => `${index > 0 && word.leadingSpace ? " " : ""}${word.text}`)
		.join("")
		.trim();
}

export function parseWhisperJsonWords(tokens: unknown): CaptionWordPayload[] {
	if (!Array.isArray(tokens)) {
		return [];
	}

	const words: CaptionWordPayload[] = [];
	let nextLeadingSpace = false;
	let textOffset = 0;
	const tokenText = (token: unknown): string => {
		if (!token || typeof token !== "object") return "";
		const text = (token as WhisperJsonToken).text;
		return typeof text === "string" && !/^\[_[^\]]+\]$/.test(text) ? text : "";
	};
	const transcript = tokens.map(tokenText).join("");
	// Spaces do not delimit words in these scripts. Split only where a linguistic
	// boundary also coincides with an actual timestamped token boundary; never
	// invent timing for several words emitted inside the same model token.
	const unspaced =
		/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u.test(
			transcript,
		);
	const wordBoundaries = unspaced
		? new Set(
				Array.from(
					new Intl.Segmenter(undefined, { granularity: "word" }).segment(transcript),
				)
					.filter((segment) => segment.isWordLike)
					.map((segment) => segment.index),
			)
		: new Set<number>();

	for (const token of tokens) {
		if (!token || typeof token !== "object") {
			continue;
		}

		const tokenData = token as WhisperJsonToken;
		const tokenText = typeof tokenData.text === "string" ? tokenData.text : "";
		if (!tokenText || /^\[_[^\]]+\]$/.test(tokenText)) {
			continue;
		}

		const tokenStartMs = isFiniteNumber(tokenData.offsets?.from)
			? Math.round(tokenData.offsets.from)
			: null;
		const tokenEndMs = isFiniteNumber(tokenData.offsets?.to)
			? Math.round(tokenData.offsets.to)
			: null;
		const parts = tokenText.match(/\s+|[^\s]+/g) ?? [];

		for (const part of parts) {
			const partOffset = textOffset;
			textOffset += part.length;
			if (/^\s+$/.test(part)) {
				nextLeadingSpace = words.length > 0;
				continue;
			}

			const previousWord = words.length > 0 ? words[words.length - 1] : null;
			if (previousWord && !nextLeadingSpace && /^\p{P}+$/u.test(part)) {
				previousWord.text += part;
				continue;
			}
			if (tokenStartMs == null || tokenEndMs == null || tokenEndMs <= tokenStartMs) return [];

			if (!previousWord || nextLeadingSpace || wordBoundaries.has(partOffset)) {
				words.push({
					text: part,
					startMs: tokenStartMs,
					endMs: tokenEndMs,
					...(words.length > 0 && nextLeadingSpace ? { leadingSpace: true } : {}),
				});
			} else {
				previousWord.text += part;
				previousWord.endMs = Math.max(previousWord.endMs, tokenEndMs);
			}

			nextLeadingSpace = false;
		}
	}

	return words.filter((word) => word.text.trim().length > 0);
}

export function parseWhisperJsonCues(content: string | Buffer): CaptionCuePayload[] {
	try {
		const { parsed, hasTaggedBytes } = decodeWhisperJsonContent(content);

		if (!Array.isArray(parsed.transcription)) {
			return [];
		}

		return parsed.transcription
			.map((segment, index) => {
				if (!segment || typeof segment !== "object") {
					return null;
				}

				const segmentData = segment as WhisperJsonSegment;
				const startMs = isFiniteNumber(segmentData.offsets?.from)
					? Math.round(segmentData.offsets.from)
					: null;
				const endMs = isFiniteNumber(segmentData.offsets?.to)
					? Math.round(segmentData.offsets.to)
					: null;
				const rawSegmentText = typeof segmentData.text === "string" ? segmentData.text : "";
				const segmentText = (
					hasTaggedBytes ? decodeTaggedUtf8String(rawSegmentText) : rawSegmentText
				).trim();

				if (startMs == null || endMs == null || endMs <= startMs) {
					return null;
				}

				const tokens = hasTaggedBytes
					? reassembleSplitUtf8Tokens(segmentData.tokens)
					: segmentData.tokens;
				const rawWords = parseWhisperJsonWords(tokens);
				const wordsText = rawWords.length > 0 ? buildCaptionTextFromWords(rawWords) : "";
				// Layer-2 guard: if a pre-decoded string caller handed us corrupted replacement
				// chars inside tokens while segment.text is clean, drop the broken words.
				const dropCorruptedWords =
					wordsText.includes("\uFFFD") &&
					segmentText.length > 0 &&
					!segmentText.includes("\uFFFD");
				const words = dropCorruptedWords ? [] : rawWords;
				const text = words.length > 0 ? wordsText : segmentText;

				if (!text) {
					return null;
				}

				return {
					id: `caption-${index + 1}`,
					startMs,
					endMs,
					text,
					...(words.length > 0 ? { words } : {}),
				};
			})
			.filter((cue): cue is CaptionCuePayload => cue != null);
	} catch (error) {
		console.warn("[auto-captions] Failed to parse Whisper JSON output:", error);
		return [];
	}
}

export function parseSrtTimestamp(value: string): number | null {
	const match = value.trim().match(/^(\d{2}):(\d{2}):(\d{2}),(\d{3})$/);
	if (!match) {
		return null;
	}

	const [, hours, minutes, seconds, milliseconds] = match;
	return (
		Number(hours) * 60 * 60 * 1000 +
		Number(minutes) * 60 * 1000 +
		Number(seconds) * 1000 +
		Number(milliseconds)
	);
}

export function parseSrtCues(content: string): CaptionCuePayload[] {
	return content
		.split(/\r?\n\r?\n/)
		.map((block, index) => {
			const lines = block.split(/\r?\n/).map((line) => line.trim());
			const timingLine = lines.find((line) => line.includes("-->"));
			if (!timingLine) {
				return null;
			}

			const [rawStart, rawEnd] = timingLine.split("-->").map((part) => part.trim());
			const startMs = parseSrtTimestamp(rawStart);
			const endMs = parseSrtTimestamp(rawEnd);
			if (startMs == null || endMs == null || endMs <= startMs) {
				return null;
			}

			const text = lines
				.slice(lines.indexOf(timingLine) + 1)
				.filter((line) => line.length > 0)
				.join("\n")
				.trim();

			if (!text) {
				return null;
			}

			return {
				id: `caption-${index + 1}`,
				startMs,
				endMs,
				text,
			};
		})
		.filter((cue): cue is CaptionCuePayload => cue != null);
}

export function shouldRetryWhisperWithoutJson(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /(?:unknown|unrecognized|unsupported) (?:argument|option)[:\s=]+['"]?--?(?:ojf|output-json-full)\b/i.test(
		message,
	);
}

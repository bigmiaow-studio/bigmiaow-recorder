import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readWhisperCaptionOutput } from "./output";

let directory: string;
let output: string;
beforeEach(async () => {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-caption-output-"));
	output = path.join(directory, "speech");
	await fs.writeFile(`${output}.srt`, "1\n00:00:01,200 --> 00:00:02,400\nFallback speech\n");
});
afterEach(async () => {
	await fs.rm(directory, { recursive: true, force: true });
});
it.each([
	undefined,
	"invalid json",
	'{"transcription":[]}',
])("uses SRT when JSON is unusable: %s", async (json) => {
	if (json !== undefined) await fs.writeFile(`${output}.json`, json);
	const cues = await readWhisperCaptionOutput(output, true);
	expect(cues).toEqual([
		{ id: "caption-1", startMs: 1200, endMs: 2400, text: "Fallback speech" },
	]);
});
it("prefers valid JSON word timing", async () => {
	await fs.writeFile(
		`${output}.json`,
		JSON.stringify({
			transcription: [
				{
					offsets: { from: 1200, to: 2400 },
					text: "Timed speech",
					tokens: [
						{ text: "Timed", offsets: { from: 1200, to: 1800 } },
						{ text: " speech", offsets: { from: 1800, to: 2400 } },
					],
				},
			],
		}),
	);
	const cues = await readWhisperCaptionOutput(output, true);
	expect(cues[0].text).toBe("Timed speech");
	expect(cues[0].words).toHaveLength(2);
	expect(cues[0].words?.[1].startMs).toBe(1800);
});
it("still surfaces missing subtitle output", async () => {
	await fs.rm(`${output}.srt`);
	await expect(readWhisperCaptionOutput(output, false)).rejects.toMatchObject({ code: "ENOENT" });
});

it("reads raw Whisper JSON bytes and reassembles split UTF-8 Chinese characters", async () => {
	const raw = Buffer.concat([
		Buffer.from(
			'{"transcription":[{"offsets":{"from":0,"to":2000},"text":"大喵。","tokens":[{"text":"大","offsets":{"from":0,"to":700}},{"text":"',
			"utf8",
		),
		Buffer.from("e596", "hex"),
		Buffer.from('","offsets":{"from":700,"to":1300}},{"text":"', "utf8"),
		Buffer.from("b5", "hex"),
		Buffer.from(
			'","offsets":{"from":1300,"to":1900}},{"text":"。","offsets":{"from":1900,"to":2000}}]}]}',
			"utf8",
		),
	]);
	await fs.writeFile(`${output}.json`, raw);
	const cues = await readWhisperCaptionOutput(output, true);
	expect(cues).toHaveLength(1);
	expect(cues[0].text).toBe("大喵。");
	expect(cues[0].words).toEqual([
		{ text: "大", startMs: 0, endMs: 700 },
		{ text: "喵。", startMs: 700, endMs: 1900 },
	]);
});

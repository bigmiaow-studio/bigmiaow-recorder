import fs from "node:fs/promises";
import { parseSrtCues, parseWhisperJsonCues } from "./parser";

/** Older Whisper builds may emit SRT without the requested word-timing JSON. */
export async function readWhisperCaptionOutput(outputBase: string, jsonEnabled: boolean) {
	if (jsonEnabled) {
		let json: Buffer | string = "";
		try {
			// Read raw bytes because byte-level BPE Whisper models (e.g. large-v3-turbo)
			// can split a single UTF-8 character across consecutive JSON token strings.
			json = await fs.readFile(`${outputBase}.json`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const timed = json && json.length > 0 ? parseWhisperJsonCues(json) : [];
		if (timed.length) return timed;
		console.warn("[auto-captions] No usable JSON timing output; falling back to SRT.");
	}
	return parseSrtCues(await fs.readFile(`${outputBase}.srt`, "utf8"));
}

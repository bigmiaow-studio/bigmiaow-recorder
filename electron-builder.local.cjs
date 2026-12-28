const { readFileSync } = require("node:fs");
const path = require("node:path");
const JSON5 = require("json5");

/**
 * Local macOS development bundle configuration.
 *
 * Uses a dedicated Bundle ID (`com.bigmiaow.recorder.dev`) and signs with the
 * developer's local Apple Development certificate so macOS TCC (Screen Recording,
 * Microphone, Accessibility) binds to a stable Designated Requirement and
 * persists across rebuilds without touching Terminal/IDE permissions or
 * colliding with upstream Recordly (`dev.recordly.app`).
 */
module.exports = function localMacConfiguration() {
	const base = JSON5.parse(readFileSync(path.join(__dirname, "electron-builder.json5"), "utf8"));
	return {
		...base,
		appId: "com.bigmiaow.recorder.dev",
		productName: "BigMiaow Recorder Dev",
		npmRebuild: false,
		beforePack: null,
		artifactBuildCompleted: null,
		directories: {
			...base.directories,
			output: "release/local",
		},
		extraResources: [
			{ from: ".tmp/recordly-mcp", to: "recordly-mcp" },
			{ from: "public/wallpapers", to: "assets/wallpapers" },
		],
		mac: {
			...base.mac,
			notarize: false,
			extendInfo: {
				...base.mac.extendInfo,
				NSAudioCaptureUsageDescription:
					"BigMiaow Recorder Dev needs audio capture permission to record system audio.",
				NSCameraUsageDescription:
					"BigMiaow Recorder Dev needs camera access to record webcam video.",
				NSMicrophoneUsageDescription:
					"BigMiaow Recorder Dev needs microphone access to record voice audio.",
			},
			target: [
				{
					target: "dir",
					arch: ["arm64"],
				},
			],
			extraResources: [
				{ from: "node_modules/ffprobe-static/bin/darwin/arm64/ffprobe", to: "ffprobe" },
			],
		},
	};
};

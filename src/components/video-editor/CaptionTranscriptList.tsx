import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	ArrowCounterClockwise,
	ArrowsMerge,
	MagicWand,
	Pen,
	Plus,
	Scissors,
	TranslateIcon,
	Trash,
} from "@/components/ui/icons";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { loadLlmBridgeConfig } from "@/shared/llmBridgeSettings";
import { type CaptionRetimeSpan, canSplitCue, compatibleCaptionTracks } from "./captionOps";
import { getCaptionTrackInfo, variants } from "./captionTracks";
import {
	type CaptionCutSelection,
	createWholeCueCutSelection,
	hasValidWordTimings,
	resolveCaptionTextCutSelection,
	resolveCaptionWordRangeCutSelection,
} from "./captionVideoCut";
import { type CaptionCue, canCueDriveVideoCut, resolveCaptionCueSource } from "./types";

interface CaptionTranscriptListProps {
	cues: CaptionCue[];
	selectedCaptionId: string | null;
	currentTimeMs: number;
	isPlaying: boolean;
	canUndo: boolean;
	onSelectCaption: (id: string | null) => void;
	onBeginCaptionEdit: (id: string) => void;
	onCaptionTextEdit: (id: string, text: string) => void;
	onCaptionRetime: (id: string, span: CaptionRetimeSpan) => void;
	onCaptionSplit: (id: string, atMs: number) => void;
	onCaptionMerge: (idA: string, idB: string) => void;
	onCaptionDelete: (id: string) => void;
	onCaptionCutVideo?: (cueId: string, selection: CaptionCutSelection) => boolean;
	onCaptionSwitchTrack?: (language: string) => void;
	onCaptionApplyProofread?: (items: Array<{ id: string; text: string }>) => void;
	onCaptionApplyTranslation?: (
		targetLanguage: string,
		items: Array<{ id: string; text: string }>,
	) => void;
	onCaptionAddAtCurrentTime?: () => void;
	onUndo?: () => void;
	onOpenSettingsTab?: () => void;
}

function clampNumber(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function formatCompactTimecode(ms: number): string {
	const safeMs = Math.max(0, Math.round(ms));
	const minutes = Math.floor(safeMs / 60_000);
	const seconds = Math.floor((safeMs % 60_000) / 1_000);
	const centis = Math.floor((safeMs % 1_000) / 10);
	return `${minutes}:${String(seconds).padStart(2, "0")}.${String(centis).padStart(2, "0")}`;
}

function parseTimecode(value: string): number | null {
	const match = value.trim().match(/^(?:(\d+):)?(\d{1,2})(?:\.(\d{1,3}))?$/);
	if (!match) return null;
	const minutes = match[1] ? Number.parseInt(match[1], 10) : 0;
	const seconds = Number.parseInt(match[2], 10);
	const millis = match[3] ? Number.parseInt(match[3].padEnd(3, "0"), 10) : 0;
	return (minutes * 60 + seconds) * 1_000 + millis;
}

function hasCjkText(cues: CaptionCue[]): boolean {
	const sample = cues
		.slice(0, 12)
		.map((cue) => variants(cue).find((v) => v.language === "original")?.text ?? cue.text)
		.join("");
	return /[\p{Script=Han}]/u.test(sample);
}

function getTrackLabel(language: string, originalIsCjk: boolean): string {
	if (language === "original") return originalIsCjk ? "中文 (原声)" : "原声";
	if (language === "en") return "English";
	if (language === "zh-CN" || language === "zh") return "中文";
	return language;
}

export function dismissActiveCaptionEditor(
	suppressBlurCommitRef: { current: boolean },
	activeElement?: { blur: () => void } | null,
	onCleared?: () => void,
): void {
	suppressBlurCommitRef.current = true;
	try {
		activeElement?.blur();
		onCleared?.();
	} finally {
		suppressBlurCommitRef.current = false;
	}
}

function getActiveCaptionEditorElement(): HTMLElement | null {
	if (typeof document === "undefined") return null;
	const el = document.activeElement;
	if (
		el instanceof HTMLElement &&
		(el.hasAttribute("data-caption-text-editor") || el.hasAttribute("data-caption-time-editor"))
	) {
		return el;
	}
	return null;
}

type TranscriptMode = "word-cut" | "text";

interface CueRowProps {
	cue: CaptionCue;
	nextCue?: CaptionCue;
	isSelected: boolean;
	isPlayingActive: boolean;
	isOriginalTrack: boolean;
	transcriptMode: TranscriptMode;
	currentTimeMs: number;
	suppressBlurCommitRef: MutableRefObject<boolean>;
	onDismissActiveEditor: () => void;
	onSelect: (id: string) => void;
	onBeginEdit: (id: string) => void;
	onTextEdit: (id: string, text: string) => void;
	onRetime: (id: string, span: CaptionRetimeSpan) => void;
	onSplit: (id: string, atMs: number) => void;
	onMerge: (idA: string, idB: string) => void;
	onDelete: (id: string) => void;
	onCutVideo?: (cueId: string, selection: CaptionCutSelection) => boolean;
	registerRowRef: (id: string, node: HTMLDivElement | null) => void;
	onEditingChange: (editing: boolean) => void;
}

function CueRow({
	cue,
	nextCue,
	isSelected,
	isPlayingActive,
	isOriginalTrack,
	transcriptMode,
	currentTimeMs,
	suppressBlurCommitRef,
	onDismissActiveEditor,
	onSelect,
	onBeginEdit,
	onTextEdit,
	onRetime,
	onSplit,
	onMerge,
	onDelete,
	onCutVideo,
	registerRowRef,
	onEditingChange,
}: CueRowProps) {
	const [draftText, setDraftText] = useState(cue.text);
	const [editingText, setEditingText] = useState(false);
	const [inlineTextOverride, setInlineTextOverride] = useState(false);
	const [dragRange, setDragRange] = useState<{ startIdx: number; endIdx: number } | null>(null);
	const dragRef = useRef<{ startIdx: number; endIdx: number; pointerId: number } | null>(null);
	const dragCleanupRef = useRef<(() => void) | null>(null);
	const [shiftAnchor, setShiftAnchor] = useState<number | null>(null);
	const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
	const [selection, setSelection] = useState<{ start: number; end: number }>({
		start: 0,
		end: 0,
	});
	const [editingTimeField, setEditingTimeField] = useState<"start" | "end" | null>(null);
	const [timeDraft, setTimeDraft] = useState("");
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const cueSource = resolveCaptionCueSource(cue);
	const allowVideoCut = canCueDriveVideoCut(cue);
	const validWords = useMemo(() => hasValidWordTimings(cue.words), [cue.words]);
	const showWordChips =
		isSelected &&
		transcriptMode === "word-cut" &&
		isOriginalTrack &&
		allowVideoCut &&
		validWords &&
		Boolean(onCutVideo) &&
		!inlineTextOverride;
	const cancelTextRef = useRef(false);
	const cancelTimeRef = useRef(false);

	const cancelActiveDrag = useCallback(() => {
		const cleanup = dragCleanupRef.current;
		dragCleanupRef.current = null;
		dragRef.current = null;
		cleanup?.();
		setDragRange(null);
	}, []);

	useEffect(() => {
		if (!isSelected || transcriptMode !== "word-cut") {
			setInlineTextOverride(false);
		}
	}, [isSelected, transcriptMode]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: Reset transient chip gesture state whenever cue identity, word list, or chip visibility changes.
	useEffect(() => {
		cancelActiveDrag();
		setShiftAnchor(null);
		setHoveredIdx(null);
	}, [cancelActiveDrag, cue.id, cue.words, isSelected, showWordChips]);

	useEffect(() => () => cancelActiveDrag(), [cancelActiveDrag]);

	const commitWordRangeCut = useCallback(
		(startIndex: number, endIndex: number) => {
			if (!onCutVideo || !allowVideoCut || !isOriginalTrack) return;
			const resolved = resolveCaptionWordRangeCutSelection(cue, startIndex, endIndex);
			if (resolved.kind === "unsupported") return;
			onDismissActiveEditor();
			onCutVideo(cue.id, resolved);
		},
		[allowVideoCut, cue, isOriginalTrack, onCutVideo, onDismissActiveEditor],
	);
	const commitWordRangeCutRef = useRef(commitWordRangeCut);
	commitWordRangeCutRef.current = commitWordRangeCut;

	const startWordDrag = useCallback(
		(index: number, pointerId: number) => {
			cancelActiveDrag();
			const range = { startIdx: index, endIdx: index, pointerId };
			dragRef.current = range;
			setDragRange({ startIdx: index, endIdx: index });

			const handlePointerUp = (upEvent: PointerEvent) => {
				if (upEvent.pointerId !== pointerId) return;
				const active = dragRef.current;
				cancelActiveDrag();
				if (active) {
					commitWordRangeCutRef.current(active.startIdx, active.endIdx);
				}
			};
			const handlePointerCancel = (cancelEvent: PointerEvent) => {
				if (cancelEvent.pointerId !== pointerId) return;
				cancelActiveDrag();
			};
			const handleWindowBlur = () => {
				cancelActiveDrag();
				setShiftAnchor(null);
			};
			const handleKeyDown = (keyEvent: KeyboardEvent) => {
				if (keyEvent.key !== "Escape") return;
				cancelActiveDrag();
				setShiftAnchor(null);
			};

			window.addEventListener("pointerup", handlePointerUp);
			window.addEventListener("pointercancel", handlePointerCancel);
			window.addEventListener("blur", handleWindowBlur);
			window.addEventListener("keydown", handleKeyDown);
			dragCleanupRef.current = () => {
				window.removeEventListener("pointerup", handlePointerUp);
				window.removeEventListener("pointercancel", handlePointerCancel);
				window.removeEventListener("blur", handleWindowBlur);
				window.removeEventListener("keydown", handleKeyDown);
			};
		},
		[cancelActiveDrag],
	);

	useEffect(() => {
		if (shiftAnchor === null) return;
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				setShiftAnchor(null);
			}
		};
		const handleWindowBlur = () => setShiftAnchor(null);
		window.addEventListener("keydown", handleKeyDown);
		window.addEventListener("blur", handleWindowBlur);
		return () => {
			window.removeEventListener("keydown", handleKeyDown);
			window.removeEventListener("blur", handleWindowBlur);
		};
	}, [shiftAnchor]);

	const wordCount = cue.words?.length ?? 0;
	const previewRange = useMemo<[number, number] | null>(() => {
		if (wordCount === 0) return null;
		let raw: [number, number] | null = null;
		if (dragRange) {
			raw = [
				Math.min(dragRange.startIdx, dragRange.endIdx),
				Math.max(dragRange.startIdx, dragRange.endIdx),
			];
		} else if (shiftAnchor !== null && hoveredIdx !== null) {
			raw = [Math.min(shiftAnchor, hoveredIdx), Math.max(shiftAnchor, hoveredIdx)];
		} else if (shiftAnchor !== null) {
			raw = [shiftAnchor, shiftAnchor];
		} else if (hoveredIdx !== null) {
			raw = [hoveredIdx, hoveredIdx];
		}
		if (!raw || raw[0] < 0 || raw[1] >= wordCount) return null;
		return raw;
	}, [dragRange, hoveredIdx, shiftAnchor, wordCount]);
	const dragStartWord =
		dragRange && previewRange && cue.words ? cue.words[previewRange[0]] : undefined;
	const dragEndWord =
		dragRange && previewRange && cue.words ? cue.words[previewRange[1]] : undefined;

	useEffect(() => {
		if (!editingText) {
			setDraftText(cue.text);
		}
	}, [cue.text, editingText]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: Re-measure height on every draft change or edit entry.
	useEffect(() => {
		const el = textareaRef.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${el.scrollHeight}px`;
	}, [draftText, editingText, inlineTextOverride]);

	const commitText = useCallback(() => {
		if (cancelTextRef.current || suppressBlurCommitRef.current) {
			cancelTextRef.current = false;
			setDraftText(cue.text);
			setEditingText(false);
			setInlineTextOverride(false);
			onEditingChange(false);
			return;
		}
		const normalized = draftText.trim();
		if (normalized && normalized !== cue.text) {
			onTextEdit(cue.id, normalized);
		} else {
			setDraftText(cue.text);
		}
		setEditingText(false);
		setInlineTextOverride(false);
		onEditingChange(false);
	}, [cue, draftText, onEditingChange, onTextEdit, suppressBlurCommitRef]);

	const beginTimeEdit = useCallback(
		(field: "start" | "end") => {
			setEditingTimeField(field);
			setTimeDraft(formatCompactTimecode(field === "start" ? cue.startMs : cue.endMs));
			onEditingChange(true);
		},
		[cue.endMs, cue.startMs, onEditingChange],
	);

	const commitTimeEdit = useCallback(() => {
		if (!editingTimeField) return;
		if (cancelTimeRef.current || suppressBlurCommitRef.current) {
			cancelTimeRef.current = false;
			setEditingTimeField(null);
			onEditingChange(false);
			return;
		}
		const parsed = parseTimecode(timeDraft);
		const nextStart = editingTimeField === "start" ? (parsed ?? cue.startMs) : cue.startMs;
		const nextEnd = editingTimeField === "end" ? (parsed ?? cue.endMs) : cue.endMs;
		if (
			parsed !== null &&
			nextEnd > nextStart &&
			(nextStart !== cue.startMs || nextEnd !== cue.endMs)
		) {
			onRetime(cue.id, { startMs: nextStart, endMs: nextEnd });
		}
		setEditingTimeField(null);
		onEditingChange(false);
	}, [
		cue.endMs,
		cue.id,
		cue.startMs,
		editingTimeField,
		onEditingChange,
		onRetime,
		suppressBlurCommitRef,
		timeDraft,
	]);

	const updateSelection = useCallback((target: HTMLTextAreaElement) => {
		setSelection({
			start: target.selectionStart ?? 0,
			end: target.selectionEnd ?? 0,
		});
	}, []);

	const cutPreview = useMemo(() => {
		if (!isOriginalTrack || !allowVideoCut || showWordChips || !editingText) return null;
		const resolved = resolveCaptionTextCutSelection(cue, selection.start, selection.end);
		return resolved.kind === "head" || resolved.kind === "tail" || resolved.kind === "middle"
			? resolved
			: null;
	}, [
		allowVideoCut,
		cue,
		editingText,
		isOriginalTrack,
		selection.end,
		selection.start,
		showWordChips,
	]);

	const handleCutClick = useCallback(() => {
		if (!onCutVideo || !allowVideoCut) return;
		const selectionToCut = cutPreview ?? createWholeCueCutSelection(cue);
		onDismissActiveEditor();
		setEditingText(false);
		setInlineTextOverride(false);
		onEditingChange(false);
		setDraftText(cue.text);
		onCutVideo(cue.id, selectionToCut);
	}, [allowVideoCut, cue, cutPreview, onCutVideo, onDismissActiveEditor, onEditingChange]);

	const canSplit = canSplitCue(cue);
	const canMerge = Boolean(nextCue && compatibleCaptionTracks(cue, nextCue));

	return (
		<div
			ref={(node) => registerRowRef(cue.id, node)}
			data-caption-row-id={cue.id}
			className={cn(
				"group relative rounded-lg border border-transparent border-l-2 px-2 py-2 transition-colors",
				isSelected
					? "border-border/80 border-l-accent bg-accent/10"
					: isPlayingActive
						? "border-l-accent/80 bg-foreground/[0.06]"
						: "hover:bg-foreground/[0.035]",
			)}
		>
			<div className="flex items-start gap-2.5">
				{/* Left column: start / end timecodes */}
				<div className="flex w-[64px] shrink-0 flex-col gap-0.5 pt-0.5 font-mono text-[10px] leading-tight tabular-nums text-muted-foreground">
					{editingTimeField === "start" ? (
						<input
							type="text"
							data-caption-time-editor
							autoFocus
							value={timeDraft}
							onChange={(event) => setTimeDraft(event.target.value)}
							onBlur={commitTimeEdit}
							onKeyDown={(event) => {
								if (event.key === "Enter") {
									event.preventDefault();
									event.currentTarget.blur();
								} else if (event.key === "Escape") {
									cancelTimeRef.current = true;
									event.currentTarget.blur();
								}
							}}
							aria-label="开始时间"
							className="w-full rounded border border-accent/60 bg-background px-1 py-0.5 text-[10px] text-foreground outline-none"
						/>
					) : (
						<button
							type="button"
							title="单击跳播 · 双击修改开始时间"
							onClick={() => onSelect(cue.id)}
							onDoubleClick={(event) => {
								event.stopPropagation();
								beginTimeEdit("start");
							}}
							className="w-full rounded px-0.5 text-left hover:bg-foreground/[0.08] hover:text-foreground"
						>
							{formatCompactTimecode(cue.startMs)}
						</button>
					)}
					{editingTimeField === "end" ? (
						<input
							type="text"
							data-caption-time-editor
							autoFocus
							value={timeDraft}
							onChange={(event) => setTimeDraft(event.target.value)}
							onBlur={commitTimeEdit}
							onKeyDown={(event) => {
								if (event.key === "Enter") {
									event.preventDefault();
									event.currentTarget.blur();
								} else if (event.key === "Escape") {
									cancelTimeRef.current = true;
									event.currentTarget.blur();
								}
							}}
							aria-label="结束时间"
							className="w-full rounded border border-accent/60 bg-background px-1 py-0.5 text-[10px] text-foreground outline-none"
						/>
					) : (
						<button
							type="button"
							title="单击跳播 · 双击修改结束时间"
							onClick={() => onSelect(cue.id)}
							onDoubleClick={(event) => {
								event.stopPropagation();
								beginTimeEdit("end");
							}}
							className="w-full rounded px-0.5 text-left opacity-70 hover:bg-foreground/[0.08] hover:text-foreground hover:opacity-100"
						>
							{formatCompactTimecode(cue.endMs)}
						</button>
					)}
					{!allowVideoCut && (
						<span
							className="mt-0.5 inline-flex w-fit rounded bg-foreground/[0.06] px-1 py-px font-sans text-[9px] font-medium leading-tight text-muted-foreground"
							title={
								cueSource === "imported"
									? "导入的字幕未绑定语音时间，不支持同步剪视频"
									: "手动添加的字幕未绑定语音时间，不支持同步剪视频"
							}
						>
							{cueSource === "imported" ? "导入" : "手动"}
						</span>
					)}
				</div>

				{/* Right column: caption text or interactive word chips */}
				<div className="min-w-0 flex-1">
					{showWordChips && cue.words ? (
						<div className="flex flex-col gap-1">
							<div
								role="group"
								aria-label="点词剪视频"
								className="flex flex-wrap items-baseline gap-x-0.5 gap-y-1 px-0.5 py-0.5 select-none"
							>
								{cue.words.map((word, index) => {
									const inPreview =
										previewRange !== null &&
										index >= previewRange[0] &&
										index <= previewRange[1];
									return (
										<button
											key={`${cue.id}-word-${index}-${word.startMs}`}
											type="button"
											data-word-index={index}
											onPointerDown={(event) => {
												if (event.button !== 0) return;
												event.preventDefault();
												if (shiftAnchor !== null) {
													const anchor = shiftAnchor;
													setShiftAnchor(null);
													commitWordRangeCut(anchor, index);
													return;
												}
												if (event.shiftKey) {
													setShiftAnchor(index);
													return;
												}
												startWordDrag(index, event.pointerId);
											}}
											onPointerEnter={(event) => {
												setHoveredIdx(index);
												if (
													dragRef.current &&
													event.pointerId === dragRef.current.pointerId
												) {
													const next = {
														startIdx: dragRef.current.startIdx,
														endIdx: index,
														pointerId: dragRef.current.pointerId,
													};
													dragRef.current = next;
													setDragRange({
														startIdx: next.startIdx,
														endIdx: next.endIdx,
													});
												}
											}}
											onPointerLeave={() => {
												setHoveredIdx((cur) =>
													cur === index ? null : cur,
												);
											}}
											onKeyDown={(event) => {
												if (event.key === "Enter" || event.key === " ") {
													event.preventDefault();
													setShiftAnchor(null);
													commitWordRangeCut(index, index);
												}
											}}
											title={`点击剪掉「${word.text}」(${formatCompactTimecode(word.startMs)}–${formatCompactTimecode(word.endMs)}) · 按住拖扫或 Shift+点击可连续多选`}
											className={cn(
												"cursor-pointer rounded-md border px-1 py-0.5 text-[13px] leading-snug transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent",
												index > 0 && word.leadingSpace && "ml-0.5",
												inPreview
													? "border-danger/35 bg-danger/15 text-danger line-through"
													: "border-transparent bg-foreground/[0.045] text-foreground hover:border-danger/25 hover:bg-danger/10",
											)}
										>
											{word.text}
										</button>
									);
								})}
							</div>
							{dragRange && previewRange && dragStartWord && dragEndWord && (
								<p className="px-1 text-[10px] text-danger">
									松手剪掉 {previewRange[1] - previewRange[0] + 1} 个词 (-
									{((dragEndWord.endMs - dragStartWord.startMs) / 1000).toFixed(
										2,
									)}
									s) · Esc 取消
								</p>
							)}
							{!dragRange && shiftAnchor !== null && cue.words[shiftAnchor] && (
								<p className="flex items-center gap-1.5 px-1 text-[10px] text-muted-foreground">
									<span>
										已定起点「{cue.words[shiftAnchor].text}」，点击终点词合剪 ·
										Esc 取消
									</span>
									<button
										type="button"
										onClick={() => setShiftAnchor(null)}
										className="text-foreground underline underline-offset-2"
									>
										取消
									</button>
								</p>
							)}
						</div>
					) : isSelected || editingText ? (
						<div className="flex flex-col gap-1">
							<textarea
								ref={textareaRef}
								data-caption-text-editor
								rows={1}
								value={draftText}
								placeholder="输入字幕内容…"
								autoFocus={cue.text === "" || inlineTextOverride}
								onFocus={(event) => {
									onBeginEdit(cue.id);
									setEditingText(true);
									onEditingChange(true);
									updateSelection(event.currentTarget);
								}}
								onChange={(event) => {
									setDraftText(event.target.value);
									updateSelection(event.currentTarget);
								}}
								onSelect={(event) => updateSelection(event.currentTarget)}
								onMouseUp={(event) => updateSelection(event.currentTarget)}
								onKeyUp={(event) => updateSelection(event.currentTarget)}
								onBlur={commitText}
								onKeyDown={(event) => {
									if (event.key === "Enter" && !event.shiftKey) {
										event.preventDefault();
										event.currentTarget.blur();
									} else if (event.key === "Escape") {
										cancelTextRef.current = true;
										setDraftText(cue.text);
										event.currentTarget.blur();
									}
								}}
								className="w-full resize-none overflow-hidden rounded bg-transparent px-1 py-0.5 text-[13px] leading-snug text-foreground outline-none ring-1 ring-transparent focus:bg-background/70 focus:ring-accent/60"
							/>
							{isSelected &&
								transcriptMode === "word-cut" &&
								isOriginalTrack &&
								allowVideoCut &&
								!validWords && (
									<p className="px-1 text-[10px] text-muted-foreground">
										该句缺少词级时间戳，仅支持整句剪掉视频或编辑文字
									</p>
								)}
						</div>
					) : (
						<button
							type="button"
							onClick={() => onSelect(cue.id)}
							className={cn(
								"w-full rounded px-1 py-0.5 text-left text-[13px] leading-snug whitespace-pre-wrap break-words",
								cue.text ? "text-foreground" : "italic text-muted-foreground",
							)}
						>
							{cue.text || "（空字幕，点击编辑）"}
						</button>
					)}
				</div>
			</div>

			{isSelected && (
				<div className="mt-2 flex flex-wrap items-center gap-1 border-t border-border/50 pt-2 pl-[74px]">
					{showWordChips && (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							onClick={() => setInlineTextOverride(true)}
							className="h-7 gap-1 px-2 text-[11px]"
							title="临时切换为文本框修改这句文字（不会误剪视频）"
						>
							<Pen className="size-3" />
							改文字
						</Button>
					)}
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={!canSplit}
						onMouseDown={(event) => event.preventDefault()}
						onClick={() => {
							onDismissActiveEditor();
							onSplit(cue.id, clampNumber(currentTimeMs, cue.startMs, cue.endMs));
						}}
						className="h-7 gap-1 px-2 text-[11px]"
						title={canSplit ? "在播放头附近拆分为两句" : "至少需要两个词才能拆分"}
					>
						<Scissors className="size-3" />
						拆分
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={!canMerge}
						onMouseDown={(event) => event.preventDefault()}
						onClick={() => {
							if (!nextCue) return;
							onDismissActiveEditor();
							onMerge(cue.id, nextCue.id);
						}}
						className="h-7 gap-1 px-2 text-[11px]"
						title={canMerge ? "与下一句合并" : "没有可合并的下一句"}
					>
						<ArrowsMerge className="size-3" />
						合并
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onMouseDown={(event) => event.preventDefault()}
						onClick={() => {
							onDismissActiveEditor();
							onDelete(cue.id);
						}}
						className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
						title="仅删除字幕文字，不裁剪视频画面"
					>
						<Trash className="size-3" />
						仅删字幕
					</Button>
					{onCutVideo && (
						<Button
							type="button"
							variant="destructive-soft"
							size="sm"
							disabled={!allowVideoCut}
							onMouseDown={(event) => event.preventDefault()}
							onClick={handleCutClick}
							className="h-7 gap-1 px-2 text-[11px]"
							title={
								!allowVideoCut
									? cueSource === "imported"
										? "导入的字幕未绑定语音时间，不支持同步剪视频"
										: "手动添加的字幕未绑定语音时间，不支持同步剪视频"
									: cutPreview
										? `剪掉选中${cutPreview.kind === "head" ? "句头" : cutPreview.kind === "tail" ? "句尾" : "句中"} (${formatCompactTimecode(cutPreview.cutSourceStartMs)}–${formatCompactTimecode(cutPreview.cutSourceEndMs)})，⌘Z 可撤销`
										: "删除此句并同步剪掉对应视频片段，⌘Z 可撤销"
							}
						>
							<Scissors className="size-3" />
							{showWordChips
								? "剪掉整句"
								: allowVideoCut && cutPreview
									? cutPreview.kind === "head"
										? "剪掉句头"
										: cutPreview.kind === "tail"
											? "剪掉句尾"
											: "剪掉选中"
									: "剪掉视频"}
						</Button>
					)}
				</div>
			)}
		</div>
	);
}

export function CaptionTranscriptList({
	cues,
	selectedCaptionId,
	currentTimeMs,
	isPlaying,
	canUndo,
	onSelectCaption,
	onBeginCaptionEdit,
	onCaptionTextEdit,
	onCaptionRetime,
	onCaptionSplit,
	onCaptionMerge,
	onCaptionDelete,
	onCaptionCutVideo,
	onCaptionSwitchTrack,
	onCaptionApplyProofread,
	onCaptionApplyTranslation,
	onCaptionAddAtCurrentTime,
	onUndo,
	onOpenSettingsTab,
}: CaptionTranscriptListProps) {
	const [busyMode, setBusyMode] = useState<"proofread" | "translate" | null>(null);
	const [transcriptMode, setTranscriptMode] = useState<TranscriptMode>("word-cut");
	const [isEditingRow, setIsEditingRow] = useState(false);
	const suppressBlurCommitRef = useRef(false);
	const dismissActiveEditor = useCallback(() => {
		dismissActiveCaptionEditor(suppressBlurCommitRef, getActiveCaptionEditorElement(), () =>
			setIsEditingRow(false),
		);
	}, []);
	const rowRefs = useRef(new Map<string, HTMLDivElement | null>());
	const pauseAutoScrollUntilRef = useRef(0);
	const lastScrolledCueIdRef = useRef<string | null>(null);

	const trackInfo = useMemo(() => getCaptionTrackInfo(cues), [cues]);
	const originalIsCjk = useMemo(() => hasCjkText(cues), [cues]);
	const targetTranslateLang = originalIsCjk ? "en" : "zh-CN";
	const translateLabel = targetTranslateLang === "en" ? "生成英文版" : "生成中文版";
	const isOriginalTrack = trackInfo.activeLanguage === "original";

	const activePlayingCueId = useMemo(() => {
		const hit = cues.find((cue) => currentTimeMs >= cue.startMs && currentTimeMs < cue.endMs);
		return hit?.id ?? null;
	}, [cues, currentTimeMs]);

	const registerRowRef = useCallback((id: string, node: HTMLDivElement | null) => {
		if (node) rowRefs.current.set(id, node);
		else rowRefs.current.delete(id);
	}, []);

	// Scroll to selected cue when selected from timeline
	useEffect(() => {
		if (!selectedCaptionId || isEditingRow) return;
		const node = rowRefs.current.get(selectedCaptionId);
		node?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}, [selectedCaptionId, isEditingRow]);

	// Auto-follow playback when playing and user isn't editing or scrolling
	useEffect(() => {
		if (
			!isPlaying ||
			isEditingRow ||
			!activePlayingCueId ||
			activePlayingCueId === lastScrolledCueIdRef.current
		) {
			return;
		}
		if (Date.now() < pauseAutoScrollUntilRef.current) return;
		lastScrolledCueIdRef.current = activePlayingCueId;
		rowRefs.current
			.get(activePlayingCueId)
			?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}, [activePlayingCueId, isEditingRow, isPlaying]);

	const runLlmAction = useCallback(
		async (mode: "proofread" | "translate") => {
			if (busyMode || cues.length === 0) return;
			const config = loadLlmBridgeConfig();
			if (!config.apiKey.trim()) {
				toast.warning("请先在「左侧字幕面板 → LLM Bridge 设置」中填写 API Key。");
				onOpenSettingsTab?.();
				return;
			}
			const postProcess = window.electronAPI?.postProcessCaptions;
			if (!postProcess) {
				toast.error("当前环境不支持 LLM Bridge 后处理 IPC。");
				return;
			}

			const payloadCues =
				mode === "translate"
					? cues.map((cue) => ({
							id: cue.id,
							text:
								variants(cue).find((v) => v.language === "original")?.text ??
								cue.text,
						}))
					: cues.map((cue) => ({ id: cue.id, text: cue.text }));

			setBusyMode(mode);
			try {
				const result = await postProcess({
					mode,
					...(mode === "translate" ? { targetLanguage: targetTranslateLang } : {}),
					cues: payloadCues,
					config,
				});
				if (!result.success || !result.items?.length) {
					toast.error(result.error || "LLM 处理失败，请稍后重试。");
					return;
				}
				if (mode === "proofread") {
					dismissActiveEditor();
					onCaptionApplyProofread?.(result.items);
					toast.success(`已完成 AI 纠错（${result.items.length} 句）· ⌘Z 可撤销`, {
						duration: 5000,
						...(onUndo ? { action: { label: "撤销", onClick: onUndo } } : {}),
					});
				} else {
					dismissActiveEditor();
					onCaptionApplyTranslation?.(targetTranslateLang, result.items);
					toast.success(
						`已生成${targetTranslateLang === "en" ? "英文版" : "中文版"}字幕（${result.items.length} 句）· ⌘Z 可撤销`,
						{
							duration: 5000,
							...(onUndo ? { action: { label: "撤销", onClick: onUndo } } : {}),
						},
					);
				}
			} catch (error) {
				toast.error(error instanceof Error ? error.message : String(error));
			} finally {
				setBusyMode(null);
			}
		},
		[
			busyMode,
			cues,
			dismissActiveEditor,
			onCaptionApplyProofread,
			onCaptionApplyTranslation,
			onOpenSettingsTab,
			onUndo,
			targetTranslateLang,
		],
	);

	return (
		<section
			className="flex flex-col gap-3"
			onWheel={() => {
				pauseAutoScrollUntilRef.current = Date.now() + 3_000;
			}}
		>
			{/* Sticky header: language track switcher + actions */}
			<div className="sticky top-0 z-10 flex flex-col gap-2 bg-transparent pb-2 backdrop-blur-sm">
				{cues.length > 0 && trackInfo.languages.length > 1 && (
					<div className="flex items-center gap-1 rounded-lg bg-foreground/[0.04] p-0.5">
						{trackInfo.languages.map((lang) => {
							const active = lang === trackInfo.activeLanguage;
							return (
								<button
									key={lang}
									type="button"
									onMouseDown={(event) => event.preventDefault()}
									onClick={() => {
										dismissActiveEditor();
										onCaptionSwitchTrack?.(lang);
									}}
									className={cn(
										"flex-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
										active
											? "bg-background text-foreground shadow-sm"
											: "text-muted-foreground hover:text-foreground",
									)}
								>
									{getTrackLabel(lang, originalIsCjk)}
								</button>
							);
						})}
					</div>
				)}

				<div className="flex flex-wrap items-center gap-1.5">
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={cues.length === 0 || busyMode !== null}
						onClick={() => void runLlmAction("proofread")}
						className="h-7 gap-1 px-2 text-[11px]"
						title="使用 LLM Bridge 对当前轨道进行错别字、术语与标点纠错"
					>
						<MagicWand className="size-3.5" />
						{busyMode === "proofread" ? "纠错中…" : "AI 纠错"}
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={cues.length === 0 || busyMode !== null}
						onClick={() => void runLlmAction("translate")}
						className="h-7 gap-1 px-2 text-[11px]"
						title={`基于原声字幕生成独立的${targetTranslateLang === "en" ? "英文" : "中文"}轨道`}
					>
						<TranslateIcon className="size-3.5" />
						{busyMode === "translate" ? "翻译中…" : translateLabel}
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={!onCaptionAddAtCurrentTime}
						onClick={() => onCaptionAddAtCurrentTime?.()}
						className="h-7 gap-1 px-2 text-[11px]"
						title="在当前播放位置新增一条字幕"
					>
						<Plus className="size-3.5" />
						新增
					</Button>
					{onCaptionCutVideo && isOriginalTrack && (
						<div
							role="group"
							aria-label="字幕交互模式"
							className="flex items-center gap-0.5 rounded-lg bg-foreground/[0.04] p-0.5"
						>
							<button
								type="button"
								aria-pressed={transcriptMode === "word-cut"}
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => {
									dismissActiveEditor();
									setTranscriptMode("word-cut");
								}}
								title="点字剪辑：选中原声字幕后，点击单个词或按住拖扫 / Shift+点击连续多词即可同步剪掉对应视频"
								className={cn(
									"inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors",
									transcriptMode === "word-cut"
										? "bg-background text-foreground shadow-sm"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								<Scissors className="size-3" />
								点字剪辑
							</button>
							<button
								type="button"
								aria-pressed={transcriptMode === "text"}
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => {
									dismissActiveEditor();
									setTranscriptMode("text");
								}}
								title="编辑文字：选中字幕直接进入文本框修改错别字，不会触发剪视频"
								className={cn(
									"inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors",
									transcriptMode === "text"
										? "bg-background text-foreground shadow-sm"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								<Pen className="size-3" />
								编辑文字
							</button>
						</div>
					)}
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={!canUndo || !onUndo}
						onClick={() => onUndo?.()}
						className="ml-auto h-7 gap-1 px-2 text-[11px]"
						title="撤销上一步操作 (⌘Z / Ctrl+Z)"
					>
						<ArrowCounterClockwise className="size-3.5" />
						撤销
					</Button>
				</div>
			</div>

			{cues.length === 0 ? (
				<div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border px-3 py-8 text-center">
					<p className="text-xs text-muted-foreground">
						还没有字幕，可以先去「左侧字幕面板」自动生成，或点上方「新增」手动添加。
					</p>
					{onOpenSettingsTab && (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							onClick={onOpenSettingsTab}
							className="h-8 text-xs"
						>
							去生成字幕
						</Button>
					)}
				</div>
			) : (
				<div className="flex flex-col gap-1">
					{cues.map((cue, index) => (
						<CueRow
							key={cue.id}
							cue={cue}
							nextCue={cues[index + 1]}
							isSelected={cue.id === selectedCaptionId}
							isPlayingActive={cue.id === activePlayingCueId}
							isOriginalTrack={isOriginalTrack}
							transcriptMode={transcriptMode}
							currentTimeMs={currentTimeMs}
							suppressBlurCommitRef={suppressBlurCommitRef}
							onDismissActiveEditor={dismissActiveEditor}
							onSelect={(id) => onSelectCaption(id)}
							onBeginEdit={onBeginCaptionEdit}
							onTextEdit={onCaptionTextEdit}
							onRetime={onCaptionRetime}
							onSplit={onCaptionSplit}
							onMerge={onCaptionMerge}
							onDelete={onCaptionDelete}
							onCutVideo={onCaptionCutVideo}
							registerRowRef={registerRowRef}
							onEditingChange={setIsEditingRow}
						/>
					))}
				</div>
			)}

			{cues.length > 0 && isOriginalTrack && (
				<p className="px-1 text-[10px] leading-relaxed text-muted-foreground">
					{transcriptMode === "word-cut"
						? "提示：「点字剪辑」模式下，选中原声字幕后单击某个词即可剪掉对应视频；按住拖扫或 Shift+点击起止词可连续多词合剪（Esc 取消）；点「改文字」或切到「编辑文字」可安心改错别字；误剪按 ⌘Z / Ctrl+Z 一键撤销。"
						: "提示：「编辑文字」模式下修改字幕不会误剪视频；也可拖选文字后点「剪掉句头 / 剪掉句尾 / 剪掉选中」显式剪辑，误剪按 ⌘Z / Ctrl+Z 一键撤销。"}
				</p>
			)}
		</section>
	);
}

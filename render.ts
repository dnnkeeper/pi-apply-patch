import path from "node:path";
import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import * as Diff from "diff";
import { extractPatchedPaths, normalizePatchText } from "./parse.js";
// Type-only: erased at runtime, so index.ts can import these renderers without a module cycle.
import type {
	ApplyPatchOperation,
	ApplyPatchPreview,
	ApplyPatchPreviewFile,
	ApplyPatchRenderState,
	ApplyPatchTheme,
	ApplyPatchThemeColor,
} from "./index.js";

export const PATCH_PREVIEW_MAX_LINES = 16;
export const PATCH_PREVIEW_MAX_CHARS = 4000;
const PATCH_PREVIEW_HEAD_LINES = 8;
const PATCH_PREVIEW_TAIL_LINES = PATCH_PREVIEW_MAX_LINES - PATCH_PREVIEW_HEAD_LINES - 1;
const PATCH_PREVIEW_TRUNCATION_MARKER = "…";
// Expanded output is the whole diff, but a huge patch must not push the conversation off screen.
const PATCH_EXPANDED_MAX_LINES = 400;
const PATCH_RENDER_INDENT = "  ";
const applyPatchRenderStates = new Map<string, ApplyPatchRenderState>();

function isChangedPreviewLine(line: string): boolean {
	return /^[+-]\s*\d+\s/.test(line);
}

function countWindowLines(lines: string[], start: number, end: number): number {
	return end - start + (start > 0 ? 1 : 0) + (end < lines.length ? 1 : 0);
}

function formatPreviewWindow(lines: string[], start: number, end: number): string {
	const previewLines = lines.slice(start, end);
	if (start > 0) {
		previewLines.unshift("…");
	}
	if (end < lines.length) {
		previewLines.push("…");
	}
	return previewLines.join("\n");
}

function createChangedHunkPreview(lines: string[]): string | undefined {
	const firstChangedLine = lines.findIndex(isChangedPreviewLine);
	if (firstChangedLine === -1) {
		return undefined;
	}

	let start = firstChangedLine;
	let end = firstChangedLine + 1;
	while (end < lines.length) {
		const line = lines[end];
		if (line === undefined || !isChangedPreviewLine(line)) {
			break;
		}
		end++;
	}

	const changedHunkEnd = end;
	while (end > start && countWindowLines(lines, start, end) > PATCH_PREVIEW_MAX_LINES) {
		end--;
	}

	while (countWindowLines(lines, start, end) < PATCH_PREVIEW_MAX_LINES) {
		const canAddBefore = start > 0;
		const canAddAfter = end < lines.length;
		if (!canAddBefore && !canAddAfter) {
			break;
		}

		const beforeContextLines = firstChangedLine - start;
		const afterContextLines = end - changedHunkEnd;
		if (canAddBefore && (!canAddAfter || beforeContextLines <= afterContextLines)) {
			start--;
		} else {
			end++;
		}
	}

	return formatPreviewWindow(lines, start, end);
}

function countLines(text: string): number {
	if (text.length === 0) {
		return 0;
	}
	let lines = 1;
	for (let index = 0; index < text.length; index++) {
		if (text.charCodeAt(index) === 10) {
			lines += 1;
		}
	}
	return lines;
}

function enforcePreviewCharLimit(preview: string): string {
	if (preview.length <= PATCH_PREVIEW_MAX_CHARS) {
		return preview;
	}

	return `${preview.slice(0, PATCH_PREVIEW_MAX_CHARS - PATCH_PREVIEW_TRUNCATION_MARKER.length).trimEnd()}${PATCH_PREVIEW_TRUNCATION_MARKER}`;
}

export function truncatePreview(text: string): string {
	if (text.length <= PATCH_PREVIEW_MAX_CHARS && countLines(text) <= PATCH_PREVIEW_MAX_LINES) {
		return text;
	}

	const lines = text.split("\n");
	const changedHunkPreview = createChangedHunkPreview(lines);
	const previewText =
		changedHunkPreview ??
		[...lines.slice(0, PATCH_PREVIEW_HEAD_LINES), "…", ...lines.slice(-PATCH_PREVIEW_TAIL_LINES)].join("\n");
	return enforcePreviewCharLimit(previewText);
}

const PATCH_PREVIEW_CONTEXT_LINES = 3;
// A preview must stay bounded even for a whole-file rewrite: the diff is display-only, and storing
// the full text of a large file in the tool result inflates the session without adding information.
const PATCH_PREVIEW_DIFF_MAX_LINES = 400;
const PATCH_PREVIEW_DIFF_MAX_CHARS = 50_000;
const PATCH_PREVIEW_MAX_LINE_CHARS = 500;

type PatchDiffRecord = {
	kind: "added" | "context" | "removed";
	line: string;
	lineNumber: number;
};

function createPatchDiff(oldContent: string, newContent: string): { diff: string; added: number; removed: number } {
	const parts = Diff.diffLines(oldContent, newContent);
	const oldLines = oldContent.split("\n");
	const newLines = newContent.split("\n");
	const lineNumWidth = String(Math.max(oldLines.length, newLines.length)).length;
	const records: PatchDiffRecord[] = [];
	let oldLineNum = 1;
	let newLineNum = 1;
	let added = 0;
	let removed = 0;

	for (const part of parts) {
		// CRLF files leave a trailing \r on every line. The TUI treats \r as a line break, which
		// renders an empty row after each diff line; normalize before building the display text.
		const rawLines = normalizePatchText(part.value).split("\n");
		if (rawLines[rawLines.length - 1] === "") {
			rawLines.pop();
		}

		for (const line of rawLines) {
			if (part.added) {
				records.push({ kind: "added", line, lineNumber: newLineNum });
				newLineNum++;
				added++;
				continue;
			}

			if (part.removed) {
				records.push({ kind: "removed", line, lineNumber: oldLineNum });
				oldLineNum++;
				removed++;
				continue;
			}

			records.push({ kind: "context", line, lineNumber: oldLineNum });
			oldLineNum++;
			newLineNum++;
		}
	}

	// Keep only the changed lines plus a few lines of context. Without this, editing line 4000 of a
	// 5000-line file stores and renders the whole file as context; the expanded TUI view then fills
	// its budget with unchanged lines and can hide the edit entirely.
	const included = new Uint8Array(records.length);
	let hasChanges = false;
	for (let index = 0; index < records.length; index++) {
		if (records[index]?.kind === "context") {
			continue;
		}
		hasChanges = true;
		const start = Math.max(0, index - PATCH_PREVIEW_CONTEXT_LINES);
		const end = Math.min(records.length - 1, index + PATCH_PREVIEW_CONTEXT_LINES);
		for (let contextIndex = start; contextIndex <= end; contextIndex++) {
			included[contextIndex] = 1;
		}
	}
	if (!hasChanges) {
		return { diff: "", added, removed };
	}

	const output: string[] = [];
	let usedChars = 0;
	let omitted = 0;
	let skipping = false;
	let truncated = false;
	for (let index = 0; index < records.length; index++) {
		if (included[index] !== 1) {
			skipping = true;
			continue;
		}

		const record = records[index];
		if (!record) {
			continue;
		}
		if (truncated) {
			omitted++;
			continue;
		}
		const sign = record.kind === "added" ? "+" : record.kind === "removed" ? "-" : " ";
		const line =
			record.line.length > PATCH_PREVIEW_MAX_LINE_CHARS
				? `${record.line.slice(0, PATCH_PREVIEW_MAX_LINE_CHARS - 1)}…`
				: record.line;
		const rendered = `${sign}${String(record.lineNumber).padStart(lineNumWidth, " ")} ${line}`;
		if (output.length >= PATCH_PREVIEW_DIFF_MAX_LINES - 1 || usedChars + rendered.length > PATCH_PREVIEW_DIFF_MAX_CHARS) {
			truncated = true;
			omitted++;
			continue;
		}
		if (skipping) {
			output.push(PATCH_PREVIEW_TRUNCATION_MARKER);
			usedChars += PATCH_PREVIEW_TRUNCATION_MARKER.length;
			skipping = false;
		}
		output.push(rendered);
		usedChars += rendered.length;
	}

	if (omitted > 0) {
		output.push(`${PATCH_PREVIEW_TRUNCATION_MARKER} ${omitted} more diff line(s)`);
	}

	return { diff: output.join("\n"), added, removed };
}

function formatLineCountSummary(added: number, removed: number): string {
	return `(+${added} -${removed})`;
}

function formatPatchFileSummary(file: ApplyPatchPreviewFile, cwd: string): string {
	return `${formatPatchFilePath(file, cwd)} ${formatLineCountSummary(file.added, file.removed)}`;
}

function formatPatchFileHeader(file: ApplyPatchPreviewFile, cwd: string): string {
	return `• ${formatPatchOperation(file.operation)} ${formatPatchFileSummary(file, cwd)}`;
}

function normalizeDisplayPath(filePath: string): string {
	return filePath.replaceAll(path.sep, "/");
}

export function displayPath(filePath: string, cwd: string): string {
	if (!path.isAbsolute(filePath)) {
		return normalizeDisplayPath(filePath);
	}

	const absoluteCwd = path.resolve(cwd);
	const relativePath = path.relative(absoluteCwd, filePath);
	if (
		relativePath === "" ||
		(!relativePath.startsWith(`..${path.sep}`) && relativePath !== ".." && !path.isAbsolute(relativePath))
	) {
		return normalizeDisplayPath(relativePath || ".");
	}

	return normalizeDisplayPath(filePath);
}

export function formatPatchFilePath(file: ApplyPatchPreviewFile, cwd: string = process.cwd()): string {
	const filePath = displayPath(file.filePath, cwd);
	if (!file.movePath) {
		return filePath;
	}
	return `${filePath} → ${displayPath(file.movePath, cwd)}`;
}

function formatPatchOperation(operation: ApplyPatchOperation): string {
	if (operation === "add") {
		return "Added";
	}
	if (operation === "delete") {
		return "Deleted";
	}
	return "Edited";
}

export function formatPatchPreview(
	preview: ApplyPatchPreview,
	cwd: string = process.cwd(),
	expanded: boolean = true,
): string {
	const lines: string[] = [];
	if (preview.files.length === 1) {
		const file = preview.files[0];
		if (file) {
			lines.push(formatPatchFileHeader(file, cwd));
			if (expanded && file.diff) {
				lines.push(
					...truncatePreview(file.diff)
						.split("\n")
						.map((line) => `  ${line}`),
				);
			}
		}
		return lines.join("\n");
	}

	const noun = "files";
	lines.push(`• Edited ${preview.files.length} ${noun} ${formatLineCountSummary(preview.added, preview.removed)}`);
	for (const file of preview.files) {
		lines.push(`  └ ${formatPatchFileSummary(file, cwd)}`);
		if (expanded && file.diff) {
			lines.push(
				...truncatePreview(file.diff)
					.split("\n")
					.map((line) => `    ${line}`),
			);
		}
	}
	return lines.join("\n");
}

// Bounds the per-call preview cache: a long session must not retain every patch text it ever saw.
const APPLY_PATCH_RENDER_STATE_LIMIT = 128;

function getApplyPatchRenderState(toolCallId: string, cwd: string, patchText: string): ApplyPatchRenderState {
	const existing = applyPatchRenderStates.get(toolCallId);
	if (existing && existing.cwd === cwd && existing.patchText === patchText) {
		return existing;
	}

	const nextState: ApplyPatchRenderState = { cwd, patchText, callText: formatInFlightCallText(patchText) };
	applyPatchRenderStates.set(toolCallId, nextState);
	if (applyPatchRenderStates.size > APPLY_PATCH_RENDER_STATE_LIMIT) {
		const oldest = applyPatchRenderStates.keys().next().value;
		if (oldest !== undefined) {
			applyPatchRenderStates.delete(oldest);
		}
	}
	return nextState;
}

export function clearApplyPatchRenderState(): void {
	applyPatchRenderStates.clear();
}

const IN_FLIGHT_PATH_LIMIT = 3;

export function formatInFlightCallText(patchText: string): string {
	const paths = extractPatchedPaths(patchText);
	if (paths.length === 0) {
		return "Patching";
	}
	const shown = paths.slice(0, IN_FLIGHT_PATH_LIMIT);
	const omitted = paths.length - shown.length;
	const suffix = omitted > 0 ? `, +${omitted} more` : "";
	if (paths.length === 1) {
		return `Patching ${paths[0]}`;
	}
	return `Patching ${paths.length} files: ${shown.join(", ")}${suffix}`;
}

type RenderableAddedDiffLine = { content: string; kind: "added"; lineNumber: string; sign: "+" };
type RenderableRemovedDiffLine = { content: string; kind: "removed"; lineNumber: string; sign: "-" };
type RenderableContextDiffLine = { content: string; kind: "context"; lineNumber: string; sign: " " };
type RenderableContentDiffLine = RenderableAddedDiffLine | RenderableContextDiffLine | RenderableRemovedDiffLine;
type RenderableDiffLine = RenderableContentDiffLine | { kind: "meta"; text: string };

function parseRenderableDiffLine(line: string): RenderableDiffLine {
	const match = line.match(/^([+\- ])(\s*\d+)\s(.*)$/);
	if (!match) {
		return { kind: "meta", text: line };
	}

	const sign = match[1];
	const lineNumber = match[2];
	if ((sign !== "+" && sign !== "-" && sign !== " ") || lineNumber === undefined) {
		return { kind: "meta", text: line };
	}

	const content = match[3] ?? "";
	if (sign === "+") {
		return { content, kind: "added", lineNumber, sign };
	}
	if (sign === "-") {
		return { content, kind: "removed", lineNumber, sign };
	}
	return { content, kind: "context", lineNumber, sign };
}

function replaceTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

function highlightDiffContent(content: string, filePath: string): string {
	const plainContent = replaceTabs(content);
	const language = getLanguageFromPath(filePath);
	try {
		const highlighted = highlightCode(plainContent, language);
		// Real Pi returns one string per line; tolerate a plain string from older/stubbed builds.
		return Array.isArray(highlighted) ? (highlighted[0] ?? plainContent) : highlighted;
	} catch {
		return plainContent;
	}
}

function renderInlineDiff(
	oldContent: string,
	newContent: string,
	theme: ApplyPatchTheme,
): { added: string; removed: string } {
	const parts = Diff.diffWords(replaceTabs(oldContent), replaceTabs(newContent));
	let added = "";
	let removed = "";
	let firstAdded = true;
	let firstRemoved = true;

	for (const part of parts) {
		if (part.added) {
			let value = part.value;
			if (firstAdded) {
				const leadingWhitespace = value.match(/^(\s*)/)?.[1] ?? "";
				added += leadingWhitespace;
				value = value.slice(leadingWhitespace.length);
				firstAdded = false;
			}
			if (value) {
				added += theme.inverse(value);
			}
			continue;
		}

		if (part.removed) {
			let value = part.value;
			if (firstRemoved) {
				const leadingWhitespace = value.match(/^(\s*)/)?.[1] ?? "";
				removed += leadingWhitespace;
				value = value.slice(leadingWhitespace.length);
				firstRemoved = false;
			}
			if (value) {
				removed += theme.inverse(value);
			}
			continue;
		}

		added += part.value;
		removed += part.value;
	}

	return { added, removed };
}

function renderDiffLine(
	line: RenderableContentDiffLine,
	filePath: string,
	theme: ApplyPatchTheme,
	contentOverride?: string,
): string {
	const lineNumber = theme.fg("muted", line.lineNumber);
	if (line.kind === "context") {
		return `${theme.fg("toolDiffContext", line.sign)}${lineNumber} ${highlightDiffContent(line.content, filePath)}`;
	}

	// Changed lines are painted with the diff color as a whole. Syntax colors would win over it and
	// hide the add/remove distinction, which is the one thing that must survive after a patch.
	const diffColor = line.kind === "added" ? "toolDiffAdded" : "toolDiffRemoved";
	const content = theme.fg(diffColor, replaceTabs(contentOverride ?? line.content));
	return `${theme.fg(diffColor, line.sign)}${lineNumber} ${content}`;
}

function renderDiff(diffText: string, filePath: string, theme: ApplyPatchTheme): string {
	// Defensive: previews stored by older versions may still carry CRLF endings.
	const parsedLines = normalizePatchText(diffText).split("\n").map(parseRenderableDiffLine);
	const rendered: string[] = [];
	let index = 0;

	while (index < parsedLines.length) {
		const line = parsedLines[index];
		if (!line) {
			index++;
			continue;
		}

		if (line.kind !== "removed") {
			rendered.push(
				line.kind === "meta"
					? theme.fg("toolDiffContext", line.text)
					: renderDiffLine(line, filePath, theme),
			);
			index++;
			continue;
		}

		const removedLines: RenderableRemovedDiffLine[] = [];
		while (parsedLines[index]?.kind === "removed") {
			const removedLine = parsedLines[index];
			if (removedLine?.kind === "removed") {
				removedLines.push(removedLine);
			}
			index++;
		}

		const addedLines: RenderableAddedDiffLine[] = [];
		while (parsedLines[index]?.kind === "added") {
			const addedLine = parsedLines[index];
			if (addedLine?.kind === "added") {
				addedLines.push(addedLine);
			}
			index++;
		}

		// Interleave only when the block is a one-to-one replacement, so the removed/added pairing is
		// visually obvious. Uneven blocks keep the diff order (all removals, then all additions).
		if (removedLines.length === addedLines.length) {
			for (let pairIndex = 0; pairIndex < removedLines.length; pairIndex++) {
				const removedLine = removedLines[pairIndex];
				const addedLine = addedLines[pairIndex];
				if (!removedLine || !addedLine) {
					continue;
				}

				const inline = renderInlineDiff(removedLine.content, addedLine.content, theme);
				rendered.push(renderDiffLine(removedLine, filePath, theme, inline.removed));
				rendered.push(renderDiffLine(addedLine, filePath, theme, inline.added));
			}
			continue;
		}

		for (const removedLine of removedLines) {
			rendered.push(renderDiffLine(removedLine, filePath, theme));
		}
		for (const addedLine of addedLines) {
			rendered.push(renderDiffLine(addedLine, filePath, theme));
		}
	}

	return rendered.join("\n");
}

function indentBlock(text: string, indent: string): string {
	return text
		.split("\n")
		.map((line) => `${indent}${line}`)
		.join("\n");
}

function formatPatchCounts(file: ApplyPatchPreviewFile, theme: ApplyPatchTheme): string {
	const counts: string[] = [];
	if (file.added > 0) {
		counts.push(theme.fg("toolDiffAdded", `+${file.added}`));
	}
	if (file.removed > 0) {
		counts.push(theme.fg("toolDiffRemoved", `-${file.removed}`));
	}
	return counts.length > 0 ? counts.join(" ") : theme.fg("muted", "no line changes");
}

function renderPatchFileHeader(file: ApplyPatchPreviewFile, cwd: string, theme: ApplyPatchTheme): string {
	const isAdd = file.operation === "add";
	const isDelete = file.operation === "delete";
	const icon = isAdd ? "+" : isDelete ? "-" : "~";
	const iconColor: ApplyPatchThemeColor = isAdd ? "toolDiffAdded" : isDelete ? "toolDiffRemoved" : "accent";
	const label = isAdd ? "new" : isDelete ? "deleted" : file.movePath ? "moved" : "";
	const labelText = label.length > 0 ? ` ${theme.fg("muted", label)}` : "";
	return `${theme.fg(iconColor, icon)} ${theme.fg("accent", formatPatchFilePath(file, cwd))}${labelText} ${formatPatchCounts(file, theme)}`;
}

function countWindowMarkers(lines: string[]): number {
	let markers = 0;
	for (const line of lines) {
		if (line === PATCH_PREVIEW_TRUNCATION_MARKER) {
			markers++;
		}
	}
	return markers;
}

const STORED_DIFF_OMISSION = /^… \d+ more diff line\(s\)$/;

/** Lines of the stored diff that represent real source lines, excluding our own markers. */
function countDiffSourceLines(diffText: string): number {
	const lines = diffText.split("\n");
	const omissionLines = lines[lines.length - 1] !== undefined && STORED_DIFF_OMISSION.test(lines[lines.length - 1] as string) ? 1 : 0;
	return lines.length - countWindowMarkers(lines) - omissionLines;
}

/**
 * The TUI diff view. Collapsed rows get a smart window of the first changed hunk per file (enough to
 * recognize the edit without flooding the transcript); expanded rows get the whole diff, capped so a
 * pathological patch cannot push everything else off screen.
 */
function renderPatchPreview(
	preview: ApplyPatchPreview,
	cwd: string,
	theme: ApplyPatchTheme,
	expanded: boolean,
): string {
	if (preview.files.length === 0) {
		return "";
	}

	const fileCount = Math.max(1, preview.files.length);
	const collapsedBudget = Math.max(3, Math.floor(PATCH_PREVIEW_MAX_LINES / fileCount));
	let expandedBudget = PATCH_EXPANDED_MAX_LINES;
	const blocks: string[] = [];

	for (const file of preview.files) {
		const header = renderPatchFileHeader(file, cwd, theme);
		const diffText = normalizePatchText(file.diff);
		const noLineChanges = file.added === 0 && file.removed === 0;
		if (!diffText || noLineChanges || (!expanded && file.operation === "delete")) {
			blocks.push(header);
			continue;
		}

		const totalLines = countDiffSourceLines(diffText);
		const windowText = expanded ? diffText : truncatePreview(diffText);
		const windowLines = windowText.split("\n");
		const limit = expanded ? expandedBudget : collapsedBudget;
		const keptLines = windowLines.slice(0, Math.max(0, limit));
		if (expanded) {
			expandedBudget -= keptLines.length;
		}

		if (keptLines.length === 0) {
			blocks.push(`${header}\n${theme.fg("muted", `${PATCH_RENDER_INDENT}… ${totalLines} diff line(s) hidden`)}`);
			continue;
		}

		const renderedDiff = renderDiff(keptLines.join("\n"), file.movePath ?? file.filePath, theme);
		const keptOmission =
			keptLines.length > 0 && STORED_DIFF_OMISSION.test(keptLines[keptLines.length - 1] as string) ? 1 : 0;
		const shownSourceLines = keptLines.length - countWindowMarkers(keptLines) - keptOmission;
		const hidden = Math.max(0, totalLines - shownSourceLines);
		const block = [`${header}\n${indentBlock(renderedDiff, PATCH_RENDER_INDENT)}`];
		if (hidden > 0) {
			const hint = expanded ? "diff truncated" : "expand to view";
			block.push(theme.fg("muted", `${PATCH_RENDER_INDENT}… ${hidden} more line(s) — ${hint}`));
		}
		blocks.push(block.join("\n"));
	}

	return blocks.join("\n\n");
}

function formatPendingPatchPaths(patchText: string): string {
	const paths = extractPatchedPaths(patchText);
	if (paths.length === 0) {
		return "Applying patch...";
	}
	return `Applying patch...\n${paths.map((filePath) => `• ${filePath}`).join("\n")}`;
}


export { createPatchDiff, formatPendingPatchPaths, getApplyPatchRenderState, renderPatchPreview };

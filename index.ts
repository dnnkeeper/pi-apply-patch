import { mkdir, readFile, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import {
	defineTool,
	type ExtensionAPI,
	getLanguageFromPath,
	highlightCode,
	type ToolDefinition,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import * as Diff from "diff";
import { Type } from "typebox";
import { type ContextLineIndex, type LineReplacement, replacementsAroundContext, SourceText } from "./line-endings.js";
import {
	type ApplyPatchVerification,
	type ApplyPatchVerifyCheck,
	finalizeSuccessfulPatch,
	IGNORED_VERIFY_LINE,
	normalizeVerifyChecks,
} from "./verify.js";
import { writeFileAtomic } from "./write-file-atomic.js";

const APPLY_PATCH_PARAMS = Type.Object({
	input: Type.String({
		description: "The entire contents of the apply_patch command",
	}),
	verify: Type.Optional(
		Type.Array(
			Type.Object({
				path: Type.Optional(
					Type.String({
						description:
							"Scope to assert over: a file, a directory, or a glob such as '**/*.md'. Omit to check only the files this patch wrote.",
					}),
				),
				mustContain: Type.Optional(
					Type.Union([Type.String(), Type.Array(Type.String())], {
						description:
							"Substring(s) that must each appear at least once in the scope. A plain string is accepted for a single needle.",
					}),
				),
				mustNotContain: Type.Optional(
					Type.Union([Type.String(), Type.Array(Type.String())], {
						description:
							"Substring(s) that must appear nowhere in the scope (e.g. a name this patch removes). A plain string is accepted for a single needle.",
					}),
				),
			}),
			{
				description:
					"Post-write assertions, checked in this same call. Use it for invariants a diff cannot prove: a removed name is gone project-wide, or a heading survived a change. Cheaper and stricter than a follow-up grep.",
			},
		),
	),
});

type ParsedPatch =
	| { type: "add"; filePath: string; content: string }
	| { type: "delete"; filePath: string }
	| { type: "update"; filePath: string; movePath?: string; chunks: PatchChunk[] };

type PatchLineMatch = "exact" | "prefix" | "suffix" | "contains";

/**
 * One line of a chunk's search pattern. `exact` compares the whole line; the other modes match a
 * fragment, so a very long line does not have to be quoted in full.
 */
type PatchPatternLine = { text: string; match: PatchLineMatch };

type PatchChunk = {
	changeContexts: string[];
	oldLines: PatchPatternLine[];
	newLines: string[];
	contextLineIndices: ContextLineIndex[];
	isEndOfFile: boolean;
};

export type FreeformToolFormat = {
	type: "grammar";
	syntax: "lark";
	definition: string;
};

type ApplyPatchToolDefinition = ToolDefinition<typeof APPLY_PATCH_PARAMS, ApplyPatchToolDetails | undefined> & {
	freeform: FreeformToolFormat;
};

export type ApplyPatchExtensionAPI = Pick<
	ExtensionAPI,
	"on" | "getActiveTools" | "setActiveTools" | "registerCommand"
> & {
	registerTool: (tool: ApplyPatchToolDefinition) => void;
};

type ApplyPatchParams = {
	input: string;
	verify?: ApplyPatchVerifyCheck[] | undefined;
	/** True when the model sent a `verify` argument that normalized to zero usable checks. */
	verifyDropped?: boolean | undefined;
	/**
	 * The `verify` value exactly as the caller sent it. Kept so normalization is idempotent:
	 * `prepareArguments` runs first and its output is normalized AGAIN in `execute`, which would
	 * otherwise see no `verify` at all and silently report a clean patch.
	 */
	verifyRaw?: unknown;
};

type ApplyPatchOperation = "add" | "delete" | "update";

/** Per-call behaviour overrides; the extension resolves them from `apply-patch.json`. */
export type ApplyPatchOptions = {
	/** Reject (write nothing) when a chunk's pattern matches several places. Defaults to `true`. */
	rejectAmbiguous?: boolean;
};

type ApplyPatchPreviewFile = {
	filePath: string;
	movePath?: string;
	operation: ApplyPatchOperation;
	diff: string;
	added: number;
	removed: number;
};

type ApplyPatchPreview = {
	files: ApplyPatchPreviewFile[];
	added: number;
	removed: number;
};

type ApplyPatchToolDetails = {
	preview?: ApplyPatchPreview;
	progress?: ApplyPatchProgress;
	result?: ApplyPatchResult;
	verification?: ApplyPatchVerification;
};

type ApplyPatchProgress = {
	applied: number;
	failed: number;
	total: number;
};

type ApplyPatchProgressCallback = (progress: ApplyPatchProgress) => Promise<void> | void;

async function notifyApplyPatchProgress(
	onProgress: ApplyPatchProgressCallback | undefined,
	progress: ApplyPatchProgress,
): Promise<void> {
	try {
		await onProgress?.(progress);
	} catch {
		// Rendering progress must not affect patch application or recovery details.
	}
}

export type ApplyPatchFailure = {
	filePath: string;
	operation: ApplyPatchOperation;
	message: string;
	code?: string | undefined;
};

export type ApplyPatchRecoveryInstructions = {
	mustReadFiles: string[];
	mustNotReadFiles: string[];
	failedFiles: string[];
	warnings: string[];
	noOps: string[];
};

export type ApplyPatchResult = {
	summaries: string[];
	appliedFiles: string[];
	failures: ApplyPatchFailure[];
	hasPartialSuccess: boolean;
	recoveryInstructions: ApplyPatchRecoveryInstructions;
	details: {
		fuzz: number;
		warnings: string[];
		noOps: string[];
		/** Model-visible notes about whitespace-tolerant matches (indentation, trailing spaces). */
		fuzzNotes: string[];
	};
};

export class ApplyPatchError extends Error {
	public readonly failures: ApplyPatchFailure[];
	public readonly result: ApplyPatchResult;

	constructor(message: string, result: ApplyPatchResult) {
		super(message);
		this.name = "ApplyPatchError";
		this.failures = result.failures;
		this.result = result;
	}

	hasPartialSuccess(): boolean {
		return this.result.hasPartialSuccess;
	}
}

export class PatchParseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PatchParseError";
	}
}

export class PatchApplicationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PatchApplicationError";
	}
}

type ApplyPatchRenderState = {
	cwd: string;
	patchText: string;
	callText: string;
};

type ApplyPatchThemeColor =
	| "accent"
	| "error"
	| "muted"
	| "toolDiffAdded"
	| "toolDiffContext"
	| "toolDiffRemoved"
	| "toolOutput"
	| "toolTitle"
	| "warning";

type ApplyPatchTheme = {
	fg: (name: ApplyPatchThemeColor, text: string) => string;
	bold: (text: string) => string;
	inverse: (text: string) => string;
};

function hasErrorCode(error: unknown, code: string): boolean {
	return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

const GPT_APPLY_PATCH_PROVIDERS = new Set(["openai", "openai-codex", "azure-openai-responses", "github-copilot"]);
const GPT_APPLY_PATCH_APIS = new Set(["openai-responses", "openai-codex-responses"]);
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

function normalizeApplyPatchArguments(args: unknown): ApplyPatchParams {
	if (typeof args === "string") {
		return { input: args };
	}

	if (args && typeof args === "object") {
		const record = args as { input?: unknown; verify?: unknown; verifyRaw?: unknown };
		const rawVerify = record.verify !== undefined ? record.verify : record.verifyRaw;
		const verify = normalizeVerifyChecks(rawVerify);
		const verifyDropped = rawVerify !== undefined && rawVerify !== null && verify === undefined;
		if (typeof record.input === "string") {
			return {
				input: record.input,
				...(verify ? { verify } : {}),
				...(verifyDropped ? { verifyDropped } : {}),
				...(rawVerify !== undefined ? { verifyRaw: rawVerify } : {}),
			};
		}
	}

	return { input: "" };
}

const STANDARD_EDIT_TOOL_NAMES = ["edit", "write"] as const;
export const APPLY_PATCH_FREEFORM_DESCRIPTION =
	"START AND END EVERY PATCH WITH THE ENVELOPE — a patch without '*** Begin Patch' as its first line is rejected:\n" +
	"*** Begin Patch\\n<one or more hunks>\\n*** End Patch\n" +
	"Edit files by sending ONE such patch as raw text — this is a FREEFORM tool, so the patch is NOT JSON and must not be quoted or escaped. " +
	"The patch text is the `input` argument. " +
	"If your tool schema shows a `verify` argument, use it (see USE verify below) instead of reading the files again afterwards.\n" +
	"\n" +
	"Hunk headers: '*** Add File: <path>', '*** Update File: <path>' (optionally followed by '*** Move to: <path>'), '*** Delete File: <path>'. " +
	"Any number of hunks, any mix of files, one call.\n" +
	"\n" +
	"USE verify — what must be true after the patch; the difference between 'I edited some lines' and 'the change is true'. Pass it whenever the request is project-wide or negative: " +
	"'everywhere', 'all files', 'nothing left', 'remove', 'rename', 'deprecate'. " +
	"It answers in this same call with 'VERIFY_OK checks=N files=M' or 'VERIFY_FAIL ...' (file:line), so a follow-up grep or read is redundant. " +
	"Shape: [{\"path\": \"**/*.md\", \"mustNotContain\": [\"Old\"], \"mustContain\": [\"New\"]}]. " +
	"needles are case-sensitive literal substrings (no regex); path is a file, directory or glob; omitting it checks only the files this patch wrote. " +
	"A failing check does NOT roll the write back: it names what still violates the invariant so the next call can fix it.\n" +
	"\n" +
	"LINE RULES (this is where patches usually fail):\n" +
	"- hunk lines start with ' ' (context), '-' (removed), '+' (added), or a partial marker (below); nothing else may start a line.\n" +
	"- Add File: no '@@' line at all; every content line starts with '+'. A blank content line is a LONE '+' — a truly empty line is rejected. Most whole-file patches die here: prefix every line, blank ones included.\n" +
	"- Update File: each change block starts with a bare '@@' line, or '@@ <text>' where <text> must be a line that EXISTS in the file: it is searched as an anchor and the block is rejected if absent; it does not control placement (the '-'/' ' lines below it do). Never write unified-diff ranges such as '@@ -1 +1,2 @@'. " +
	"'*** End of File' as the last line of a block means 'anchor at the end of the file'.\n" +
	"- context lines must be copied VERBATIM from the file, indentation and trailing spaces included: the patch matches text, it does not paraphrase. Include 3 lines of surrounding context so the anchor is unique.\n" +
	"- long line? partial anchors on a context or '-' line: '~' prefix, '$' suffix, '*' contains (`~-export const X =`, `$-; //end`, `*-needle`); '+' lines stay literal.\n" +
	"- hunks apply top-to-bottom, each against the result of the previous one; a later hunk sees earlier edits (including across separate sections for the same path).\n" +
	"- duplicate anchors are rejected before writing: add unique context, or use '*** End of File' for the last occurrence.\n" +
	"- a whole-file rewrite is either Delete File + Add File in the same call, or one Update File whose '-' lines are the entire old content.\n" +
	"\n" +
	"AFTER SUCCESS: do not re-read the files you just edited — the result lists what changed, and verify covers the rest. " +
	"AFTER FAILURE: never resend the same patch. The error quotes the closest actual text with line numbers; rebuild the context lines from that quote.\n" +
	"\n" +
	"EXAMPLE\n" +
"*** Begin Patch\n" +
"*** Add File: hello.txt\n" +
"+Hello world.\n" +
"+\n" +
"+This line follows a blank one.\n" +
"*** Update File: example.txt\n" +
	"@@\n" +
	" Hello from the original text file.\n" +
	"+Second line added.\n" +
	"@@ old tail\n" +
	"-old tail\n" +
	"+new tail\n" +
	"*** Delete File: obsolete.txt\n" +
	"*** End Patch";
export const APPLY_PATCH_LARK_GRAMMAR = `start: begin_patch hunk+ end_patch
begin_patch: "*** Begin Patch" LF
end_patch: "*** End Patch" LF?

hunk: add_hunk | delete_hunk | update_hunk
add_hunk: "*** Add File: " filename LF add_line+
delete_hunk: "*** Delete File: " filename LF
update_hunk: "*** Update File: " filename LF change_move? change?

filename: /(.+)/
add_line: "+" /(.*)/ LF -> line

change_move: "*** Move to: " filename LF
change: (change_context | change_line)+ eof_line?
change_context: ("@@" | "@@ " /(.+)/) LF
change_line: ("+" | "-" | " ") /(.*)/ LF
           | partial_change
partial_change: ("~" | "$" | "*") ("-" | " ") /(.*)/ LF
eof_line: "*** End of File" LF

%import common.LF
`;

export function isOpenAIGptModel(
	model: (Pick<Model<string>, "provider" | "id"> & Partial<Pick<Model<string>, "api">>) | undefined,
): boolean {
	if (!model?.id.startsWith("gpt-")) {
		return false;
	}

	return (
		GPT_APPLY_PATCH_PROVIDERS.has(model.provider) || (model.api !== undefined && GPT_APPLY_PATCH_APIS.has(model.api))
	);
}

function normalizePatchText(patchText: string): string {
	return patchText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function stripHeredoc(input: string): string {
	const heredocMatch = input.match(/^(?:cat\s+)?<<['"]?(\w+)['"]?\s*\n([\s\S]*?)\n\1\s*$/);
	if (heredocMatch) {
		return heredocMatch[2] ?? input;
	}
	return input;
}

function normalizeSeekLine(line: string): string {
	return line
		.trim()
		.replace(/[‐‑‒–—―−]/g, "-")
		.replace(/[‘’‚‛]/g, "'")
		.replace(/[“”„‟]/g, '"')
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

const EXACT_MATCH_MODE = "exact" as const;

function exactPatternLine(text: string): PatchPatternLine {
	return { text, match: EXACT_MATCH_MODE };
}

function lineMatchesPattern(line: string, pattern: PatchPatternLine): boolean {
	switch (pattern.match) {
		case "prefix":
			return line.startsWith(pattern.text);
		case "suffix":
			return line.endsWith(pattern.text);
		case "contains":
			return line.includes(pattern.text);
		default:
			return line === pattern.text;
	}
}

/** How a partial-anchor line appears in error messages: `~text`, `$text`, `*text`. */
function formatPatternLine(pattern: PatchPatternLine): string {
	switch (pattern.match) {
		case "prefix":
			return `~${pattern.text}`;
		case "suffix":
			return `$${pattern.text}`;
		case "contains":
			return `*${pattern.text}`;
		default:
			return pattern.text;
	}
}

function seekSequence(
	lines: string[],
	pattern: PatchPatternLine[],
	start: number,
	eof: boolean,
): { index: number; fuzz: 0 | 1 | 100 | 10000 } | undefined {
	if (pattern.length === 0) {
		return { index: start, fuzz: 0 };
	}
	if (pattern.length > lines.length) {
		return undefined;
	}

	const searchStart = eof && lines.length >= pattern.length ? lines.length - pattern.length : start;
	const lastStart = lines.length - pattern.length;
	const matchesPrepared = (index: number, preparedLines: string[], preparedPattern: PatchPatternLine[]): boolean => {
		for (let patternIndex = 0; patternIndex < preparedPattern.length; patternIndex++) {
			const line = preparedLines[index + patternIndex];
			const expected = preparedPattern[patternIndex];
			if (line === undefined || expected === undefined || !lineMatchesPattern(line, expected)) {
				return false;
			}
		}
		return true;
	};

	const passes: Array<{ transform: ((text: string) => string) | undefined; fuzz: 0 | 1 | 100 | 10000 }> = [
		// Pass 0 compares the original arrays: copying them with an identity transform only
		// doubles the allocation for the common exact-match case.
		{ transform: undefined, fuzz: 0 },
		{ transform: (text) => text.trimEnd(), fuzz: 1 },
		{ transform: (text) => text.trim(), fuzz: 100 },
		{ transform: normalizeSeekLine, fuzz: 10000 },
	];
	for (const pass of passes) {
		const preparedLines = pass.transform === undefined ? lines : lines.map(pass.transform);
		const preparedPattern =
			pass.transform === undefined
				? pattern
				: pattern.map((line) => ({ text: pass.transform?.(line.text) ?? line.text, match: line.match }));
		for (let index = searchStart; index <= lastStart; index++) {
			if (matchesPrepared(index, preparedLines, preparedPattern)) {
				return { index, fuzz: pass.fuzz };
			}
		}
	}

	return undefined;
}

/** 0-based start indices of every occurrence of the pattern (partial lines included). */
function findPatternMatches(lines: string[], pattern: PatchPatternLine[]): number[] {
	if (pattern.length === 0) return [];
	const matches: number[] = [];
	for (let index = 0; index + pattern.length <= lines.length; index++) {
		let matched = true;
		for (let patternIndex = 0; patternIndex < pattern.length; patternIndex++) {
			const line = lines[index + patternIndex];
			const expected = pattern[patternIndex];
			if (line === undefined || expected === undefined || !lineMatchesPattern(line, expected)) {
				matched = false;
				break;
			}
		}
		if (matched) matches.push(index);
	}
	return matches;
}

const FILE_HEADER_MARKERS = [
	["add", "*** Add File: "],
	["delete", "*** Delete File: "],
	["update", "*** Update File: "],
] as const;
const CLOSEST_MATCH_MAX_PAIRS = 8;
const CLOSEST_MATCH_MAX_WIDTH = 160;
const CLOSEST_MATCH_MAX_EXPECTED = 12;
type ClosestWindowPair = { expected: string; actual: string; fileLine: number };
type ClosestWindow = { index: number; matched: number; total: number; pairs: ClosestWindowPair[] };
function truncateMatchLine(line: string): string {
	return line.length > CLOSEST_MATCH_MAX_WIDTH ? line.slice(0, CLOSEST_MATCH_MAX_WIDTH - 3) + "..." : line;
}
function findClosestWindow(lines: string[], pattern: PatchPatternLine[], startIndex: number, maxPairs = CLOSEST_MATCH_MAX_PAIRS): ClosestWindow | undefined {
	if (pattern.length === 0 || pattern.length > lines.length) return undefined;
	let best: ClosestWindow | undefined;
	const lastStart = lines.length - pattern.length;
	for (let s = Math.max(0, startIndex); s <= lastStart; s++) {
		let matched = 0;
		const pairs: ClosestWindowPair[] = [];
		for (let i = 0; i < pattern.length; i++) {
			const actual = lines[s + i] ?? "";
			const expected = pattern[i];
			if (expected === undefined) continue;
			const matches = lineMatchesPattern(actual.trim(), { text: expected.text.trim(), match: expected.match });
			if (matches) matched++;
			else if (pairs.length < maxPairs) pairs.push({ expected: truncateMatchLine(formatPatternLine(expected)), actual: truncateMatchLine(actual), fileLine: s + i + 1 });
		}
		if (!best || matched > best.matched) {
			best = { index: s, matched, total: pattern.length, pairs };
			if (matched === pattern.length) break;
		}
	}
	return best;
}
function formatClosestMatch(filePath: string, pattern: PatchPatternLine[], startIndex: number, lines: string[]): string {
	const closest = findClosestWindow(lines, pattern, startIndex);
	if (!closest || closest.matched === 0) {
		return `No similar block found in ${filePath} — the file may have changed; re-read it and rebuild the hunk. Nothing was written.`;
	}
	const pct = Math.round((closest.matched / closest.total) * 100);
	const out: string[] = [];
	out.push(`Closest match at line ${closest.index + 1} (1-based): ${closest.matched}/${closest.total} lines match (${pct}%).`);
	for (const pair of closest.pairs) out.push(`- expected: ${pair.expected}\n+ actual (line ${pair.fileLine}): ${pair.actual}`);
	const omitted = closest.total - closest.matched - closest.pairs.length;
	if (omitted > 0) out.push(`… ${omitted} more differing line(s) omitted.`);
	out.push(`To accept: re-issue the hunk anchored at line ${closest.index + 1} using the actual lines above as context.`);
	out.push(`To decline: leave the file unchanged (nothing was written).`);
	if (pct < 50) out.push(`Hint: overlap is low — re-read ${filePath} first; the anchor is probably outdated.`);
	return out.join("\n");
}
function formatExpectedLines(oldLines: string[]): string {
	if (oldLines.length <= CLOSEST_MATCH_MAX_EXPECTED) return oldLines.join("\n");
	return oldLines.slice(0, CLOSEST_MATCH_MAX_EXPECTED).join("\n") + `\n… (${oldLines.length - CLOSEST_MATCH_MAX_EXPECTED} more expected line(s) omitted)`;
}
const MOVE_TO_MARKER = "*** Move to: ";

// The parser and extractPatchedPaths both read headers through these two functions, so they share one
// whitespace definition (String.prototype.trim): any path the parser writes is a path consumers that
// gate writes per file (permission prompts) see, spelled the same way.
function parseFileHeader(line: string): { kind: ParsedPatch["type"]; path: string } | undefined {
	const trimmed = line.trim();
	for (const [kind, marker] of FILE_HEADER_MARKERS) {
		if (trimmed.startsWith(marker)) return { kind, path: trimmed.slice(marker.length) };
	}
	return undefined;
}

function parseMoveTo(line: string): string | undefined {
	const trimmed = line.trimEnd();
	return trimmed.startsWith(MOVE_TO_MARKER) ? trimmed.slice(MOVE_TO_MARKER.length) : undefined;
}

export function extractPatchedPaths(patchText: string): string[] {
	const lines = stripHeredoc(normalizePatchText(patchText)).split("\n");
	return lines.flatMap((line) => {
		const path = parseFileHeader(line)?.path ?? parseMoveTo(line.trimStart());
		return path === undefined ? [] : [path];
	});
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

async function createPatchPreview(cwd: string, hunks: ParsedPatch[]): Promise<ApplyPatchPreview> {
	// Preview the same cumulative state the real run will commit: a second section for the same
	// file shows one combined diff, not two independent guesses.
	const simulation = new PatchSimulation();
	for (const hunk of hunks) {
		// Speculative: ambiguity is resolved to the first match, exactly like the legacy preview.
		await simulateHunk(simulation, cwd, hunk, { rejectAmbiguous: false });
	}

	const files: ApplyPatchPreviewFile[] = [];
	const moveTargets = new Set<string>();
	for (const state of simulation.commitOrder()) {
		if (state.moveTo !== undefined) {
			moveTargets.add(resolvePatchPath(cwd, state.moveTo));
		}
	}
	for (const state of simulation.commitOrder()) {
		// The destination of a move is shown as part of the source's `movePath` entry.
		if (moveTargets.has(state.absolutePath)) {
			continue;
		}
		if (state.moveTo !== undefined) {
			// A move is one entry for the source, with the content that moved and the destination.
			const diff = createPatchDiff(state.baselineContent ?? "", state.movedContent ?? "");
			files.push({
				filePath: state.displayPath,
				movePath: state.moveTo,
				operation: state.baselineContent === null ? "add" : "update",
				...diff,
			});
			continue;
		}
		const oldContent = state.baselineContent ?? "";
		const newContent = state.content ?? "";
		const diff = createPatchDiff(oldContent, newContent);
		const operation: ApplyPatchOperation =
			state.baselineContent === null ? "add" : state.content === null ? "delete" : "update";
		files.push({ filePath: state.displayPath, operation, ...diff });
	}

	return {
		files,
		added: files.reduce((sum, file) => sum + file.added, 0),
		removed: files.reduce((sum, file) => sum + file.removed, 0),
	};
}

function parsePatch(patchText: string): ParsedPatch[] {
	const normalized = stripHeredoc(normalizePatchText(patchText).trim()).trim();
	const lines = normalized.split("\n");
	const beginIndex = lines[0]?.trim() === "*** Begin Patch" ? 0 : -1;
	const lastLine = lines[lines.length - 1];
	const endIndex = lastLine?.trim() === "*** End Patch" ? lines.length - 1 : -1;

	if (beginIndex === -1 || endIndex === -1 || endIndex < beginIndex) {
		throw new PatchParseError("Invalid patch format: expected *** Begin Patch ... *** End Patch envelope");
	}

	const hunks: ParsedPatch[] = [];
	let index = beginIndex + 1;
	while (index < endIndex) {
		// Like Codex, file headers are recognized after trimming, and any other non-blank line between file
		// sections is rejected below; skipping it would silently drop the section it introduces.
		const line = (lines[index] ?? "").trim();
		if (line === "") {
			index++;
			continue;
		}
		const header = parseFileHeader(line);

		if (header?.kind === "add") {
			const filePath = header.path;
			index++;
			const contentLines: string[] = [];
			while (index < endIndex) {
				const nextLine = lines[index] ?? "";
				if (nextLine.trim().startsWith("*** ")) {
					break;
				}
				if (!nextLine.startsWith("+")) {
					const detail = nextLine.trim() === ""
						? "an empty line is not allowed — a blank content line is a lone '+'"
						: `got: '${nextLine}'`;
					throw new PatchParseError(`Invalid patch format at line ${index + 1}: Add File content lines must start with '+' (${detail})`);
				}
				contentLines.push(nextLine.slice(1));
				index++;
			}
			hunks.push({
				type: "add",
				filePath,
				content: contentLines.length === 0 ? "" : `${contentLines.join("\n")}\n`,
			});
			continue;
		}

		if (header?.kind === "delete") {
			hunks.push({ type: "delete", filePath: header.path });
			index++;
			continue;
		}

		if (header?.kind === "update") {
			const filePath = header.path;
			index++;
			let movePath: string | undefined;
			const moveTo = parseMoveTo(lines[index] ?? "");
			if (moveTo !== undefined) {
				movePath = moveTo;
				index++;
			}

			const chunks: PatchChunk[] = [];
			while (index < endIndex) {
				const nextLine = lines[index] ?? "";
				if (nextLine.trim() === "") {
					index++;
					continue;
				}
				if (nextLine.startsWith("*** ")) {
					break;
				}

				const allowMissingContext = chunks.length === 0;
				const changeContexts: string[] = [];
				if (nextLine.startsWith("@@")) {
					while (index < endIndex) {
						const contextLine = lines[index] ?? "";
						if (contextLine === "@@") {
							index++;
							continue;
						}
						if (contextLine.startsWith("@@ ")) {
							changeContexts.push(contextLine.slice("@@ ".length));
							index++;
							continue;
						}
						break;
					}
				} else if (!allowMissingContext) {
					throw new PatchParseError(`Expected update hunk to start with a @@ context marker, got: '${nextLine}'`);
				}

				const oldLines: PatchPatternLine[] = [];
				const newLines: string[] = [];
				const contextLineIndices: ContextLineIndex[] = [];
				let isEndOfFile = false;
				let parsedLines = 0;
				while (index < endIndex) {
					const hunkLine = lines[index] ?? "";
					if (hunkLine === "*** End of File") {
						if (parsedLines === 0) {
							throw new PatchParseError("Update hunk does not contain any lines");
						}
						isEndOfFile = true;
						index++;
						break;
					}
					if (hunkLine.startsWith("@@") || hunkLine.startsWith("*** ")) {
						break;
					}
					const first = hunkLine[0];
					const partialMatch =
						first === "~" ? "prefix" : first === "$" ? "suffix" : first === "*" ? "contains" : undefined;
					const prefix = partialMatch === undefined ? first : hunkLine[1];
					const value = partialMatch === undefined ? hunkLine.slice(1) : hunkLine.slice(2);
					const patternLine = (text: string): PatchPatternLine => ({ text, match: partialMatch ?? EXACT_MATCH_MODE });
					if (partialMatch !== undefined && prefix !== " " && prefix !== "-") {
						throw new PatchParseError(
							`Partial anchor '${hunkLine}' must be a context line ('${first} ${value}') or a removed line ('${first}-${value}'). '+' lines are literal new content and cannot be partial.`,
						);
					}
					if (partialMatch !== undefined && value.length === 0) {
						throw new PatchParseError(
							`Partial anchor '${hunkLine}' has no text. Give a fragment: '${first} ' for context or '${first}-' for removal.`,
						);
					}
					if (prefix === undefined) {
						contextLineIndices.push([oldLines.length, newLines.length]);
						oldLines.push(patternLine(""));
						newLines.push("");
					} else if (prefix === " ") {
						contextLineIndices.push([oldLines.length, newLines.length]);
						oldLines.push(patternLine(value));
						newLines.push(value);
					} else if (prefix === "-") {
						oldLines.push(patternLine(value));
					} else if (prefix === "+") {
						newLines.push(value);
					} else if (parsedLines > 0) {
						break;
					} else {
						throw new PatchParseError(
							`Unexpected line found in update hunk: '${hunkLine}'. Every line should start with ' ' (context line), '+' (added line), '-' (removed line), or a partial anchor '~' (prefix), '$' (suffix), or '*' (contains) followed by ' ' or '-'.`,
						);
					}
					parsedLines++;
					index++;
				}

				if (parsedLines === 0) {
					throw new PatchParseError("Update hunk does not contain any lines");
				}
				chunks.push({ changeContexts, oldLines, newLines, contextLineIndices, isEndOfFile });
			}
			if (chunks.length === 0 && !movePath) {
				throw new PatchParseError(`Update file hunk for path '${filePath}' is empty`);
			}

			hunks.push(
				movePath !== undefined
					? { type: "update", filePath, movePath, chunks }
					: { type: "update", filePath, chunks },
			);
			continue;
		}

		throw new PatchParseError(
			`'${line}' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'`,
		);
	}

	return hunks;
}

function parseNonEmptyPatch(patchText: string): ParsedPatch[] {
	const hunks = parsePatch(patchText);
	if (hunks.length > 0) {
		return hunks;
	}

	const normalized = normalizePatchText(patchText).trim();
	if (normalized === "*** Begin Patch\n*** End Patch") {
		throw new PatchParseError("patch rejected: empty patch");
	}
	throw new PatchParseError("apply_patch verification failed: no hunks found");
}

function formatAmbiguousAnchor(filePath: string, pattern: string[], matchLines: number[]): string {
	const shown = matchLines.slice(0, 6).join(", ");
	const more = matchLines.length > 6 ? `, +${matchLines.length - 6} more` : "";
	return [
		`Ambiguous anchor in ${filePath}: the ${pattern.length}-line hunk matches ${matchLines.length} places (lines ${shown}${more}), so nothing was written.`,
		`First matching line: ${truncateMatchLine(pattern[0] ?? "")}`,
		`Fix: copy unique surrounding context into the hunk so it matches exactly one place, or add '*** End of File' when the LAST occurrence is intended.`,
	].join("\n");
}

function leadingWhitespace(text: string): string {
	const match = /^[ \t]*/.exec(text);
	return match?.[0] ?? "";
}

/**
 * `seekSequence`'s whitespace passes match a hunk even when its indentation differs from the file.
 * Added lines are literal, so copying them unchanged would silently rewrite the indentation. When a
 * single indentation delta can be inferred from a matched line, apply it to the added lines (their
 * relative indentation is kept); otherwise report that the delta could not be inferred.
 */
function reindentAddedLines(
	actualLines: string[],
	start: number,
	pattern: PatchPatternLine[],
	chunk: PatchChunk,
	newLines: string[],
): { lines: string[]; adjusted: number; inferred: boolean } {
	let direction: 1 | -1 | undefined;
	let delta = "";
	for (let index = 0; index < pattern.length; index++) {
		const actual = actualLines[start + index];
		const expected = pattern[index];
		// Partial anchors describe a fragment of a long line, not its indentation.
		if (actual === undefined || expected === undefined || expected.match !== "exact") continue;
		const actualIndent = leadingWhitespace(actual);
		const expectedIndent = leadingWhitespace(expected.text);
		if (actualIndent === expectedIndent) continue;
		if (actual.slice(actualIndent.length) !== expected.text.slice(expectedIndent.length)) continue;
		if (actualIndent.startsWith(expectedIndent)) {
			delta = actualIndent.slice(expectedIndent.length);
			direction = 1;
			break;
		}
		if (expectedIndent.startsWith(actualIndent)) {
			delta = expectedIndent.slice(actualIndent.length);
			direction = -1;
			break;
		}
	}
	if (direction === undefined) {
		return { lines: newLines, adjusted: 0, inferred: false };
	}

	const contextNewIndices = new Set(chunk.contextLineIndices.map(([, newIndex]) => newIndex));
	let adjusted = 0;
	const lines = newLines.map((line, index) => {
		// Context lines are skipped by replacementsAroundContext, and blank lines must stay blank.
		if (contextNewIndices.has(index) || line === "") return line;
		if (direction === 1) {
			adjusted++;
			return delta + line;
		}
		if (!line.startsWith(delta)) return line;
		adjusted++;
		return line.slice(delta.length);
	});
	return { lines, adjusted, inferred: true };
}

function replaceChunks(
	content: string,
	filePath: string,
	chunks: PatchChunk[],
	rejectAmbiguous: boolean,
): { content: string; fuzz: number; matches: number; firstMatchLine?: number; fuzzNotes: string[] } {
	// Chunks apply SEQUENTIALLY: each chunk is matched against the content produced by the
	// previous chunk. This makes dependent hunks (-one/+ONE, then -ONE/+ONE-CHAIN) valid and
	// matches how multi-hunk patches are authored. Endings: inserted lines adopt the file's
	// preferred ending, untouched lines keep theirs (SourceText re-parsed at every step).
	let current = content;
	let fuzz = 0;
	let ambiguousMatches = 0;
	let ambiguousLine: number | undefined;
	const fuzzNotes: string[] = [];

	for (const chunk of chunks) {
		const source = SourceText.parse(current);
		const originalLines = source.texts;
		let lineIndex = 0;
		for (const changeContext of chunk.changeContexts) {
			const contextMatch = seekSequence(originalLines, [exactPatternLine(changeContext)], lineIndex, false);
			if (contextMatch === undefined) {
				throw new PatchApplicationError(`Failed to find context '${changeContext}' in ${filePath}\n${formatClosestMatch(filePath, [exactPatternLine(changeContext)], lineIndex, originalLines)}`);
			}
			fuzz += contextMatch.fuzz;
			lineIndex = contextMatch.index + 1;
		}

		if (chunk.oldLines.length === 0) {
			const insertionIndex =
				originalLines[originalLines.length - 1] === "" ? originalLines.length - 1 : originalLines.length;
			current = source.replace([{ start: insertionIndex, oldLength: 0, newLines: chunk.newLines }]);
			continue;
		}

		let pattern = chunk.oldLines;
		let newLines = chunk.newLines;
		// Search always starts at 0 on the CURRENT content: the patch orders chunks by intent,
		// and every earlier chunk is already materialized.
		let foundAt = seekSequence(originalLines, pattern, 0, chunk.isEndOfFile);
		if (foundAt === undefined && pattern[pattern.length - 1]?.text === "") {
			pattern = pattern.slice(0, -1);
			if (newLines[newLines.length - 1] === "") {
				newLines = newLines.slice(0, -1);
			}
			foundAt = seekSequence(originalLines, pattern, 0, chunk.isEndOfFile);
		}

		if (foundAt === undefined) {
			const displayPattern = pattern.map(formatPatternLine);
			throw new PatchApplicationError(`Failed to find expected lines in ${filePath} (${pattern.length} lines).\nExpected (first ${CLOSEST_MATCH_MAX_EXPECTED}):\n${formatExpectedLines(displayPattern)}\n${formatClosestMatch(filePath, pattern, 0, originalLines)}\nHint: chunks apply top-to-bottom; each chunk sees the file after the previous chunks of this patch. If this chunk was written against the untouched file, split it into a separate apply_patch call.`);
		}

		fuzz += foundAt.fuzz;
		// `*** End of File` is an explicit choice of the last occurrence, so duplicate matches
		// elsewhere are not ambiguous there. Every other duplicate is unsafe by default.
		if (!chunk.isEndOfFile) {
			const occurrences = findPatternMatches(originalLines, pattern);
			if (occurrences.length > 1) {
				if (rejectAmbiguous) {
					throw new PatchApplicationError(
						formatAmbiguousAnchor(
							filePath,
							pattern.map(formatPatternLine),
							occurrences.map((index) => index + 1),
						),
					);
				}
				if (occurrences.length > ambiguousMatches) {
					ambiguousMatches = occurrences.length;
					ambiguousLine = foundAt.index + 1;
				}
			}
		}
		let replacementLines = [...newLines];
		if (foundAt.fuzz >= 100) {
			const reindented = reindentAddedLines(originalLines, foundAt.index, pattern, chunk, newLines);
			replacementLines = reindented.lines;
			if (foundAt.fuzz >= 10000) {
				fuzzNotes.push(`${filePath}: line ${foundAt.index + 1}: matched after normalizing typographic variants`);
			} else if (reindented.inferred) {
				fuzzNotes.push(
					`${filePath}: line ${foundAt.index + 1}: matched ignoring indentation${reindented.adjusted > 0 ? `; ${reindented.adjusted} added line(s) re-indented` : ""}`,
				);
			} else {
				fuzzNotes.push(
					`${filePath}: line ${foundAt.index + 1}: matched ignoring indentation but the delta could not be inferred (tabs vs spaces?); check the added lines`,
				);
			}
		} else if (foundAt.fuzz === 1) {
			fuzzNotes.push(`${filePath}: line ${foundAt.index + 1}: matched ignoring trailing whitespace`);
		}
		// Replace only the non-context segments: context lines keep their exact text and ending,
		// so a partial anchor or a whitespace-tolerant match never rewrites them.
		current = source.replace(
			replacementsAroundContext(foundAt.index, pattern.length, replacementLines, chunk.contextLineIndices),
		);
	}

	return {
		content: current,
		fuzz,
		matches: Math.max(1, ambiguousMatches),
		firstMatchLine: ambiguousLine,
		fuzzNotes,
	};
}

type VirtualFileState = {
	absolutePath: string;
	displayPath: string;
	baselineExists: boolean;
	baselineContent: string | null;
	content: string | null;
	/** Display path of the move destination, when this file is the source of a move. */
	moveTo?: string | undefined;
	/** Content written to the move destination (for the preview diff). */
	movedContent?: string | undefined;
};

type SimulatedStep = {
	summary: string;
	appliedFile: string;
	fuzz: number;
	matches: number;
	firstMatchLine?: number;
	noOp: boolean;
	primaryKey: string;
	fuzzNotes: string[];
};

/**
 * The in-memory view of every file a patch touches. Validation writes here, never to disk, so a
 * second `*** Update File` section for the same path sees the result of the first one and a failed
 * hunk leaves the real files untouched.
 */
class PatchSimulation {
	private readonly files = new Map<string, VirtualFileState>();

	async get(absolutePath: string, displayPath: string): Promise<VirtualFileState> {
		const existing = this.files.get(absolutePath);
		if (existing) return existing;

		let exists = true;
		let content = "";
		try {
			content = await readFile(absolutePath, "utf-8");
		} catch (error) {
			if (!hasErrorCode(error, "ENOENT")) throw error;
			exists = false;
		}
		const state: VirtualFileState = {
			absolutePath,
			displayPath,
			baselineExists: exists,
			baselineContent: exists ? content : null,
			content: exists ? content : null,
		};
		this.files.set(absolutePath, state);
		return state;
	}

	commitOrder(): VirtualFileState[] {
		return [...this.files.values()].sort((left, right) => left.absolutePath.localeCompare(right.absolutePath));
	}
}

function failureFor(hunk: ParsedPatch, error: unknown): ApplyPatchFailure {
	const message = error instanceof Error ? error.message : String(error);
	const code =
		error && typeof error === "object" && "code" in error && typeof error.code === "string"
			? error.code
			: undefined;
	return { filePath: hunk.filePath, operation: hunk.type, message, code };
}

/** Content limit for update/move: a huge file is never a sane apply_patch target. */
const MAX_APPLY_PATCH_TEXT_BYTES = 8 * 1024 * 1024;

/**
 * Refuse to rewrite a file that is not UTF-8 text, or is too large to be a deliberate patch target.
 * Delete still works on any file: it only needs the path, not the content.
 */
function assertEditableText(content: string, filePath: string): void {
	if (content.includes("\u0000")) {
		throw new PatchApplicationError(
			`Cannot edit ${filePath}: the file is binary or not UTF-8 text (contains NUL bytes). Nothing was written.`,
		);
	}
	const bytes = Buffer.byteLength(content, "utf-8");
	if (bytes > MAX_APPLY_PATCH_TEXT_BYTES) {
		throw new PatchApplicationError(
			`Cannot edit ${filePath}: ${bytes} bytes is above the ${MAX_APPLY_PATCH_TEXT_BYTES}-byte apply_patch limit. Use a targeted script or edit a smaller file.`,
		);
	}
}

async function simulateHunk(
	simulation: PatchSimulation,
	cwd: string,
	hunk: ParsedPatch,
	options: ApplyPatchOptions,
): Promise<SimulatedStep> {
	const absolutePath = resolvePatchPath(cwd, hunk.filePath);

	if (hunk.type === "add") {
		let state: VirtualFileState;
		try {
			state = await simulation.get(absolutePath, hunk.filePath);
		} catch (error) {
			// A directory at the target path is an existing target too, not a patch-format error.
			if (hasErrorCode(error, "EISDIR")) {
				throw new PatchApplicationError(
					`Add File target already exists: ${hunk.filePath}. Use Update File to change it, or Delete File first if recreation is intended.`,
				);
			}
			throw error;
		}
		if (state.content !== null) {
			throw new PatchApplicationError(
				`Add File target already exists: ${hunk.filePath}. Use Update File to change it, or Delete File first if recreation is intended.`,
			);
		}
		state.content = hunk.content;
		return {
			summary: `add: ${hunk.filePath}`,
			appliedFile: hunk.filePath,
			fuzz: 0,
			matches: 1,
			noOp: false,
			primaryKey: absolutePath,
			fuzzNotes: [],
		};
	}

	if (hunk.type === "delete") {
		const state = await simulation.get(absolutePath, hunk.filePath);
		if (state.content === null) {
			throw new PatchApplicationError(`Failed to delete ${hunk.filePath}: file does not exist.`);
		}
		state.content = null;
		return {
			summary: `delete: ${hunk.filePath}`,
			appliedFile: hunk.filePath,
			fuzz: 0,
			matches: 1,
			noOp: false,
			primaryKey: absolutePath,
			fuzzNotes: [],
		};
	}

	const state = await simulation.get(absolutePath, hunk.filePath);
	if (state.content === null) {
		throw new PatchApplicationError(`Failed to read file to update ${hunk.filePath}: file does not exist.`);
	}
	const currentContent = state.content;
	assertEditableText(currentContent, hunk.filePath);
	const chunkResult =
		hunk.chunks.length === 0
			? { content: currentContent, fuzz: 0, matches: 1, firstMatchLine: undefined, fuzzNotes: [] }
			: replaceChunks(currentContent, hunk.filePath, hunk.chunks, options.rejectAmbiguous ?? true);
	const nextContent = chunkResult.content;

	if (hunk.movePath) {
		const moveAbsolutePath = resolvePatchPath(cwd, hunk.movePath);
		if (moveAbsolutePath === absolutePath) {
			state.content = nextContent;
		} else {
			let moveState: VirtualFileState;
			try {
				moveState = await simulation.get(moveAbsolutePath, hunk.movePath);
			} catch (error) {
				if (hasErrorCode(error, "EISDIR")) {
					throw new PatchApplicationError(
						`Move target already exists: ${hunk.movePath}. Delete File first if replacing it is intended, or choose another path.`,
					);
				}
				throw error;
			}
			if (moveState.content !== null) {
				throw new PatchApplicationError(
					`Move target already exists: ${hunk.movePath}. Delete File first if replacing it is intended, or choose another path.`,
				);
			}
			state.content = null;
			moveState.content = nextContent;
			state.moveTo = hunk.movePath;
			state.movedContent = nextContent;
		}
		return {
			summary: `move: ${hunk.filePath} -> ${hunk.movePath}`,
			appliedFile: hunk.movePath,
			fuzz: chunkResult.fuzz,
			matches: Math.max(1, chunkResult.matches),
			firstMatchLine: chunkResult.firstMatchLine,
			noOp: nextContent === currentContent,
			primaryKey: moveAbsolutePath,
			fuzzNotes: chunkResult.fuzzNotes,
		};
	}

	state.content = nextContent;
	return {
		summary: `update: ${hunk.filePath}`,
		appliedFile: hunk.filePath,
		fuzz: chunkResult.fuzz,
		matches: Math.max(1, chunkResult.matches),
		firstMatchLine: chunkResult.firstMatchLine,
		noOp: nextContent === currentContent,
		primaryKey: absolutePath,
		fuzzNotes: chunkResult.fuzzNotes,
	};
}

async function commitSimulation(
	simulation: PatchSimulation,
): Promise<{ committed: Set<string>; failures: ApplyPatchFailure[] }> {
	const failures: ApplyPatchFailure[] = [];
	const committed = new Set<string>();
	const files = simulation.commitOrder();
	const canonicalPaths = [...new Set(await Promise.all(files.map((file) => canonicalMutationPath(file.absolutePath))))].sort(
		(left, right) => left.localeCompare(right),
	);

	const commitLocked = async (): Promise<{ committed: Set<string>; failures: ApplyPatchFailure[] }> => {
		// Refuse the commit if any input changed after the simulation read it: the validated result
		// would no longer describe the file. Every path is checked before the first write. The
		// per-file mutation queues are held across this check, so two patches racing on the same
		// file serialize and the loser sees the winner's content instead of overwriting it.
		for (const file of files) {
			if (file.content === file.baselineContent) {
				// No-op for this path; it is still reported through the step's noOp flag.
				continue;
			}
			let exists = true;
			let content = "";
			try {
				content = await readFile(file.absolutePath, "utf-8");
			} catch (error) {
				if (hasErrorCode(error, "ENOENT")) {
					exists = false;
				} else {
					throw error;
				}
			}
			if (exists !== file.baselineExists || content !== (file.baselineContent ?? "")) {
				failures.push({
					filePath: file.displayPath,
					operation: "update",
					message: `File changed on disk while the patch was being prepared: ${file.absolutePath}. Nothing was written; re-read the file and rebuild the patch.`,
				});
			}
		}
		if (failures.length > 0) return { committed, failures };

		const changed = files.filter((file) => file.content !== file.baselineContent);
		// Write all new content before removing anything: a failed write then leaves move/delete
		// sources intact instead of destroying them first.
		for (const file of changed) {
			if (file.content === null) continue;
			try {
				await mkdir(path.dirname(file.absolutePath), { recursive: true });
				await writeFileAtomic(file.absolutePath, file.content);
				committed.add(file.absolutePath);
			} catch (error) {
				failures.push({
					filePath: file.displayPath,
					operation: "update",
					message: error instanceof Error ? error.message : String(error),
					code:
						error && typeof error === "object" && "code" in error && typeof error.code === "string"
							? error.code
							: undefined,
				});
				// Stop at the first commit failure so the report names the file that stopped the write.
				return { committed, failures };
			}
		}

		for (const file of changed) {
			if (file.content !== null) continue;
			try {
				await rm(file.absolutePath, { force: true });
				committed.add(file.absolutePath);
			} catch (error) {
				failures.push({
					filePath: file.displayPath,
					operation: "delete",
					message: error instanceof Error ? error.message : String(error),
					code:
						error && typeof error === "object" && "code" in error && typeof error.code === "string"
							? error.code
							: undefined,
				});
				break;
			}
		}
		return { committed, failures };
	};

	const runQueued = (index: number): Promise<{ committed: Set<string>; failures: ApplyPatchFailure[] }> => {
		const filePath = canonicalPaths[index];
		if (filePath === undefined) {
			return commitLocked();
		}
		return withFileMutationQueue(filePath, () => runQueued(index + 1));
	};

	return runQueued(0);
}

export async function applyPatchDetailed(
	cwd: string,
	patchText: string,
	onProgress?: ApplyPatchProgressCallback,
	options?: ApplyPatchOptions,
): Promise<ApplyPatchResult> {
	return applyParsedPatchDetailed(cwd, parseNonEmptyPatch(patchText), onProgress, options);
}

async function applyParsedPatchDetailed(
	cwd: string,
	hunks: ParsedPatch[],
	onProgress?: ApplyPatchProgressCallback,
	options: ApplyPatchOptions = {},
): Promise<ApplyPatchResult> {
	const failures: ApplyPatchFailure[] = [];
	let fuzz = 0;
	const noOps: string[] = [];
	const warnings: string[] = [];
	const fuzzNotes: string[] = [];
	const steps: SimulatedStep[] = [];
	const simulation = new PatchSimulation();

	// Validation is cumulative: every hunk is applied to an in-memory copy, so a second
	// `*** Update File` section for the same path sees the result of the first one. Nothing is
	// written until every hunk has been validated against that virtual state.
	for (const hunk of hunks) {
		try {
			const step = await simulateHunk(simulation, cwd, hunk, options);
			steps.push(step);
			fuzz += step.fuzz;
			fuzzNotes.push(...step.fuzzNotes);
			if (step.noOp) {
				noOps.push(step.appliedFile);
			}
			if (step.matches > 1) {
				warnings.push(
					`${hunk.filePath}: pattern matched ${step.matches} places, applied at the first (line ${step.firstMatchLine ?? "?"}). Include more surrounding lines to disambiguate.`,
				);
			}
		} catch (error) {
			failures.push(failureFor(hunk, error));
		}
		await notifyApplyPatchProgress(onProgress, {
			applied: steps.length,
			failed: failures.length,
			total: hunks.length,
		});
	}

	if (failures.length > 0) {
		const result: ApplyPatchResult = {
			summaries: [],
			appliedFiles: [],
			failures,
			hasPartialSuccess: false,
			recoveryInstructions: { mustReadFiles: [], mustNotReadFiles: [], failedFiles: [], warnings: [], noOps: [] },
			details: { fuzz: 0, warnings: [], noOps: [], fuzzNotes: [] },
		};
		result.recoveryInstructions = createRecoveryInstructions(result);
		return result;
	}

	const commit = await commitSimulation(simulation);
	if (commit.failures.length > 0) {
		const committedSteps = steps.filter((step) => commit.committed.has(step.primaryKey));
		const result: ApplyPatchResult = {
			summaries: committedSteps.map((step) => step.summary),
			appliedFiles: committedSteps.map((step) => step.appliedFile),
			failures: commit.failures,
			hasPartialSuccess: commit.committed.size > 0,
			recoveryInstructions: { mustReadFiles: [], mustNotReadFiles: [], failedFiles: [], warnings: [], noOps: [] },
			details: { fuzz, warnings, noOps, fuzzNotes },
		};
		result.recoveryInstructions = createRecoveryInstructions(result);
		return result;
	}

	const result: ApplyPatchResult = {
		summaries: steps.map((step) => step.summary),
		appliedFiles: steps.map((step) => step.appliedFile),
		failures,
		hasPartialSuccess: false,
		recoveryInstructions: { mustReadFiles: [], mustNotReadFiles: [], failedFiles: [], warnings: [], noOps: [] },
		details: { fuzz, warnings, noOps, fuzzNotes },
	};
	result.recoveryInstructions = createRecoveryInstructions(result);
	return result;
}

function isRereadCandidate(failure: ApplyPatchFailure): boolean {
	// ENOENT (missing file), EACCES/EPERM (permission), ENOTDIR/EISDIR (path) are
	// not context mismatches — rereading will not fix them. Only context-line
	// failures (no code, thrown by replaceChunks) benefit from a reread.
	return failure.code === undefined;
}

function createRecoveryInstructions(
	result: Pick<ApplyPatchResult, "appliedFiles" | "failures" | "details">,
): ApplyPatchRecoveryInstructions {
	const mustReadFiles = [...new Set(result.failures.filter(isRereadCandidate).map((failure) => failure.filePath))];
	const mustReadFileSet = new Set(mustReadFiles);
	const failedFileSet = new Set(result.failures.map((failure) => failure.filePath));
	const mustNotReadFiles = [...new Set(result.appliedFiles.filter((filePath) => !mustReadFileSet.has(filePath)))];
	return {
		mustReadFiles,
		mustNotReadFiles,
		failedFiles: [...failedFileSet],
		warnings: result.details.warnings,
		noOps: result.details.noOps,
	};
}

export async function applyPatch(cwd: string, patchText: string, options?: ApplyPatchOptions): Promise<string[]> {
	const result = await applyParsedPatchDetailed(cwd, parseNonEmptyPatch(patchText), undefined, options);
	if (result.failures.length > 0) {
		throw new ApplyPatchError(result.failures[0]?.message ?? "apply_patch failed", result);
	}
	return result.summaries;
}

async function createPendingPatchUpdate(
	cwd: string,
	patchText: string,
	progress?: ApplyPatchProgress,
	previewOverride?: ApplyPatchPreview,
	parsedHunks?: ParsedPatch[],
): Promise<{ text: string; details: ApplyPatchToolDetails | undefined }> {
	const title = progress
		? `Applying patch (${progress.applied + progress.failed}/${progress.total})...`
		: "Applying patch...";
	if (previewOverride) {
		const details: ApplyPatchToolDetails = { preview: previewOverride };
		if (progress) details.progress = progress;
		return {
			text: `${title}\n${formatPatchPreview(previewOverride, cwd)}`,
			details,
		};
	}

	try {
		const hunks = parsedHunks ?? parsePatch(patchText);
		if (hunks.length === 0) {
			return { text: title, details: progress ? { progress } : undefined };
		}

		const preview = await createPatchPreview(cwd, hunks);
		if (preview.files.some((file) => file.diff.trim().length > 0)) {
			const details: ApplyPatchToolDetails = { preview };
			if (progress) details.progress = progress;
			return { text: `${title}\n${formatPatchPreview(preview, cwd)}`, details };
		}
	} catch {
		return {
			text: progress ? title : formatPendingPatchPaths(patchText),
			details: progress ? { progress } : undefined,
		};
	}

	return { text: progress ? title : formatPendingPatchPaths(patchText), details: progress ? { progress } : undefined };
}

/** Tool set the extension manages: `apply_patch` plus Pi's built-in file editors. */
const APPLY_PATCH_TOOL_NAME = "apply_patch";

/**
 * Which tools the extension declares to the model.
 * - `additive`: `apply_patch` next to `edit`/`write` (default).
 * - `replace`: `apply_patch` instead of `edit`/`write`.
 * - `off`: only `edit`/`write`; `apply_patch` stays registered but is not declared to the model.
 */
export type ApplyPatchToolset = "additive" | "replace" | "off";

export const APPLY_PATCH_TOOLSETS: readonly ApplyPatchToolset[] = ["additive", "replace", "off"];

const DEFAULT_APPLY_PATCH_TOOLSET: ApplyPatchToolset = "additive";

/**
 * What to do when a chunk's context lines match several places in the file.
 * - `reject` (default): fail before writing anything and name the duplicate lines.
 * - `first`: apply at the first occurrence and report an ambiguity warning.
 */
export type ApplyPatchAmbiguity = "reject" | "first";

export const APPLY_PATCH_AMBIGUITIES: readonly ApplyPatchAmbiguity[] = ["reject", "first"];

export const DEFAULT_APPLY_PATCH_AMBIGUITY: ApplyPatchAmbiguity = "reject";

/** User-level config file: `~/.pi/agent/apply-patch.json`. */
const CONFIG_FILE_NAME = "apply-patch.json";

export function isApplyPatchToolset(value: unknown): value is ApplyPatchToolset {
	return value === "additive" || value === "replace" || value === "off";
}

export function isApplyPatchAmbiguity(value: unknown): value is ApplyPatchAmbiguity {
	return value === "reject" || value === "first";
}

function resolveAgentDir(): string {
	const configured = process.env.PI_CODING_AGENT_DIR;
	if (!configured) {
		return path.join(homedir(), ".pi", "agent");
	}
	if (configured === "~") {
		return homedir();
	}
	if (configured.startsWith("~/") || configured.startsWith("~\\")) {
		return path.join(homedir(), configured.slice(2));
	}
	return configured;
}

export function applyPatchConfigPath(): string {
	return path.join(resolveAgentDir(), CONFIG_FILE_NAME);
}

/** Raw config object; unreadable or malformed files are treated as empty. */
async function readApplyPatchConfigObject(): Promise<Record<string, unknown>> {
	try {
		const parsed: unknown = JSON.parse(await readFile(applyPatchConfigPath(), "utf-8"));
		return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/** Read the configured toolset. A missing or malformed file falls back to `additive`. */
export async function readApplyPatchToolset(): Promise<ApplyPatchToolset> {
	const config = await readApplyPatchConfigObject();
	return isApplyPatchToolset(config.toolset) ? config.toolset : DEFAULT_APPLY_PATCH_TOOLSET;
}

/** Read the configured ambiguity policy. Missing or malformed falls back to `reject`. */
export async function readApplyPatchAmbiguity(): Promise<ApplyPatchAmbiguity> {
	const config = await readApplyPatchConfigObject();
	return isApplyPatchAmbiguity(config.ambiguous) ? config.ambiguous : DEFAULT_APPLY_PATCH_AMBIGUITY;
}

/** Merge keys into the config file, preserving every key this version does not know about. */
export async function writeApplyPatchConfig(patch: Record<string, unknown>): Promise<void> {
	const filePath = applyPatchConfigPath();
	const next = { ...(await readApplyPatchConfigObject()), ...patch };
	await mkdir(path.dirname(filePath), { recursive: true });
	await writeFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`);
}

export async function writeApplyPatchToolset(toolset: ApplyPatchToolset): Promise<void> {
	await writeApplyPatchConfig({ toolset });
}

function isExtensionManagedTool(toolName: string): boolean {
	return toolName === APPLY_PATCH_TOOL_NAME || STANDARD_EDIT_TOOL_NAMES.some((editToolName) => editToolName === toolName);
}

/** Rewrite a tool list for the given toolset, keeping the order of tools it does not manage. */
export function applyApplyPatchToolset(toolNames: string[], toolset: ApplyPatchToolset): string[] {
	const wanted = new Set<string>();
	if (toolset !== "off") {
		wanted.add(APPLY_PATCH_TOOL_NAME);
	}
	if (toolset !== "replace") {
		for (const editToolName of STANDARD_EDIT_TOOL_NAMES) {
			wanted.add(editToolName);
		}
	}
	const next = toolNames.filter((toolName) => !isExtensionManagedTool(toolName) || wanted.has(toolName));
	for (const toolName of wanted) {
		if (!next.includes(toolName)) {
			next.push(toolName);
		}
	}
	return next;
}

function resolvePatchPath(cwd: string, filePath: string): string {
	return path.resolve(cwd, filePath);
}

async function canonicalMutationPath(filePath: string): Promise<string> {
	try {
		return await realpath(filePath);
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return path.resolve(filePath);
		}
		throw error;
	}
}

/**
 * Enforce the configured toolset on the live session and return it.
 * Runs on session start, model switch, before every agent run, and from the `/apply-patch` command.
 */
async function syncToolset(
	pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">,
	toolset?: ApplyPatchToolset,
): Promise<ApplyPatchToolset> {
	const resolved = toolset ?? (await readApplyPatchToolset());
	pi.setActiveTools(applyApplyPatchToolset(pi.getActiveTools(), resolved));
	return resolved;
}

function describeToolset(toolset: ApplyPatchToolset): string {
	switch (toolset) {
		case "additive":
			return "additive — apply_patch plus edit/write";
		case "replace":
			return "replace — apply_patch instead of edit/write";
		case "off":
			return "off — edit/write only, apply_patch hidden";
	}
}

export function createApplyPatchTool(): ApplyPatchToolDefinition {
	const tool = defineTool({
		name: "apply_patch",
		label: "ApplyPatch",
		description: APPLY_PATCH_FREEFORM_DESCRIPTION,
		parameters: APPLY_PATCH_PARAMS,
		// Pi's public grammar hook: models whose provider sets `compat.supportsOpenAIGrammarTools`
		// receive apply_patch as a native OpenAI custom tool constrained by the Codex Lark grammar.
		// Other providers fall back to the plain function tool.
		constrainedSampling: { type: "grammar", variants: { openai_lark: APPLY_PATCH_LARK_GRAMMAR } },
		prepareArguments: normalizeApplyPatchArguments,
		promptSnippet: "Apply Codex-format file patches with apply_patch",
		promptGuidelines: [
			"Use apply_patch for file edits instead of mutating files through bash, Python scripts, heredocs, or shell redirection.",
			"In *** Add File *** hunks there is no @@ line: every content line, including blank ones, must start with + (a blank file line is a lone '+', never an empty line).",
			"An anchor that matches several places is unsafe: extend the hunk with unique surrounding lines until the pattern matches exactly one place. Use '*** End of File' to target the last occurrence explicitly.",
			"For a very long line, use a partial anchor instead of quoting it: '~-' prefix, '$-' suffix, '*-' contains (context variants '~ ', '$ ', '* '); '+' lines stay literal.",
			"Rename/remove/'everywhere'/'all files' → pass `verify` in the SAME call (mustNotContain the old name, mustContain the new one across a glob) instead of reading or grepping afterwards; a VERIFY_FAIL means the write happened but the invariant does not hold.",
			"After apply_patch succeeds, do not re-read the edited files just to confirm the patch applied.",
		],
		async execute(
			_toolCallId,
			params,
			_signal,
			onUpdate,
			ctx,
		): Promise<AgentToolResult<ApplyPatchToolDetails | undefined>> {
			const normalizedParams = normalizeApplyPatchArguments(params);
			if (!normalizedParams.input) {
				throw new Error("input is required");
			}

			let parsedHunks: ParsedPatch[] | undefined;
			try {
				parsedHunks = parseNonEmptyPatch(normalizedParams.input);
			} catch {
				// createPendingPatchUpdate keeps incomplete or invalid patch text renderable.
			}
			const totalOperations = parsedHunks?.length ?? 0;
			const initialProgress = totalOperations > 0 ? { applied: 0, failed: 0, total: totalOperations } : undefined;
			const pendingUpdate = await createPendingPatchUpdate(
				ctx.cwd,
				normalizedParams.input,
				initialProgress,
				undefined,
				parsedHunks,
			);
			onUpdate?.({
				content: [{ type: "text", text: pendingUpdate.text }],
				details: pendingUpdate.details,
			});

			const preview = pendingUpdate.details?.preview;
			const rejectAmbiguous = (await readApplyPatchAmbiguity()) === "reject";
			const result = await applyParsedPatchDetailed(
				ctx.cwd,
				parsedHunks ?? parseNonEmptyPatch(normalizedParams.input),
				async (progress) => {
					const progressUpdate = await createPendingPatchUpdate(
						ctx.cwd,
						normalizedParams.input,
						progress,
						preview,
						parsedHunks,
					);
					onUpdate?.({
						content: [{ type: "text", text: progressUpdate.text }],
						details: progressUpdate.details,
					});
				},
				{ rejectAmbiguous },
			);
			if (result.failures.length > 0) {
				const failureLines = result.failures.map(
					(failure) => `- ${failure.filePath} (${failure.operation}): ${failure.message}`,
				);
				const mustReadFiles = result.recoveryInstructions.mustReadFiles;
				const mustReadText = mustReadFiles.join(" and ");
				return {
					content: [
						{
							type: "text",
							text: [
								result.hasPartialSuccess ? "apply_patch partially failed." : "apply_patch failed.",
								"Failed:",
								...failureLines,
								mustReadFiles.length > 0 ? `Recovery: MUST read ${mustReadText} before retrying.` : "",
								result.appliedFiles.length > 0
									? "Earlier file actions in this patch were already applied."
									: "No file actions were applied.",
								result.recoveryInstructions.mustNotReadFiles.length > 0
									? "Recovery: MUST NOT reread other files from this patch unless a specific dependency requires it."
									: "",
							]
								.filter((line) => line.length > 0)
								.join("\n"),
						},
					],
					isError: true,
					details: preview ? { preview, result } : { result },
				};
			}

			const postLines = [
				...result.details.fuzzNotes,
				...result.recoveryInstructions.warnings,
				...(result.recoveryInstructions.noOps.length > 0
					? [`No-op for: ${result.recoveryInstructions.noOps.join(", ")} (content was already identical).`]
					: []),
				...(normalizedParams.verifyDropped ? [IGNORED_VERIFY_LINE] : []),
			];

			const finalized = await finalizeSuccessfulPatch(ctx.cwd, result, normalizedParams.verify, postLines);
			const details: ApplyPatchToolDetails = finalized.verification
				? preview
					? { preview, result, verification: finalized.verification }
					: { result, verification: finalized.verification }
				: preview
					? { preview, result }
					: { result };
			return {
				content: [
					{ type: "text", text: finalized.lines.join("\n") },
				],
				...(finalized.isError ? { isError: true } : {}),
				details,
			};
		},
		renderCall(args, theme, context) {
			const title = theme.fg("toolTitle", theme.bold("apply_patch"));
			if (!context.argsComplete) {
				return new Text(`${title} ${theme.fg("muted", "patching…")}`, 0, 0);
			}

			const normalizedArgs = normalizeApplyPatchArguments(args);
			const renderState = getApplyPatchRenderState(context.toolCallId, context.cwd, normalizedArgs.input);
			if (renderState.callText.length === 0) {
				return new Text(title, 0, 0);
			}
			return new Text(`${title} ${theme.fg("muted", `· ${renderState.callText}`)}`, 0, 0);
		},
		renderResult(result, options, theme, context) {
			const component = new Container();
			component.addChild(new Spacer(1));
			const details = result.details;
			const preview = details?.preview;
			const patchResult = details?.result;
			const verification = details?.verification;
			const failures = patchResult?.failures ?? [];
			const verifyFailures = verification?.failures ?? [];
			const patchFailed = failures.length > 0;
			const verifyFailed = verifyFailures.length > 0;
			const partialSuccess = patchResult?.hasPartialSuccess ?? false;
			const ambiguousFailure = failures.some((failure) => failure.message.startsWith("Ambiguous anchor"));
			const progress = details?.progress;
			const text = result.content
				.filter((block) => block.type === "text")
				.map((block) => (typeof block.text === "string" ? block.text : ""))
				.filter((value) => value.length > 0)
				.join("\n");

			const title = progress
				? `Applying patch (${progress.applied + progress.failed}/${progress.total})`
				: options.isPartial
					? "Applying patch"
					: patchFailed
						? partialSuccess
							? "Patch partially failed"
							: ambiguousFailure
								? "Patch rejected · ambiguous anchor"
								: "Patch failed"
						: verifyFailed
							? "Patch applied · verification failed"
							: "Applied patch";
			component.addChild(new Text(theme.fg("toolTitle", theme.bold(title)), 0, 0));

			if (!preview) {
				if (!options.isPartial && text.length > 0) {
					component.addChild(new Spacer(1));
					component.addChild(new Text(theme.fg(context.isError ? "error" : "toolOutput", text), 0, 0));
				}
				return component;
			}

			// A patch that failed before writing anything has no diff to show: the error is the output.
			const showPreview = !patchFailed || partialSuccess;
			if (showPreview) {
				const appliedFiles = patchResult ? new Set(patchResult.appliedFiles) : undefined;
				const files = appliedFiles
					? preview.files.filter(
							(file) =>
								appliedFiles.has(file.filePath) ||
								(file.movePath !== undefined && appliedFiles.has(file.movePath)),
						)
					: preview.files;
				const body = renderPatchPreview({ ...preview, files }, context.cwd, theme, options.expanded);
				if (body.length > 0) {
					component.addChild(new Spacer(1));
					component.addChild(new Text(body, 0, 0));
				}
			}

			if (options.isPartial) {
				return component;
			}

			if (patchFailed || verifyFailed) {
				if (text.length > 0) {
					component.addChild(new Spacer(1));
					component.addChild(new Text(theme.fg("error", text), 0, 0));
				}
				return component;
			}

			// The long content string (summaries) is redundant with the headers; only the notices that
			// are invisible elsewhere in the TUI are repeated here.
			const warningLines = patchResult?.recoveryInstructions.warnings ?? [];
			const mutedLines = [
				...(patchResult?.details.fuzzNotes ?? []),
				...(patchResult && patchResult.recoveryInstructions.noOps.length > 0
					? [
							`No-op for: ${patchResult.recoveryInstructions.noOps.join(", ")} (content was already identical).`,
						]
					: []),
				...(verification
					? [
							`VERIFY_OK checks=${verification.checks} files=${verification.scannedFiles}`,
							...verification.warnings.map((warning) => `note: ${warning}`),
						]
					: []),
			];
			if (warningLines.length > 0) {
				component.addChild(new Spacer(1));
				component.addChild(new Text(theme.fg("warning", warningLines.join("\n")), 0, 0));
			}
			if (mutedLines.length > 0) {
				component.addChild(new Spacer(1));
				component.addChild(new Text(theme.fg("muted", mutedLines.join("\n")), 0, 0));
			}
			return component;
		},
	});

	return Object.assign(tool, {
		freeform: {
			type: "grammar",
			syntax: "lark",
			definition: APPLY_PATCH_LARK_GRAMMAR,
		} satisfies FreeformToolFormat,
	});
}

function describeAmbiguity(ambiguity: ApplyPatchAmbiguity): string {
	return ambiguity === "reject"
		? "reject - a pattern that matches several places fails the patch before writing"
		: "first - a pattern that matches several places edits the first one and reports a warning";
}

export function registerApplyPatchExtension(pi: ApplyPatchExtensionAPI): void {
	pi.registerTool(createApplyPatchTool());

	pi.on("session_start", async () => {
		await syncToolset(pi);
	});

	pi.on("model_select", async () => {
		await syncToolset(pi);
	});

	pi.on("before_agent_start", async () => {
		await syncToolset(pi);
	});

	pi.registerCommand("apply-patch", {
		description:
			"Choose the file-editing toolset (additive/replace/off) or the ambiguous-anchor policy (reject/first)",
		getArgumentCompletions: (argumentPrefix) => {
			const trimmed = argumentPrefix.trimStart();
			const [head, ...rest] = trimmed.split(/\s+/);
			if (head === "ambiguity") {
				const valuePrefix = (rest[0] ?? "").trim();
				return APPLY_PATCH_AMBIGUITIES.filter((ambiguity) => ambiguity.startsWith(valuePrefix)).map(
					(ambiguity) => ({
						value: `ambiguity ${ambiguity}`,
						label: ambiguity,
						description: describeAmbiguity(ambiguity),
					}),
				);
			}
			const completions: Array<{ value: string; label: string; description: string }> = APPLY_PATCH_TOOLSETS.filter(
				(toolset) => toolset.startsWith(trimmed),
			).map((toolset) => ({
				value: toolset,
				label: toolset,
				description: describeToolset(toolset),
			}));
			if ("ambiguity".startsWith(trimmed)) {
				completions.push({
					value: "ambiguity ",
					label: "ambiguity",
					description: "Ambiguous-anchor policy: reject (default) or first",
				});
			}
			return completions;
		},
		handler: async (args, ctx) => {
			const requested = args.trim().toLowerCase();
			const report = async (toolset: ApplyPatchToolset) => {
				const ambiguity = await readApplyPatchAmbiguity();
				ctx.ui.notify(
					[
						`toolset: ${describeToolset(toolset)}`,
						`ambiguity: ${describeAmbiguity(ambiguity)}`,
						`active tools: ${pi.getActiveTools().join(", ")}`,
						`config: ${applyPatchConfigPath()}`,
					].join("\n"),
					"info",
				);
			};

			if (requested === "ambiguity" || requested.startsWith("ambiguity ")) {
				const values = requested.split(/\s+/);
				const value = values[1];
				if (value === undefined || value === "status") {
					const current = await readApplyPatchAmbiguity();
					ctx.ui.notify(
						[
							`ambiguity: ${describeAmbiguity(current)}`,
							`config: ${applyPatchConfigPath()}`,
							"set it with /apply-patch ambiguity reject or /apply-patch ambiguity first",
						].join("\n"),
						"info",
					);
					return;
				}
				if (!isApplyPatchAmbiguity(value)) {
					ctx.ui.notify(
						`Unknown ambiguity policy "${value}". Use one of: ${APPLY_PATCH_AMBIGUITIES.join(", ")}.`,
						"warning",
					);
					return;
				}
				await writeApplyPatchConfig({ ambiguous: value });
				ctx.ui.notify(`ambiguity: ${describeAmbiguity(value)}\nconfig: ${applyPatchConfigPath()}`, "info");
				return;
			}

			if (requested === "" || requested === "status") {
				const current = await readApplyPatchToolset();
				if (requested === "status") {
					await report(current);
					return;
				}
				const labels = APPLY_PATCH_TOOLSETS.map((toolset) => describeToolset(toolset));
				const picked = await ctx.ui.select(`apply_patch toolset (current: ${current})`, [
					...labels,
					"status — show the current setting and active tools",
				]);
				const pickedToolset = APPLY_PATCH_TOOLSETS.find((toolset) => picked?.startsWith(toolset));
				if (pickedToolset === undefined) {
					await report(current);
					return;
				}
				await writeApplyPatchToolset(pickedToolset);
				await report(await syncToolset(pi, pickedToolset));
				return;
			}

			if (!isApplyPatchToolset(requested)) {
				ctx.ui.notify(
					`Unknown toolset "${requested}". Use one of: ${APPLY_PATCH_TOOLSETS.join(", ")} (or run /apply-patch without arguments).`,
					"warning",
				);
				return;
			}

			await writeApplyPatchToolset(requested);
			await report(await syncToolset(pi, requested));
		},
	});
}

export default registerApplyPatchExtension;

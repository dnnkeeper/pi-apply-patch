import { mkdir, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { replacementsAroundContext, SourceText } from "./line-endings.js";
import {
	EXACT_MATCH_MODE,
	parseNonEmptyPatch,
	type ParsedPatch,
	type PatchChunk,
	type PatchPatternLine,
} from "./parse.js";
import { createPatchDiff } from "./render.js";
import type {
	ApplyPatchFailure,
	ApplyPatchOperation,
	ApplyPatchOptions,
	ApplyPatchPreview,
	ApplyPatchPreviewFile,
	ApplyPatchProgress,
	ApplyPatchProgressCallback,
	ApplyPatchRecoveryInstructions,
	ApplyPatchResult,
} from "./index.js";
import { writeFileAtomic } from "./write-file-atomic.js";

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

export class PatchApplicationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PatchApplicationError";
	}
}

function hasErrorCode(error: unknown, code: string): boolean {
	return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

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

function normalizeSeekLine(line: string): string {
	return line
		.trim()
		.replace(/[‐‑‒–—―−]/g, "-")
		.replace(/[‘’‚‛]/g, "'")
		.replace(/[“”„‟]/g, '"')
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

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

export async function createPatchPreview(cwd: string, hunks: ParsedPatch[]): Promise<ApplyPatchPreview> {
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

export async function applyParsedPatchDetailed(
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

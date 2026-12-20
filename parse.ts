import type { ContextLineIndex } from "./line-endings.js";

export type PatchLineMatch = "exact" | "prefix" | "suffix" | "contains";

/**
 * One line of a chunk's search pattern. `exact` compares the whole line; the other modes match a
 * fragment, so a very long line does not have to be quoted in full.
 */
export type PatchPatternLine = { text: string; match: PatchLineMatch };

export type PatchChunk = {
	changeContexts: string[];
	oldLines: PatchPatternLine[];
	newLines: string[];
	contextLineIndices: ContextLineIndex[];
	isEndOfFile: boolean;
};

export type ParsedPatch =
	| { type: "add"; filePath: string; content: string }
	| { type: "delete"; filePath: string }
	| { type: "update"; filePath: string; movePath?: string; chunks: PatchChunk[] };

export class PatchParseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PatchParseError";
	}
}

export const EXACT_MATCH_MODE = "exact" as const;

export function normalizePatchText(patchText: string): string {
	return patchText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function stripHeredoc(input: string): string {
	const heredocMatch = input.match(/^(?:cat\s+)?<<['"]?(\w+)['"]?\s*\n([\s\S]*?)\n\1\s*$/);
	if (heredocMatch) {
		return heredocMatch[2] ?? input;
	}
	return input;
}

const FILE_HEADER_MARKERS = [
	["add", "*** Add File: "],
	["delete", "*** Delete File: "],
	["update", "*** Update File: "],
] as const;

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

export function parsePatch(patchText: string): ParsedPatch[] {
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

export function parseNonEmptyPatch(patchText: string): ParsedPatch[] {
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

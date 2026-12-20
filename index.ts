import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import {
	defineTool,
	type ExtensionAPI,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { parseNonEmptyPatch, parsePatch, type ParsedPatch } from "./parse.js";
import {
	clearApplyPatchRenderState,
	createPatchDiff,
	displayPath,
	formatInFlightCallText,
	formatPatchFilePath,
	formatPatchPreview,
	formatPendingPatchPaths,
	getApplyPatchRenderState,
	PATCH_PREVIEW_MAX_CHARS,
	PATCH_PREVIEW_MAX_LINES,
	renderPatchPreview,
	truncatePreview,
} from "./render.js";
import { applyParsedPatchDetailed, createPatchPreview } from "./apply.js";
export { ApplyPatchError, applyPatch, applyPatchDetailed, PatchApplicationError } from "./apply.js";
import {
	type ApplyPatchVerification,
	type ApplyPatchVerifyCheck,
	finalizeSuccessfulPatch,
	IGNORED_VERIFY_LINE,
	normalizeVerifyChecks,
} from "./verify.js";
import { writeFileAtomic } from "./write-file-atomic.js";

export { PatchParseError, extractPatchedPaths } from "./parse.js";
export {
	clearApplyPatchRenderState,
	displayPath,
	formatInFlightCallText,
	formatPatchFilePath,
	formatPatchPreview,
	PATCH_PREVIEW_MAX_CHARS,
	PATCH_PREVIEW_MAX_LINES,
	truncatePreview,
};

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

export type ApplyPatchOperation = "add" | "delete" | "update";

/** Per-call behaviour overrides; the extension resolves them from `apply-patch.json`. */
export type ApplyPatchOptions = {
	/** Reject (write nothing) when a chunk's pattern matches several places. Defaults to `true`. */
	rejectAmbiguous?: boolean;
};

export type ApplyPatchPreviewFile = {
	filePath: string;
	movePath?: string;
	operation: ApplyPatchOperation;
	diff: string;
	added: number;
	removed: number;
};

export type ApplyPatchPreview = {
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

export type ApplyPatchProgress = {
	applied: number;
	failed: number;
	total: number;
};

export type ApplyPatchProgressCallback = (progress: ApplyPatchProgress) => Promise<void> | void;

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

export type ApplyPatchRenderState = {
	cwd: string;
	patchText: string;
	callText: string;
};

export type ApplyPatchThemeColor =
	| "accent"
	| "error"
	| "muted"
	| "toolDiffAdded"
	| "toolDiffContext"
	| "toolDiffRemoved"
	| "toolOutput"
	| "toolTitle"
	| "warning";

export type ApplyPatchTheme = {
	fg: (name: ApplyPatchThemeColor, text: string) => string;
	bold: (text: string) => string;
	inverse: (text: string) => string;
};

const GPT_APPLY_PATCH_PROVIDERS = new Set(["openai", "openai-codex", "azure-openai-responses", "github-copilot"]);
const GPT_APPLY_PATCH_APIS = new Set(["openai-responses", "openai-codex-responses"]);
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

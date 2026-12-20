# pi-apply-patch

A [Pi](https://github.com/earendil-works/pi) extension that adds an `apply_patch` tool: the Codex-format, freeform file-editing tool, with atomic writes and precise failure reporting.

By default the tool is **additive** — the model sees `apply_patch` next to Pi's built-in `edit` / `write`. It can also replace those tools or be switched off at runtime; see [Toolset](#toolset).

## Requirements

- Pi `@earendil-works/pi-coding-agent` 1.3.0 or newer (verified on 1.4.0).
- `diff` and `typebox` resolvable from the extension folder.

When the extension is loaded straight out of a git checkout, `diff` comes from an `npm install` there
— a git-installed package is not dependency-installed automatically. Without it the extension fails to
load (`Cannot find module 'diff'`) and `apply_patch` silently disappears from the toolset while every
other tool keeps working, so the failure is easy to miss. `node_modules/` in that checkout is a working
dependency, not build output.

## The tool

`apply_patch` takes one freeform string (not JSON), wrapped in an envelope:

```
*** Begin Patch
*** Add File: hello.txt
+Hello world.

Second line of the new file.
*** Update File: example.txt
@@
 Hello from the original text file.
+Second line added.
*** End Patch
```

Three hunk types:

| Hunk | What it does |
| --- | --- |
| `*** Add File: <path>` | Creates a file. No `@@` line; every content line starts with `+` (a blank file line is a lone `+`). Refuses to overwrite an existing path. |
| `*** Update File: <path>` | Edits in place, optionally followed by `*** Move to: <path>`. Each chunk starts with a bare `@@`; unchanged lines are prefixed with one space, removals with `-`, additions with `+`. Context must match the file exactly (or use a [partial anchor](#partial-anchors-for-long-lines)). `@@ <text>` is not a comment: `<text>` must be a line that exists in the file (it is searched as an anchor and the block is rejected when it is absent), but it does not steer placement — the `-`/` ` lines below it do. |
| `*** Delete File: <path>` | Deletes a file. Header only, no body. |

One patch may hold hunks for several files. Chunks inside a single `Update File` apply top to bottom, so a later chunk sees the result of the previous one.

### Partial anchors for long lines

A context or removed line can match a fragment instead of the whole line, which matters for minified
or otherwise very long lines:

| Form | Matches a line that… |
| --- | --- |
| `~-text` (context: `~ text`) | starts with `text` |
| `$-text` (context: `$ text`) | ends with `text` |
| `*-text` (context: `* text`) | contains `text` |

The whole matched line is what gets removed or replaced, so the `+` side stays literal. Exact matching
is still the default: `-text` keeps its old meaning even when `text` starts with `~`, `$` or `*`,
because the marker is the first character of the hunk line, before the diff sign. Partial lines obey
the same ambiguity policy: two matching lines are rejected unless `ambiguous` is set to `first`.

```
*** Update File: dist/app.js
@@
~-const CONFIG={api:
+const CONFIG={api:"http://localhost:3000",debug:true};
```

### Arguments

| Argument | Required | What it is |
| --- | --- | --- |
| `input` | yes | The patch text above — the whole `*** Begin Patch` … `*** End Patch` envelope. |
| `verify` | no | Post-write assertions checked in the same call (see below). |

### `verify` — assert the invariant the diff cannot prove

A patch proves that it *matched*; it cannot prove a property now holds for the whole project — that a
removed name occurs nowhere else, or that a heading survived a renumbering. `verify` closes that gap in
the same round-trip (`verify.ts`):

```json
"verify": [
  { "path": "**/*.md", "mustNotContain": ["Work mode", "FAST"] },
  { "path": "project/AGENTS.md", "mustContain": ["Evidence"] }
]
```

| Field | Meaning |
| --- | --- |
| `path` | Scope: a file, a directory (recursive), or a glob (`**` spans directories, `*`/`?` stay inside one segment). Omitting it checks only the files this patch wrote. |
| `mustContain` | Each substring must appear at least once in the scope. A bare string is accepted for one needle. |
| `mustNotContain` | Each substring must appear nowhere in the scope. A bare string is accepted for one needle. |
Limits (applied without failing the patch): 20 checks, 20 needles per check, 200 chars per needle, 2000
files scanned, 2 MB per file, binary files skipped. Skipped files are reported in a `note:` line instead
of being silently treated as clean. Needles are case-sensitive literal substrings per line — no regex,
no shell, nothing to escape.

The verdict is one machine-stable line:

```
VERIFY_OK checks=2 files=3
VERIFY_FAIL 1 of 2 check(s) — patch applied, invariant does not hold
- mustNotContain "Work mode" still present: project/AGENTS.md:28, project/.ai_memory/active_task.md:8
Fix the file(s) above with another apply_patch call (no re-read needed: the hits give file:line), or drop the check if the invariant was wrong.
```

A failing check sets `isError: true` but does **not** roll the write back: the change is on disk and the
message names `file:line` for the next call. Without `verify`, behaviour is byte-identical to before.

`verify` sent with a `path` but no needles is **not** treated as a pass: the result carries
`VERIFY_SKIPPED — … this is not a pass`, with the exact shape to resend. Small models do drop nested
arrays, so this is the common real-world failure, and silence would be a lie.

### What happens on failure

- **Failures are real errors.** A rejected or partially applied patch returns the tool result with `isError: true`, so codemode scripts and other callers see a rejected promise instead of a success string containing "failed".
- **Validation is cumulative and writes nothing.** Every hunk is applied to an in-memory copy of the files first, in patch order. A second `*** Update File` section for the same path sees the result of the first one, and is validated against it. Only when every hunk applies is anything written. This makes `Delete File` + `Add File` in one call a valid whole-file rewrite.
- **Nothing is written when a hunk does not match.** On a context mismatch the tool reports the closest matching window (1-based line number, matched/total lines, match percent), shows only the differing expected/actual line pairs, and gives explicit accept/decline guidance.
- **Concurrent changes abort the commit.** Before the first write, every touched file is re-read; if it no longer matches what validation saw, the whole patch is refused with "File changed on disk while the patch was being prepared" and nothing is written.
- **No silent overwrite.** `Add File` onto a path that still exists is rejected together with the whole patch; use `Update File`, or `Delete File` first (in this call or an earlier one). The same guard applies to `*** Move to:`: an existing destination is rejected unless it was deleted earlier in the same patch.
- **A missing final newline stays missing.** Editing a file that does not end with an EOL does not add one, so the edit does not produce a spurious EOF diff.
- **Text only.** `Update File` and `Move to` refuse files that are not UTF-8 text (NUL bytes) or exceed the 8 MB apply_patch limit; `Delete File` still works on any file.
- **Ambiguity is rejected.** By default, a chunk whose context lines match several places fails the whole patch before anything is written, and the error lists the duplicate line numbers. Set `ambiguous: "first"` to restore legacy behaviour: apply at the first match and emit a warning.
- **No-ops are reported.** A hunk that leaves the file byte-identical is reported as a no-op instead of a silent success.
- **Fuzzy matches are reported.** A hunk that only matched after ignoring trailing whitespace, indentation, or typographic variants returns a `FUZZ` note naming the file and line. When indentation differs and a delta can be inferred, added lines are re-indented to the file; otherwise the note warns that the delta could not be inferred. Context lines are never rewritten.
- **The UTF-8 BOM is preserved**, including when the first line itself is edited.
- **Atomic writes.** Files are written through a temp file plus rename, serialized per path, with a retry for the Windows `EPERM` case.

### TUI output

The tool row shows the diff that was applied, colour-coded, rather than just a summary:

```
 Applied patch

 ~ src/api.ts +2 -1
     10 export async function fetchUser(id: string) {
   - 11   return request(id);
   + 11   const user = await request(id);
   + 12   return user;
     13 }
 + src/new.ts new +1
   +  1 export const created = true;
 - docs/old.md deleted -1
```

Added lines are green, removed lines red, context lines muted and syntax-highlighted, and changed
tokens inside a replaced pair are highlighted. A collapsed row keeps a smart window around the first
changed hunk; expanding it (`ctrl+o` or a click) shows the whole diff, capped at 400 lines. Headers
distinguish `new`, `deleted` and `moved` files, and a blank line separates files.

Failures are never hidden behind the diff: when nothing was written the intended diff is suppressed and
the error text is shown in red; a partial failure shows only the files that were actually written, plus
the failure reason. An ambiguous anchor is rejected as `Patch rejected · ambiguous anchor` with the
duplicate line numbers instead of a diff; in `ambiguous: "first"` mode the warning appears under the
diff. No-op notes and `VERIFY_OK` are printed there too.

The preview is a hunked diff, not the file: only changed lines plus 3 lines of context are kept, so a
one-line edit in a 5000-line file previews as a handful of lines and the edit is never hidden behind
unchanged context. Add/delete previews of huge files are capped at 400 lines / 50 KB per file with an
explicit `… N more diff line(s)` marker, and a single very long line is truncated to 500 characters.
The model still receives only the summary lines; the diff is display metadata.

### Prompt integration

The description is written for a model that has never seen the tool: it states the envelope first, then
the line rules where patches actually fail (one `' '`/`-`/`+` per line, no unified-diff ranges, verbatim
context, top-to-bottom chunk order), then `verify`, then a full multi-hunk example, and ends with the two
anti-patterns — re-reading files to confirm a patch, and retrying a failed patch unchanged. Prompt
guidelines add the short forms (Add File has no `@@`; duplicate anchors must be disambiguated or
rejected; use `verify` instead of a follow-up grep). On providers that support OpenAI grammar tools the
patch is constrained by the Codex Lark grammar; everyone else gets the plain function tool.

## Tests

```sh
npm test                        # runs every suite below in a fresh process (lab/run-all.mjs)
npm run typecheck               # tsc --noEmit

node lab/verify.test.mjs        # verify.ts: scopes, globs, needles, skipped-file notes — 33 checks, no SDK
node lab/description.test.mjs   # the description's worked example must apply; every rule it states must hold — 26 checks
node lab/claims.test.mjs        # behavioural claims in the docs: rewrite routes, @@ anchors, verify gating — 11 checks
node lab/partial-anchors.test.mjs # prefix/suffix/contains anchors, partial context, ambiguity, CRLF — 22 checks
node lab/atomicity.test.mjs     # cumulative validation, BOM, fuzz re-indent, no partial writes — 50 checks
node lab/ambiguity.test.mjs     # ambiguous-anchor policy, execute wiring and config-file merging — 26 checks
node lab/preview.test.mjs       # preview bounds, composition, moves: hunked diff, caps, long lines — 20 checks
node lab/render.test.mjs        # TUI renderer: diff colours, collapse/expand, failures, CRLF — 35 checks
node lab/e2e-jiti.test.mjs      # index.ts through jiti: real patch + verify round-trip — 18 checks
```

CI runs `npm ci`, `npm run typecheck` and `npm test` on Ubuntu and Windows (`.github/workflows/test.yml`).

The first two suites are the guard against a lying prompt: `description.test.mjs` extracts the example
out of the tool description, applies it to a matching fixture, and asserts each prose rule the
description states; `claims.test.mjs` does the same for behavioural claims in this README (the
whole-file rewrite routes, what `@@ <text>` really does, `verify` being skipped on a failed patch). The
SDK-dependent suites load `index.ts` through `jiti` exactly as Pi does, so they need `diff`, `typebox` and
the Pi packages resolvable from the extension folder. The older `lab/run*.mjs` scripts run against a
prebuilt `lab/out/`.

## Toolset

Which file-editing tools the model sees is a setting, switchable inside a session:

| Mode | Tools declared to the model |
| --- | --- |
| `additive` (default) | `apply_patch` **and** `edit` / `write` |
| `replace` | `apply_patch` instead of `edit` / `write` |
| `off` | only `edit` / `write`; `apply_patch` stays registered but is not declared |

### In a session

```
/apply-patch                     # pick from a list
/apply-patch status              # current modes, active tools, config path
/apply-patch additive
/apply-patch replace
/apply-patch off
/apply-patch ambiguity            # show the current ambiguous-anchor policy
/apply-patch ambiguity reject     # default: duplicate anchors fail the patch
/apply-patch ambiguity first      # legacy: edit the first match and warn
```

Argument completion is available (`/apply-patch rep<Tab>`). A change applies immediately — no `/reload` — and prints the mode, the resulting active tools and the config path. An unknown argument is rejected with a warning and changes nothing.

### Config file

The mode is read from `<agent-dir>/apply-patch.json` (usually `~/.pi/agent/apply-patch.json`; `PI_CODING_AGENT_DIR` is honored):

```json
{
  "toolset": "additive",
  "ambiguous": "reject"
}
```

`/apply-patch <mode>` rewrites this file, so the choice is global for new sessions too. A missing or malformed file falls back to `additive` / `reject`. The extension re-applies the mode on `session_start`, on model switch, and before every agent run, so it also corrects a tool set restored from an old session transcript.

### Ambiguous anchors

`ambiguous` controls what happens when a chunk's `-`/` ` lines (exact or partial) match several places in the file:

| Value | Behaviour |
| --- | --- |
| `reject` (default) | The whole patch fails before anything is written. The error names the duplicate line numbers and asks for unique context. |
| `first` | The chunk edits the first match and the result carries an ambiguity warning with the occurrence count and the line used. |

`*** End of File` is an explicit request for the last occurrence, so duplicate matches elsewhere do not count as ambiguous there. The policy is read for every `apply_patch` call, so a `/apply-patch ambiguity …` change applies immediately.

## Install

1. Clone the repo into your Pi extensions folder so the folder name matches the package name:

   ```
   git clone https://github.com/dnnkeeper/pi-apply-patch.git "<agent-dir>/extensions/pi-apply-patch"
   ```

   `<agent-dir>` is usually `~/.pi/agent`.

2. Make sure `diff` and `typebox` resolve from that folder, for example:

   ```
   npm install diff typebox
   ```

3. Register the package in `<agent-dir>/settings.json`:

   ```json
   {
     "packages": ["pi-apply-patch", "..."]
   }
   ```

4. Restart Pi or run `/reload`. `apply_patch` is then available next to `edit` / `write`; use `/apply-patch` to change the toolset.

## Update

```
git pull
```

inside the extension folder, then `/reload` in Pi.

## Files

- `index.ts` — tool definition, toolset command/config, and public re-exports.
- `apply.ts` — matching, cumulative validation, commit and the legacy `applyPatch` API.
- `parse.ts` — Codex-format patch parser (hunks, partial anchors, move/delete headers).
- `render.ts` — diff previews, TUI rendering and the in-flight call summary.
- `verify.ts` — post-write assertions (`verify`).
- `line-endings.ts` — line-ending/BOM helpers.
- `write-file-atomic.ts` — atomic file writes.
- `lab/` — regression suites and ad-hoc patch scripts.
- `LICENSE` — license text.

`node_modules/` and editor backups (`*.bak`) are intentionally not committed.

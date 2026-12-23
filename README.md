# gitstuff

A local web UI for working with Git repositories, written in Node.js
and styled with [daisyUI](https://daisyui.com) + Tailwind CSS.
Point it at a folder and get branches, worktrees, history, file playback, staging, rebasing and more.

```sh
node bin/gitstuff.js C:\path\to\repo      # or: npm start -- <repo>
node bin/gitstuff.js                       # pick a repo in the UI
```

Options: `--port <n>` (default 4567, falls back to the next free port), `--no-open` (don't launch the browser).
Install globally with `npm link` to get a `gitstuff` command.

Requirements: Node 20.19+, 22.12+ or 24+, npm dependencies, and `git` on your `PATH`. Everything runs through your own git, so your config,
hooks, credential helpers and SSH keys all apply.

## Features

| Area | What you can do |
| --- | --- |
| **Changes** | Staged / unstaged / untracked lists, multi-select (Ctrl/Shift), stage or discard **files, hunks or individual lines**, unified/split diffs with intra-line highlights, image before/after, commit with amend / sign-off / skip-hooks, commit & push, undo last commit, add to `.gitignore`, clean untracked |
| **Conflicts** | Banner for in-progress merge / rebase / cherry-pick / revert with Continue / Skip / Abort, conflict marker view, "use ours / theirs", mark resolved |
| **History** | Commit graph across all branches or any ref, search by message/SHA, author, path, or code added/removed (`-S`), first-parent / no-merges, full commit details with per-file diffs, branches containing a commit |
| **Commit actions** | Checkout, branch / tag here, cherry-pick, revert, reset (soft/mixed/keep/hard), merge, **visual interactive rebase** (pick / reword / edit / squash / fixup / drop / drag to reorder) |
| **Branches** | Local & remote with upstream, ahead/behind, merged and "gone" status; checkout, create, rename, delete (local & remote), set/unset upstream, fast-forward without checkout, merge, rebase, compare; bulk-delete merged or gone branches |
| **Worktrees** | Manage worktrees and create task workspaces with a live development container and persistent dependency volumes |
| **File history player** | Pick a file, then play through each revision like a video: ⏮ ◀ ▶ ⏭, speed control, slider and timeline; the whole file or changes only, scrolls to each change, follows renames; ← → Space keyboard controls |
| **Files** | Browse the tree at any revision or the working tree, view content, **blame** with age heat, jump to commits, estimate code knowledge, and find semantic references in the working tree |
| **Search** | `git grep`, opt-in SQLite code and commit indexes across selected repositories, and Tree-sitter structural patterns |
| **Stashes** | Create (incl. untracked / staged only / keep index), view files & diffs, apply, pop, drop, branch from stash |
| **Tags & remotes** | Create annotated/lightweight tags, push, delete locally/remotely; add / rename / edit / prune remotes, open remote in browser |
| **Compare** | Ahead/behind commits and three-dot file diff between any two refs |
| **Review** | Review GitHub, GitLab and Azure DevOps pull requests, save draft comments and suggest changes, filter reviews, inspect PR dependencies and checks, request changes, approve and complete |
| **Docker** | Run a commit, branch or PR with a Dockerfile template or Compose; manage previews, logs, containers and images |
| **Reflog** | Every position HEAD has been at — recover from bad resets and rebases |
| **Insights** | Commit counts, contributors, commits per month, weekday × hour heatmap, hotspot files, repo size, `git gc` |
| **Console & activity** | Run any git command; log of every mutating command gitstuff ran |
| **Settings** | Commit identity, recommended config toggles, edit any local/global config |
| **General** | Fetch / pull (merge/rebase/ff-only) / push (force-with-lease) in the top bar, branch switcher (Ctrl+B), command palette (Ctrl+K), `1`–`9` to switch views, `r` to refresh, 14 daisyUI themes (◐ button or `?theme=nord`), recent repos, folder browser, clone & init |

Code views and diffs highlight supported languages based on the file name. Unknown languages,
snippets over 256K UTF-16 code units and lines over 10,000 code units are shown as plain text; search snippets
and individual diff hunks do not have syntax context outside the displayed text. Conflict results
remain editable as text, with an optional highlighted preview.

## Search and local plugins

**Search → Indexed search** builds snapshots only when requested, for the selected recent repositories.
The SQLite FTS index contains tracked and non-ignored untracked working-tree text and commit messages
from branches, tags and HEAD. It is stored under `~/.gitstuff-search` (or `.gitstuff-search` under
`GITSTUFF_HOME`) and can contain sensitive data. Files are created with owner-only permissions on
Unix; on Windows they inherit directory ACLs. Rebuild to refresh a stale snapshot or remove selected
indexes from the UI. A search treats its input as a tokenized phrase, not a substring or a regex.
Locations can be stale. Each repository considers at most 2,000 files, 128 KiB per file, 4 MiB of
source, 30,000 lines, 4,000 characters per line and 2,000 commits. Databases are limited to 32 MiB,
and results to 100 per repository. Skips are reported; indexing is not a complete audit.
Concurrent changes from separate gitstuff processes are not serialized.

**Structural search** matches code-like Tree-sitter patterns against the working tree or a Git
revision. Try TypeScript `console.log($VALUE)`, JavaScript `fetch($URL)`, Python `print($VALUE)`,
or CSS `color: $VALUE;`;
`$$$ARGS` can match multiple arguments. Choose JavaScript/JSX, TypeScript, TSX, Python, Go, Rust,
HTML or CSS. This is syntax matching, not type or semantic analysis. Up to 500 matching-language
files, 256 KiB per file, 12 MiB in total and 500 results are scanned, with skipped files reported.
The search runs in a worker with a 30-second limit.

### WASI plugins

In Files or Review, open **WASI plugins** in Code insights, select a plugin, and confirm each run.
Install [Wasmtime](https://wasmtime.dev/) version 52 or newer on the server's PATH, or set
`GITSTUFF_WASMTIME` to its executable before starting gitstuff. Wasmtime is not bundled.
The confirmation identifies the repository, revision and selected file. Only that file's complete
content (at most 64 KiB) is sent via stdin; changed files must be reopened. Plugins do not edit files.

Bundled, working examples include **Angular: review bypassSecurityTrustHtml**, which flags lines
containing `bypassSecurityTrustHtml`, and **TypeScript: review @ts-ignore** flags lines containing
`@ts-ignore`. These are deliberately simple lexical checks: comments and strings may be flagged,
and neither verifies safety or understands Angular or TypeScript syntax. Their readable WebAssembly
text generator is `scripts/build-wasi-examples.js`; run `npm run build:plugins` after modifying it.

Four additional checks flag subscription calls, TypeScript `any` / double assertions / possible
non-null assertions, debug leftovers (`console.log`, `debugger` and focused tests), and switches
without a default or recognized `assertNever` / `satisfies never` check. They skip comments and
quoted strings but are lexical heuristics, not parsers or type-aware analysis: template
interpolations and some syntax can be missed, and regex literals, identifiers and valid exhaustive
switches may cause false positives. Subscription warnings do not prove a leak. Their AssemblyScript
source is in `examples/plugins`; `npm run build:plugins` rebuilds all examples.

Use **Files → WASI scan** to choose any of those four checks and run them on the current repository
at the displayed revision, without opening each file. Subscription and debug checks scan JS/TS;
the type and switch checks scan TypeScript only. Each batch considers up to 200 matching tracked
or non-ignored untracked files, 64 KiB each, 8 MiB total, a 60-second processing budget and 1,000
findings. Choose **Scan next files** to continue; each confirmed batch replaces the previous
results. Slow Git or file reads may exceed the processing budget.
Skipped files, plugin failures and truncated results are reported. Working-tree content can change
during a scan; historical revisions are pinned. Closing the dialog does not stop a running scan.
Each run requires confirmation because the selected files are sent to the plugins.

Install another core WASI preview 1 `.wasm` file with **Install .wasm**, specifying its absolute
local path. The registry stores the path and hash in `~/.gitstuff-plugins.json` (or under
`GITSTUFF_HOME`); the file is not copied and changes require removal and reinstallation. A plugin
registry change from another gitstuff process can overwrite a concurrent change. A plugin
reads UTF-8 source from stdin and emits zero or more UTF-8 lines to stdout in the format
`line<TAB>severity<TAB>message`, with a one-based line number, severity `info`, `warning` or
`error`, and a message of at most 1,000 characters without tabs or newlines. Invalid findings,
more than 200 findings, failures and traps are reported. Stderr is displayed and may contain data.

Wasmtime receives no filesystem, network or environment grants, and runs with a five-second timeout,
fuel, linear-memory, stack, table and output limits; only two plugin runs can be active at once.
The module is limited to 1 MiB and precompiled native Wasmtime artifacts are rejected. The limits
apply to guest execution and do not fully bound Wasmtime's compilation overhead. Sandboxes can have
vulnerabilities, and plugin output can expose the selected source: install and run only trusted
plugins. Wasmtime itself executes with your user permissions. Plugins are not automatically run.

## Pull request reviews

Configure a host and access token under Settings → Code hosting. The Review view shows conversations,
checks and merge readiness; click a diff line number to start a conversation or mark files reviewed.
Use **Comment** in the PR toolbar to write a general comment, or reply within an existing conversation.
Progress is saved in this browser for the exact verified PR diff and is not shared with the host.
Line comments can be saved as local drafts or posted immediately; general comments also support local
drafts. Submit drafts from the conversation panel. They are posted one at a time, so a failed submission
can leave some posted and others saved locally. Outdated drafts must be removed or recreated against
the current diff. Suggestions replace the selected new-side line and can include multiple replacement
lines; applying them is done on the hosting service.
The Review inbox checks recently opened repositories on demand; refresh it to see updates. Results
depend on provider access and limits, which are shown in the inbox. GitLab includes assigned reviewers
who have not approved, while Azure DevOps includes reviewers with no vote.
The failed-check filter fetches checks on demand; unknown or unavailable results are excluded and
reported. Dependency view infers relationships from PR source and target branch names, not an
authoritative hosting-provider dependency graph. Background notifications check recent repositories
for review requests and PR updates; the first check establishes a baseline. Save named review filters
in the browser, including their inbox scope. In a PR's conversation, **Reviewer handoff** ranks active
Git contributors by blamed lines in changed files at the target revision. These are suggestions, not
verified host identities or availability; new, binary and unavailable files are reported separately.
PR inactivity alerts default to three days and can be changed under Settings → Notifications. GitHub
and GitLab use the host's update time. Azure DevOps checks creation, pushes and comments, but other
activity may not be reflected. Alerts are deduplicated until activity changes or the app restarts.

Use **Remember reviewed** to save the verified PR head locally, then **Since review** to compare it
directly with the current head, including after a force push. The saved commit must still be available
locally; this comparison does not offer line comments. Reviewers can be requested or removed using a
GitHub username, GitLab numeric user ID or Azure DevOps identity ID. Provider policies and permissions
still apply. Check output is shown when supplied by GitHub; GitLab job traces and Azure build logs can
be opened in the review, subject to permissions, with logs limited to 256 KiB.

Completion displays the available checks and conversation warnings, but the hosting service remains
the authority on merge policies. Some checks or build details may be unavailable due to permissions
or provider limits. GitLab request-changes uses its GraphQL API; GitLab and Azure post the explanatory
comment before setting the review state and report if that second step fails.

### Verify a pull request locally

In the PR's file list, configure **PR verification** with a Dockerfile template, a test command and
optional localhost port mappings. You can copy an existing saved Docker template. Settings are saved
per repository in this browser; never put secrets in them. After setup, **Verify PR** confirms the
operation, verifies and, if necessary, fetches the exact PR head, builds it with Docker, starts a
container and runs the command inside it using `/bin/sh -lc`. The image must contain `/bin/sh`, test
dependencies and a startup command that remains running. The container is left for inspection in
the Docker view, including if tests fail.

The panel shows the verified commit, command exit status, build output, test output and recent
container logs alongside the diff. Output is bounded and may contain secrets. Results are held in
server memory, survive navigation and may be evicted; they are lost after restart. A changed or unverifiable PR head or
base is flagged. The pass status only means that the configured command returned zero; it is not a
CI check, proof of coverage, approval or merge decision. Test suggestions are changed test files
and test filenames matching changed source filenames at the PR head, not coverage or a complete
dependency analysis. Missing PR base commits and other analysis failures are reported.

Docker must be available to the server. The snapshot and template may be sent to a remote daemon;
building and running can use the network and execute arbitrary code. Review and trust the PR,
template and command before confirming. The test command times out after ten minutes; Docker may
leave it running inside the retained container after timeout. See **Run a revision in Docker** for
snapshot, port and security limitations.

For connection problems, Settings → Code hosting → Network diagnostics tests reachability without
the token and offers VPN, DNS, TLS and proxy hints. It does not test authentication or configure a
proxy, and may not see system VPN or proxy settings.

## Code knowledge

In Files, select a symbol in a TypeScript, JavaScript, Python or C# file, choose an analysis and
select **Analyze symbol**. The results panel stays visible while scrolling and can be closed.
The app starts a language server in the selected repository; only
analyze repositories you trust. TypeScript and Python servers are installed with npm dependencies.
C# support is experimental and additionally requires `csharp-ls` on PATH and a .NET SDK compatible
with that server and the project. After you trust a repository, opening a supported file automatically
loads its outline, diagnostics and inline reference counts (up to 40 methods or functions). Counts
can include imports and other non-call references. Hover over code for type and documentation
information, search workspace symbols, or select a method and choose **Symbol history** or
**Call graph**. Symbol history follows a Git line range, can miss moves or renames and requires the
displayed file to match its committed revision. Call graphs show direct calls only.

Automatic inspections are cached in browser session storage per repository, revision, file and
file contents, so reopening a file does not start another inspection. The cache lasts for the
browser tab's session. Changes elsewhere in the project or its dependencies do not invalidate
an entry; use **Refresh analysis** to rerun it. Other actions such as hover and reference searches
still start language servers when requested.

Angular component TypeScript and HTML template analysis prefers the project's installed compatible
`@angular/language-server`, `@angular/language-service` and `typescript` packages. If project tooling
is missing, gitstuff uses its bundled Angular 21 server and language service; the Angular project's own
dependencies must still be installed. A project on another Angular major needs a compatible
project-installed language service. Angular 21 tooling requires Node 20.19+, 22.12+ or 24+. Angular template
support depends on the server's capabilities; for example, some versions do not provide an outline,
inline counts or a call hierarchy. If Angular tooling is missing, component reference counts are
marked incomplete and rename is blocked rather than silently omitting template edits. Results are
the server's reported references, including imports and other non-call references, not a complete
call graph. Dynamic calls, files outside the server's project, and other unresolved uses can be
missed. Locations outside the repository are omitted; large results are capped. Unsaved editor
buffers are not analyzed. Historical revisions are pinned to a commit and analyzed in a temporary
snapshot (up to 15,000 files and 128 MiB), without checking the revision out into the working tree. Untracked dependencies,
symlinks and submodules are unavailable and Git LFS files remain pointers in that snapshot. For
Angular, installed project `node_modules` directories are linked into the snapshot so the language
server can use them; these dependencies may differ from the selected revision, and project tooling
can access or modify them. Results may therefore be incomplete or the
language server may be unable to initialize the project. Definition, implementation and call hierarchy
availability depends on the language server. Change impact shows at most two levels of callers; the
test view uses test-file naming conventions and direct references or callers, not coverage. Results
and expansion are capped. **Show knowledge** uses blame at the selected commit, or HEAD for working-tree
analysis, and the browser's inactive/alias settings.

In Review, **PR impact map** scans the exact PR head and merge base beside the diff. It shows
relative JavaScript/TypeScript importer chains and static Angular template/style links (up to four
levels), Angular declaration and route candidates, JSX/TSX component candidates, and suggested tests,
with links to the evidence. Removed
and renamed-away files use base-revision evidence. Static imports, file names and route declarations
are estimates, not proof of runtime usage or test coverage; aliases, packages, dynamic metadata and
unsupported languages are not followed. File, edge, depth and result limits and unresolved imports
are reported. Use **Analyze symbol callers** for optional language-server caller declarations.

The existing **Impact** action checks changed methods and functions at the exact PR head using a trusted
language server. It examines at most 20 supported files and 10 changed symbols; removed-only code,
unsupported files and failures are listed as limitations. Potential tests use naming and references,
not coverage. When the exact PR commits are unavailable locally, the app offers to retry fetching
after confirmation.

The Files view also offers:

- **Semantic diff** compares JavaScript/TypeScript conditions, calls and return expressions against
  the same path at a baseline revision. In Review, **Analyze changed code** defaults to the exact
  PR merge base and handles a reported old path for renamed files. A missing baseline file is
  treated as an addition. Pairing is approximate, and other kinds of changes are not analyzed;
  no results does not mean behavior is unchanged. Files are limited to 256 KiB and overly complex
  files are rejected.
- **Suggest tests** uses the same syntactic comparison to suggest branch, boundary, return and call
  checks. It is local and does not use AI. The copyable Node.js scaffold contains TODO tests, not
  assertions or verified tests; write and review those before relying on them.
- **Dead-code candidates** looks for non-exported top-level declarations with no other matching
  identifier in up to 500 JavaScript/TypeScript files. The scan limits and skipped files are
  reported. Dynamic access, other languages, generated code and incomplete scans can hide uses;
  matches may also be unrelated. Optional working-tree LCOV data shows hits on the declaration line
  only and may be stale. Candidates are not proof that code is safe to remove.
- **Find duplicates** uses jscpd locally on the selected revision, comparing JavaScript and
  TypeScript token sequences of at least 50 tokens across a span of five or more lines. Different
  language formats are compared separately; matches need review before refactoring. The scan
  prioritizes the selected file and its directory, then scans at most 100 files and 2 MiB from the
  existing bounded project scan. Skipped files and the 200-match output limit are reported.
- **Profile Node CPU** confirms and runs a working-tree `.js`, `.mjs` or `.cjs` file directly with
  Node, with optional arguments parsed without a shell. It displays sampled self and inclusive
  CPU time by function and a call tree, not wall-clock time; idle samples and child processes are
  excluded. Runner-specific setup and TypeScript execution are not supported. Execution is not
  sandboxed and may change files or access the network. A temporary CPU profile is deleted after
  processing; script output and profiling information can contain sensitive data. Output is capped
  at 1 MiB and execution times out after two minutes; leaving the view does not stop it, and
  descendant processes may continue after timeout.
- **Visualize Node test** runs a selected `.js`, `.mjs` or `.cjs` file directly with Node in the
  working tree after confirmation. It pauses in the debugger and offers stepping, a call stack,
  nearby executed source, local values and output. Files requiring a test runner's setup, TypeScript
  execution or debugging child processes are not supported. Execution has your permissions, can
  access the network and change files, and is not sandboxed. The debugger listens on a local
  ephemeral port; source, values and output may contain secrets. Getters are not evaluated. Output
  is limited to 128 KiB and sessions stop after five minutes or when leaving the view; descendant
  processes may continue. A Node runtime with built-in WebSocket support is required.
- **Angular explorer**, which links statically declared components, directives and pipes to their
  templates and styles and finds approximate template uses. Complex selectors, dynamic templates,
  module scope and some Angular syntax are not resolved, so results can miss uses or contain false
  positives. Inline and external templates are searched in at most 500 TypeScript or HTML
  files, each up to 256 KiB and 12 MiB total; skipped files are reported.
- **Angular routes**, available when viewing a TypeScript file, statically maps recognizable route
  arrays, children, lazy imports, guards and components at the selected revision. Dynamic constructs
  and unresolved imports are reported; project boundaries may make results incomplete.
- **Package versions**, available when viewing `package.json`, compares direct dependencies with
  the nearest ancestor `package-lock.json` (npm lockfile versions 1–3, including v2/v3 workspaces).
  Non-semver declarations and missing lock entries are reported rather than assumed compatible.
- **Stack trace** resolves JavaScript/Node, .NET and Python frames at the selected revision.
  Supply a repository-relative build directory for browser URLs. Local external or inline JavaScript
  source maps are supported; remote URLs are never fetched. Ambiguous, unavailable and approximate
  matches are reported. Working-tree build outputs can be used even if ignored by Git.
- **Dependencies**, which scans up to 500 JavaScript/TypeScript files for static relative imports,
  shows direct imports and importers and detects up to 30 cycles. Package imports, aliases, dynamic
  paths and unsupported languages are not resolved. PR Impact can optionally show the same direct
  importer and cycle counts at the PR head.
- **Load coverage**, which overlays line counts from an LCOV report. Source paths in the report must
  be absolute paths in the repository or relative to its root. The local source must match the
  displayed file, but the report itself may still be stale. PR Impact can optionally summarize
  coverage of added lines in scanned files; missing data is reported as unknown, not uncovered.
- **Run tests**, which asks for and confirms an exact command to run in the repository working tree.
  The command may execute arbitrary code and change files. Related-test results offer the test path
  as context, but do not automatically add it to the command. Output is capped at 1 MiB and the
  command times out after two minutes; descendant processes may continue after timeout.
- **Accessibility lint**, which runs the project's installed ESLint configuration after confirmation
  and displays recognized enabled Angular template or JSX accessibility rules. It is not a complete
  accessibility audit; missing tooling, ignored files and disabled rules are reported.
- **Compare symbol**, which shows the same named method or function side by side at another revision
  when its language server provides an outline. Renamed or moved symbols are not followed.
- **Investigations**, which saves file or symbol locations and notes privately in this browser.

## Task workspaces

In **Worktrees**, choose **Create task workspace** to create a branch and a new worktree with a
single development container. Select a saved Dockerfile or edit the Node starter, then specify
setup and development commands, dependency paths and optional `host:container` ports (`auto`
chooses a host port). The Dockerfile is built from the committed revision; the container mounts the
live worktree read-write at `/workspace` and runs the commands with `/bin/sh`. Setup runs on every
start, so it should be safe to repeat. The image must contain `/bin/sh`.

Dependency paths such as `node_modules` are overlaid with task-specific named Docker volumes, so
installed dependencies do not populate the host worktree. Mounts hide the underlying path; gitstuff
refuses paths containing tracked or existing host files, overlapping paths and symlinks. Volumes
survive stops, restarts, container rebuilds and workspace removal. Remove a stopped task container
to change its configuration and rebuild it. Removing a task preserves its branch and volumes;
delete retained volumes separately and explicitly when they are no longer needed. Workspace removal
refuses changed, untracked or ignored files rather than discarding them; empty dependency mount
directories created by Docker are allowed.

Edits are visible inside the container immediately, but the development server must watch the files
to reload them and listen on `0.0.0.0` to accept published connections. Docker Desktop watchers may
need polling. Changes to dependencies or the Dockerfile can require setup or a rebuild. A remote
Docker daemon must be able to access the same worktree path; published ports bind to localhost on
the Docker host. The writable bind mount lets container code modify the worktree and its Git
metadata, and builds and commands may access the network. Only use trusted code and images.
Settings and notes are stored in the repository's shared Git directory; Dockerfiles, commands,
notes and logs may contain sensitive data. Do not put secrets in these settings.

## Run a revision in Docker

Open **Docker** in the sidebar, or choose **Run in Docker** from a commit or pull request. Create
and save named Dockerfile templates locally in this browser, per repository. Node, Angular, .NET and
Python starters are examples and must be adapted to your project. The app supplies the
selected commit as the build context, so a Dockerfile can use `COPY . .` without cloning or embedding
Git credentials. Gitstuff does not inject credentials, but secrets committed to the repository are
included in the context. Choose a branch, tag or commit, or an exact pull-request head. PR resolution may fetch the head
from the configured remote after confirmation; if the head has changed, select it again.

The Docker CLI and daemon must be accessible to the gitstuff server; Compose additionally needs
`docker compose` and `tar` on PATH. Builds use `git archive`: uncommitted and untracked files are
excluded, Git export attributes apply, submodule contents and Git LFS objects are not downloaded,
and contexts are limited to 30,000 files and 512 MiB. Compose snapshots reject symbolic links and
unsafe paths. Single-container TCP mappings bind to `127.0.0.1` on the Docker host; use
`auto:3000` to assign a free host port. Compose ports and bindings are defined in the Compose file.

Single-container runs support CPU and memory limits and an optional health-check command executed
inside the container. Docker's health state appears when available; the command and any shell or
utilities it needs must exist in the image. The Docker view can stream and filter logs, show
available health and port information, open links and display two sandboxed previews. Apps may
block framing or require capabilities blocked by the sandbox; use Open instead. Preview links use
localhost by default, with a configurable host and HTTP/HTTPS scheme. Remote Docker hosts may
require a tunnel; changing the link alone does not expose a localhost-bound port.

Compose can use a file from the selected commit or text entered in the editor. Optionally select
a primary service to build using the Dockerfile template; other buildable services use their Compose
configuration. Each run has an isolated project and source snapshot, which persists while the
project exists so bind mounts keep working. Stop or remove app-created projects in the Docker view;
removal preserves named volumes. The view also lists app-managed images and removes unused managed
tags after checking for containers. It does not remove other images or volumes. Build output is
capped and a server restart loses in-progress build status.

Save named run profiles in this browser for configuration including templates, Compose text and
ordinary environment variables. Enter secrets separately for each run; secret fields are not saved
in profiles. Both kinds of variables are sent through a temporary local environment file, normally
deleted after startup; a crash can leave that file behind. Docker inspection and application logs
may reveal environment values, and Compose or build configuration can deliberately write them into
images or files. Exact secret values are redacted from build output on a best-effort basis, but
transformed values and application logs are not protected. For Compose, reference supplied variables
in the configuration. Never put secrets in templates, Compose text, normal profile variables or logs.

The context and template are sent to the Docker daemon, which may be remote. Building and running
executes the supplied Dockerfile and repository code, can use the network, and may pull images.
Compose can mount and modify host files and expose ports beyond localhost, depending on its config.
Docker is not a security boundary for untrusted code; review the template,
source, Compose configuration and requested ports before confirming.

## More code knowledge

In Blame, **Ignore whitespace**, **Find copies** and **Ignore listed commits** ask Git to trace
through formatting or copied code. The last option uses the working tree's
`.git-blame-ignore-revs` file; copy detection can be slow and is not guaranteed to find every move.

Rename preview is available only in `WORKTREE` and lists the server's proposed edits before confirmation. It rejects edits outside the
repository, file operations, symlinks, hard links and stale files. Changes are checked again before
writing; TypeScript and JavaScript renames require a project configuration and may still miss consumers
outside that project. The app attempts to restore earlier files if an error occurs. Applying is not atomic
and is not in the undo journal: avoid concurrent edits and check the reported paths if restoration fails.
Previews expire after five
minutes or when the app restarts.

**API changes** compares a TypeScript file's explicitly declared exported function and public method
signatures with a chosen Git revision (default `HEAD`). This is a syntactic warning, not a compatibility
check: inferred types, inherited members, re-exports, other files and external consumers are not analyzed.

In Files, use **Knowledge** on a file, folder or the repository. Its interactive treemap sizes areas by
attributed lines and colors them by the share attributed to inactive contributors. Drill into folders
and use the risk dashboard to compare that share and recent file touches. The view combines Git blame
line counts with non-merge commit counts; neither is a measure of actual expertise. Mark contributors
inactive or link their Git identities using **Link alias**. Both settings are stored in this browser
per repository and are also used for reviewer suggestions.

Historical knowledge samples six monthly Git revisions ending at the selected revision. It applies
today's inactive markings retroactively, not the historical membership of a team. The first analysis
is limited to 200 files, with an option to analyze all. Binary files, files over 1 MiB, symlinks and
submodules are excluded and reported; history is capped at 10,000 commits. Folder activity counts
file touches in the 90 days before the selected commit. WORKTREE uses committed HEAD and excludes
uncommitted changes.

Knowledge handover plans are saved in `.gitstuff/knowledge-handoffs.json` in the working tree; commit
that file to share plans. The editor detects changes made since the plan was loaded. Optional due dates
produce in-app overdue reminders on notification checks, once per date per app run; notifications must
be enabled and the repository must be recent.

Review comment templates are stored in `.gitstuff/review-templates.json`; commit that file to share
them. Insert a template into a general PR comment, or save and delete templates from the review view.
The editor rejects changes if the shared file has changed on disk.

## Other workflows

- Search can include recent repositories; missing or inaccessible repositories report individual errors.
- Changes can export a text diff or selected lines as a patch. Import checks the patch with Git before
  confirmation and can apply it to the working tree or index.
- Worktree pruning previews stale metadata and does not delete worktree folders or branches.
- The conflict editor compares ours, theirs and the result, and can show the base version. Saving
  refuses to overwrite a file that has changed since it was opened.
- Tags → Build release generates editable notes from merged requests whose merge commits are present
  locally. The first page of provider results is examined; missing commits and truncated results are
  reported. GitHub and GitLab publication pushes a tag before creating a release, so a failed release
  request can leave the tag behind. Azure DevOps creates a remote Git tag only; download notes separately.
  Publication requires confirmation and the target commit is fixed when notes are generated.
- Settings → Repository health checks Git, the working tree, identity and optional LFS. Host
  connectivity is checked separately and does not send the access token. The optional diagnostics
  preview and download contain only the browser platform and fixed health-check categories and
  statuses, not paths or logs.

## Security

The server listens on `127.0.0.1` only. Each run generates a random token that is embedded in the page and
required on every API call, and requests with an unexpected `Host` header are rejected (DNS rebinding guard).
It can still run any git command in the repositories you open, so don't expose it on a network.

## Notes

- Interactive editors are disabled (`GIT_EDITOR=true`); commit messages come from the UI.
- Credential prompts can't be shown — use a credential helper (Git Credential Manager on Windows) or an SSH agent.
- Recent repositories are stored in `~/.gitstuff.json`.

## Development

```sh
npm install         # application and development dependencies
npm run watch:css   # rebuild public/css/app.css while editing
npm run build:css   # minified production build
npm test
```

The compiled `public/css/app.css` is checked in, so running the app never needs a build step.
Rebuild it whenever you add or change class names in `public/js` or edit `styles/app.css`
(Tailwind only emits classes it finds in the source).

```
bin/gitstuff.js     CLI entry
src/server.js       HTTP server, static files, RPC dispatch
src/repo.js         all git operations (one RPC method each)
src/parsers.js      parsers for git plumbing output
styles/app.css      Tailwind + daisyUI source (themes, app-specific components like diffs/graph)
public/js/          vanilla ES-module frontend (views/ has one file per screen)
```

UI markup uses daisyUI components directly (`btn`, `badge`, `card`, `modal`, `menu`, `alert`/`toast`,
`join`, `toggle`, `stats`, `table`, `fieldset`, …). Shared helpers in `public/js/ui.js` (`badge()`,
`modal()`, `formDialog()`, `toggle()`, `segmented()`, `contextMenu()`) wrap the common patterns.
Diff tables, the commit graph, blame and the player timeline are custom components in
`styles/app.css`, built from daisyUI theme colors so they follow the active theme.

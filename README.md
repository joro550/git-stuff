# gitstuff

A local web UI for working with Git repositories: a Node.js server with **zero runtime dependencies**
and a [Svelte 5](https://svelte.dev) frontend styled with [daisyUI](https://daisyui.com) + Tailwind CSS.
Point it at a folder and get branches, worktrees, history, file playback, staging, rebasing and more.

```sh
node bin/gitstuff.js C:\path\to\repo      # or: npm start -- <repo>
node bin/gitstuff.js                       # pick a repo in the UI
```

Options: `--port <n>` (default 4567, falls back to the next free port), `--no-open` (don't launch the browser),
`--host <addr>`, `--allowed-hosts <names>` and `--auth <user:password>` (see `--help`).
Install globally with `npm link` to get a `gitstuff` command.

## Docker

```sh
docker run -d --name gitstuff \
  -p 127.0.0.1:4567:4567 \
  --user "$(id -u):$(id -g)" \
  -v ~/code:/repos \
  -v gitstuff-data:/data \
  -v ~/.gitconfig:/data/.gitconfig:ro \
  -v ~/.ssh:/data/.ssh:ro \
  <dockerhub-user>/gitstuff
```

Then open http://localhost:4567. Or use `compose.yaml`: set `REPOS` (and on Linux `UID`/`GID`) in a `.env`
file and run `docker compose up -d`.

| Mount / setting | Why |
| --- | --- |
| `-v ~/code:/repos` | Your repositories. The folder browser and Clone start here. Open `/repos/<name>`. |
| `--user "$(id -u):$(id -g)"` | Files and commits written to your repos stay owned by you (Linux). Default is 1000:1000. Not needed with Docker Desktop on Windows/macOS. |
| `-v gitstuff-data:/data` | Settings, recent repos, saved code-hosting tokens. |
| `~/.gitconfig`, `~/.ssh` (read-only) | Your commit identity, and SSH keys for push/pull. New SSH hosts are trusted on first use and remembered in `/data`. For HTTPS remotes, set `GITHUB_TOKEN` or use a credential helper in your `.gitconfig`. Only mount files that exist: Docker creates missing paths as empty folders. |
| `-p 127.0.0.1:4567:4567` | Only this computer can connect. |

To use it from other machines (e.g. on a NAS), publish without `127.0.0.1:`, set
`-e GITSTUFF_AUTH=me:long-password` (anyone who can reach the port could otherwise run git in your
repositories) and `-e GITSTUFF_ALLOWED_HOSTS=nas.local` for the host name you browse to. Prefer HTTPS via
a reverse proxy, since basic auth over plain HTTP is not encrypted.

The image includes `bash` and GNU coreutils, so repository hooks written as bash scripts (husky,
pre-commit, lint-staged, ...) run when you commit or push from the container.

In a container, "Reveal in file explorer" has no desktop to open, and file-change detection covers git
metadata (branches, commits, staging) instantly. Edits from outside appear when you switch back to the tab.

### Publishing to Docker Hub (GitHub Actions)

`.github/workflows/docker.yml` runs the tests, builds the image, starts it and runs
`scripts/smoke-test.mjs` against it, then pushes `linux/amd64` + `linux/arm64` images to Docker Hub:

- pushes to `main` publish `:latest`, `:main` and `:sha-<commit>`
- tags like `v1.2.3` publish `:1.2.3`, `:1.2` and `:1`
- pull requests are built and tested but not pushed

One-time setup in the GitHub repository: Settings → Environments → `prod` (the push job uses this
environment), or repository-level Settings → Secrets and variables → Actions. Either works.

1. Create a Docker Hub access token with Read & Write scope (Docker Hub → Account settings → Personal access tokens).
2. Add a **secret** `DOCKERHUB_TOKEN` with that token.
3. Add a **variable** `DOCKERHUB_USERNAME` with your Docker Hub user or organisation name.
4. Optional: **variable** `DOCKERHUB_IMAGE` to publish under another name, e.g. `git-stuff`
   (published as `<username>/git-stuff`) or `my-org/git-stuff`. Default: `<username>/gitstuff`.

If `prod` restricts which branches may deploy, allow `main` (and `v*` tags if you publish releases).

The workflow also fails if `public/` wasn't rebuilt after frontend changes (`npm run build`).

Requirements: Node 18+ and `git` on your `PATH`. Everything runs through your own git, so your config,
hooks, credential helpers and SSH keys all apply.

## Features

| Area | What you can do |
| --- | --- |
| **Changes** | Staged / unstaged / untracked lists, multi-select (Ctrl/Shift), stage or discard **files, hunks or individual lines**, unified/split diffs with intra-line highlights, image before/after, commit with amend / sign-off / skip-hooks, commit & push, undo last commit, add to `.gitignore`, clean untracked |
| **Conflicts** | Banner for in-progress merge / rebase / cherry-pick / revert with Continue / Skip / Abort, conflict marker view, "use ours / theirs", mark resolved |
| **History** | Commit graph across all branches or any ref, search by message/SHA, author, path, or code added/removed (`-S`), first-parent / no-merges, full commit details with per-file diffs, branches containing a commit |
| **Commit actions** | Checkout, branch / tag here, cherry-pick, revert, reset (soft/mixed/keep/hard), merge, **visual interactive rebase** (pick / reword / edit / squash / fixup / drop / drag to reorder) |
| **Branches** | Local & remote with upstream, ahead/behind, merged and "gone" status; checkout, create, rename, delete (local & remote), set/unset upstream, fast-forward without checkout, merge, rebase, compare; bulk-delete merged or gone branches |
| **Stacks** | Branches built on top of each other (`main` → `branch1` → `branch2`). Parents are recorded automatically when you branch off a local branch. One **Sync** pulls each parent's changes up the whole stack (rebase or merge), optionally updating `main` from the remote first and force-pushing afterwards. Handles rewritten/amended parents without duplicate commits, pauses on conflicts and resumes after you continue, re-attaches branches when one is merged and removed |
| **Absorb** | **⤵ Absorb** in Changes (or "Fold into earlier commit…" on a file) works out which earlier commit each uncommitted change belongs to, on this branch or a lower branch of the stack, and folds it in (`fixup!` + autosquash). You can change any choice first. The branches above are synced afterwards |
| **Conflict preview** | Before a stack sync, merge or rebase, gitstuff shows which branches and files would conflict (via `git merge-tree`, nothing is touched). The Stacks screen marks branches whose sync would conflict |
| **Notifications** | Recent repositories are fetched in the background (every 10 minutes by default). The 🔔 bell, the home dashboard and optional desktop notifications tell you when a branch has new commits on its remote, a stacked branch needs a sync, or a PR is approved, gets changes requested, gets new comments, fails or passes its checks, or is merged |
| **PR review** | The **Review** screen lists every open pull request of the repository (author, branches, unresolved comments; filterable), including other people's: their branch is fetched automatically. **+ New pull request** opens one for any local branch: the target defaults to the stack parent or the default branch, the title and description come from its commits, and the branch is pushed first. Pick a pull request to see its changes with each review conversation under the line it is about. Reply, resolve or reopen, and add general comments, without leaving gitstuff. Unresolved counts show on the Stacks screen |
| **Submodules & LFS** | List submodules with their state; download/update, update to the latest remote commit, check out another commit, sync URLs, add, remove, open in gitstuff. A changed submodule in Changes shows its new commits. Git LFS: set up, track/untrack patterns, see which files are downloaded, pull them; LFS images are previewed with their real content |
| **Pull requests** | Connect GitHub, GitLab (incl. self-hosted) or **Azure DevOps** (cloud and Server). **Submit** a stack: pushes every branch and opens/updates one PR/MR per branch targeting the branch below it, with a stack map in each description. The Stacks screen shows each PR's state, CI checks and review. When a PR is merged, **Land** retargets the PRs above it, deletes the branch, pulls `main` and syncs the rest of the stack |
| **Undo** | Ctrl+Z / ↶ / the Undo button on success toasts reverts the last operation: commits, amends, resets (even `--hard`), merges, rebases, stack syncs, branch create/delete/rename, tags, stash save/pop/drop, discards (incl. deleted untracked files) and staging. Refuses (or asks) if things moved on since. History in Activity |
| **Conflict editor** | Three-pane view per conflict (current │ result │ incoming, plus base for diff3/zdiff3): use one side, both in either order, or edit the result; save with markers left for unresolved conflicts, or save & mark resolved. Labels explain what "ours"/"theirs" mean in merges vs rebases |
| **Bisect** | Pick a bad and good commit (or right-click commits in History), then mark Good / Bad / Skip with a progress estimate, or run a test command (`npm test`) to find the first bad commit automatically |
| **Home & live updates** | Dashboard of recent repositories and their worktrees: branch, uncommitted changes, ahead/behind, operations in progress, stacks needing sync and branches to clean up; click through to the right screen. The open repository is watched, so the UI updates as soon as files or branches change ("live" in the sidebar) |
| **Worktrees** | List with dirty state, add (new branch / existing / detached), remove, lock, move, prune, open a worktree in gitstuff, reveal in Explorer |
| **File history player** | Pick a file, then play through each revision like a video: ⏮ ◀ ▶ ⏭, speed control, slider and timeline; the whole file or changes only, scrolls to each change, follows renames; ← → Space keyboard controls |
| **Files** | Browse the tree at any revision or the working tree, view content, **blame** with age heat, jump to commits |
| **Search** | `git grep` across the working tree or any revision, regex / case / whole word, path filter |
| **Stashes** | Create (incl. untracked / staged only / keep index), view files & diffs, apply, pop, drop, branch from stash |
| **Tags & remotes** | Create annotated/lightweight tags, push, delete locally/remotely; add / rename / edit / prune remotes, open remote in browser |
| **Compare** | Ahead/behind commits and three-dot file diff between any two refs |
| **Reflog** | Every position HEAD has been at — recover from bad resets and rebases |
| **Insights** | Commit counts, contributors, commits per month, weekday × hour heatmap, hotspot files, repo size, `git gc` |
| **Console & activity** | Run any git command; log of every mutating command gitstuff ran |
| **Settings** | Commit identity, recommended config toggles, edit any local/global config |
| **General** | Fetch / pull (merge/rebase/ff-only) / push (force-with-lease) in the top bar, branch switcher (Ctrl+B), command palette (Ctrl+K), `1`–`9` to switch views, `r` to refresh, 14 daisyUI themes (◐ button or `?theme=nord`), recent repos, folder browser, clone & init |

## Stacked branches

Each stacked branch stores two values in the repository's local git config:

```
branch.<name>.gitstuff-parent   the branch it is built on
branch.<name>.gitstuff-base     the parent commit it was last synced onto
```

The recorded base marks where the branch's own commits start, so Sync can run
`git rebase --onto <parent> <base> <branch>` and replay only those commits, even after the parent was
amended, rebased or squash-merged. Branches checked out in other worktrees are synced in place
(`--autostash`). Uncommitted changes in the current worktree are stashed during the sync and restored
afterwards. A sync that stops on conflicts is saved in `.git/gitstuff-stack-sync.json`; the banner
offers Resume / Cancel, and pressing Continue on the stopped rebase resumes the rest automatically.

## Undo

Before an undoable operation runs, gitstuff records branch and tag positions, HEAD, the stash list,
upstream and stack settings and, for operations that touch files, a snapshot of the work tree and index
(`git stash create`). Undo restores what changed, in `.git/gitstuff-undo.json` (last 40 operations,
shared by all worktrees). It refuses if something has moved since — e.g. a new commit on the branch — and
asks before forcing. Remote effects (pushes, pull-request changes) are not undone.

## Code hosting

The repository is detected from the `origin` remote. Add a token under Settings → Code hosting
(stored in `~/.gitstuff.json`, readable only by you, never sent to the browser), or set `GITHUB_TOKEN` /
`GH_TOKEN` / `GITLAB_TOKEN` / `AZURE_DEVOPS_TOKEN` (or `AZURE_DEVOPS_EXT_PAT`). For unusual setups, override
per repository:

```sh
git config gitstuff.forge.type github          # or gitlab, azure
git config gitstuff.forge.api https://github.example.com/api/v3
git config gitstuff.forge.repo team/project
git config gitstuff.forge.remote upstream
```

### Azure DevOps

Remotes on `dev.azure.com`, `*.visualstudio.com` (HTTPS or SSH) and Azure DevOps Server (`…/_git/repo`)
are recognised automatically; the organisation, project and repository come from the URL.

1. In Azure DevOps open **User settings → Personal access tokens** and create a token with the
   **Code (Read & write)** scope (add **Code (Status)** if you want CI results).
2. In gitstuff open **Settings → Code hosting**, enter host `dev.azure.com` (or `yourorg.visualstudio.com`,
   or your server's name), type **Azure DevOps**, paste the token and press Save.

Pull requests are shown as `!123`. Checks combine build/status policies and PR statuses; the review
state comes from reviewer votes (approved / waiting for author or rejected). Descriptions are limited to
4000 characters by Azure DevOps, so long ones are shortened, keeping the stack map. For an Azure DevOps
Server collection URL that can't be derived from the remote, set
`git config gitstuff.forge.api https://server/tfs/DefaultCollection` and `gitstuff.forge.repo Project/repo`.

## Notifications

While gitstuff runs it checks the repositories in your recent list every few minutes (Settings →
Notifications: on/off, interval, whether to fetch). Background fetches never prompt for credentials
(`GIT_TERMINAL_PROMPT=0`, SSH in batch mode), so repositories that need a password are skipped and
listed under the bell. The first check after start-up only records the current state; later checks
report what changed. Desktop notifications need permission from the browser (button in Settings).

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
npm install         # dev dependencies only: svelte, vite, tailwindcss, daisyui
npm run dev         # API server + Vite dev server with hot reload (optional: npm run dev -- <repo>)
npm run build       # production build -> public/
npm test
```

The built frontend in `public/` is checked in, so `node bin/gitstuff.js` works without installing
or building anything. Run `npm run build` after changing anything under `web/` and commit the result.

`npm run dev` starts the gitstuff API server with a fixed development token and a Vite dev server
that proxies `/api` to it. Open the URL Vite prints (usually http://127.0.0.1:5173).

```
bin/gitstuff.js         CLI entry
scripts/dev.js          dev server (API + Vite)
src/server.js           HTTP server, static files, RPC dispatch
src/repo.js             all git operations (one RPC method each)
src/parsers.js          parsers for git plumbing output
src/stack.js            stacked branches: parents, sync engine
src/forge.js            GitHub / GitLab pull requests
src/undo.js             undo journal (snapshots around operations)
src/bisect.js           guided git bisect
src/watch.js            file watching + Server-Sent Events for live updates
src/dashboard.js        home screen summaries
web/index.html          frontend entry
web/src/App.svelte      shell: routing, sidebar/top bar, keyboard shortcuts, auto-refresh
web/src/views/          one component per screen
web/src/components/     shared components (dialogs, toasts, context menu, commit panel, diff view, …)
web/src/lib/            state (runes), API client, router, git action flows, diff + graph engines
web/src/app.css         Tailwind + daisyUI config and app-specific styles (diffs, graph, blame, player)
public/                 build output served by the server (generated)
```

How the frontend fits together:

- **State** lives in `lib/state.svelte.js` (`app.repo`, `app.overview`, `app.refs`) as Svelte 5 runes.
  Views call `useRefresh(fn)` to reload their data after git actions, window focus or a manual refresh.
- **Dialogs, toasts and context menus** are promise-based (`modal()`, `formDialog()`, `confirmDialog()`,
  `toast()`, `contextMenu()` in `lib/ui.svelte.js`) and rendered by host components in `App.svelte`,
  so any action function can open them.
- **Diffs and the commit graph** are rendered imperatively (`lib/diff.js`, `lib/graph.js`, wrapped by
  `DiffView.svelte`), because they can be tens of thousands of rows. Everything else is Svelte markup
  using daisyUI components.

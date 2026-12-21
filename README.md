# gitstuff

A local web UI for working with Git repositories: a Node.js server with **zero runtime dependencies**
and a [Svelte 5](https://svelte.dev) frontend styled with [daisyUI](https://daisyui.com) + Tailwind CSS.
Point it at a folder and get branches, worktrees, history, file playback, staging, rebasing and more.

```sh
node bin/gitstuff.js C:\path\to\repo      # or: npm start -- <repo>
node bin/gitstuff.js                       # pick a repo in the UI
```

Options: `--port <n>` (default 4567, falls back to the next free port), `--no-open` (don't launch the browser).
Install globally with `npm link` to get a `gitstuff` command.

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

// Sidebar structure. Order matters: keys 1–9 jump to the first nine entries.
export const NAV = [
  { group: 'Workspace', items: [
    ['changes', 'Changes', '✎', 'Stage, commit, resolve conflicts'],
    ['history', 'History', '⎇', 'Commit graph and details'],
    ['files', 'Files', '▤', 'Browse files at any revision, blame'],
    ['filehistory', 'File History', '▶', 'Play back how a file changed over time'],
    ['search', 'Search', '⌕', 'git grep across the code'],
  ] },
  { group: 'References', items: [
    ['branches', 'Branches', '⑂', 'Local & remote branches'],
    ['stacks', 'Stacks', '☰', 'Branches stacked on each other; sync changes up the stack'],
    ['worktrees', 'Worktrees', '⧉', 'Multiple checkouts of the repo'],
    ['stashes', 'Stashes', '⊟', 'Shelved changes'],
    ['tags', 'Tags', '⚑', 'Release tags'],
    ['remotes', 'Remotes', '☁', 'Remote repositories'],
    ['modules', 'Submodules & LFS', '▣', 'Nested repositories and large files'],
  ] },
  { group: 'Tools', items: [
    ['docker', 'Docker', '▣', 'Build and run a revision in Docker'],
    ['compare', 'Compare', '⇄', 'Diff two branches / commits'],
    ['review', 'Review', '💬', 'Pull request comments: reply and resolve'],
    ['reflog', 'Reflog', '↺', 'Recover lost commits'],
    ['bisect', 'Bisect', '⌇', 'Find the commit that introduced a bug'],
    ['insights', 'Insights', '▦', 'Contributors, activity, hotspots'],
    ['console', 'Console', '>_', 'Run any git command'],
    ['activity', 'Activity', '≡', 'Log of commands run by gitstuff'],
    ['settings', 'Settings', '⚙', 'Identity & git config'],
  ] },
];

export const NAV_FLAT = NAV.flatMap((g) => g.items);

// Stacked-branch flows: sync a stack, (re)parent branches, remove from a stack, push a stack.
import { api, act } from './api.js';
import { app, emit, prefs, setPref } from './state.svelte.js';
import { modal, formDialog, confirmDialog, toast } from './ui.svelte.js';
import { localBranchNames } from './actions.js';

/** Sync `branch` (if stacked) and everything stacked above it onto their parents' latest commits. */
export async function syncStack(branch, { includeSelf = true } = {}) {
  let plan;
  try {
    plan = await api('stackPlan', { branch, includeSelf });
  } catch (err) {
    return toast(err.message, 'error');
  }
  if (!plan.steps.length && !plan.rootUpstream) return toast(`Nothing is stacked on ${branch}`, 'info');
  const fields = [
    {
      name: 'strategy', label: 'How to bring in parent changes', type: 'radio', value: prefs('stackStrategy', 'rebase'), options: [
        { value: 'rebase', label: 'Rebase', hint: 'linear history; rewrites the branches (pushed branches need a force push)' },
        { value: 'merge', label: 'Merge', hint: 'merges each parent in; no rewrite, adds merge commits' },
      ],
    },
  ];
  if (plan.rootUpstream) fields.push({ name: 'updateRoot', label: `Pull the latest ${plan.root} from ${plan.rootUpstream} first`, type: 'checkbox', value: true });
  fields.push({ name: 'push', label: 'Push the updated branches afterwards (force-with-lease)', type: 'checkbox', value: false });

  const v = await modal({
    title: `Sync stack${branch === plan.root ? ` on ${branch}` : ` from ${branch}`}`,
    intro: plan.steps.length
      ? 'Each branch is updated with the latest commits of its parent, from the bottom of the stack to the top:'
      : `No branches are stacked here yet; this only updates ${plan.root}.`,
    list: plan.steps.map((s) => `${s.branch}  ←  ${s.parent}`),
    fields,
    actions: [
      { label: 'Cancel', value: null },
      { label: 'Sync', primary: true, submit: true },
    ],
  });
  if (!v) return;
  setPref('stackStrategy', v.strategy);
  return act('stackSync', { branch, includeSelf, strategy: v.strategy, updateRoot: !!v.updateRoot, push: v.push }, {
    success: 'Stack synced',
    label: 'Syncing stack',
  });
}

/** Set or change the parent of a branch (adds it to a stack). */
export async function setStackParent(branch, current = null) {
  let suggested = current;
  if (!suggested) suggested = (await api('suggestParent', { branch }).catch(() => ({}))).parent;
  const v = await formDialog(current ? `Change parent of ${branch}` : `Add ${branch} to a stack`, [
    {
      name: 'parent',
      label: 'Parent branch',
      value: suggested || '',
      list: localBranchNames().filter((n) => n !== branch),
      hint: 'The branch this one is built on. Syncing keeps this branch up to date with it.',
    },
  ], { confirmLabel: 'Save', validate: (x) => (!x.parent.trim() ? 'Parent is required' : null) });
  if (!v) return;
  return act('stackSetParent', { branch, parent: v.parent.trim() }, { success: `${branch} is now stacked on ${v.parent.trim()}` });
}

/**
 * Take a branch out of its stack. Branches above it are re-attached to its parent.
 * n: { name, parent, children?, merged?, gone?, current? }
 */
export async function removeFromStack(n) {
  const above = n.children?.length || 0;
  const likelyMerged = !!(n.merged || n.gone);
  const fields = [];
  if (above) {
    fields.push({
      name: 'mode', label: `The ${above} branch(es) stacked on ${n.name} will move onto ${n.parent || 'nothing'}`, type: 'radio', value: likelyMerged ? 'drop' : 'keep', options: [
        { value: 'drop', label: `Its commits are already in ${n.parent}`, hint: 'merged or squash-merged: drop them from the branches above' },
        { value: 'keep', label: 'Keep its commits in the branches above' },
      ],
    });
  }
  if (!n.current) fields.push({ name: 'del', label: `Also delete the branch ${n.name}`, type: 'checkbox', value: likelyMerged });
  const v = await modal({
    title: `Remove ${n.name} from the stack?`,
    message: likelyMerged ? `${n.name} looks merged${n.gone ? ' (its remote branch is gone)' : ''}.` : '',
    fields,
    actions: [
      { label: 'Cancel', value: null },
      { label: 'Remove', danger: true, submit: true },
    ],
  });
  if (!v) return;
  const ok = await act('stackRemove', { branch: n.name, dropCommits: above ? v.mode === 'drop' : undefined }, { success: `${n.name} removed from the stack`, refresh: !v.del });
  if (ok && v.del) await act('deleteBranch', { names: [n.name], force: true }, { success: `Deleted ${n.name}` });
}

/** Push every branch in the list with --force-with-lease (stacked branches are usually rewritten by syncs). */
export async function pushBranches(names) {
  if (!names.length) return toast('Nothing to push', 'info');
  if (!(await confirmDialog(`Push ${names.length} branch(es)?`, 'Uses --force-with-lease, which refuses to overwrite commits on the remote that you have not fetched.', { list: names, confirmLabel: 'Push' }))) return;
  app.busy++;
  const t = toast('Pushing stack…', 'info', { ttl: 0 });
  const results = [];
  for (const branch of names) {
    try {
      await api('push', { branch, force: 'lease' });
      results.push(`${branch}: ok`);
    } catch (err) {
      results.push(`${branch}: FAILED — ${err.message.split('\n')[0]}`);
    }
  }
  t.remove();
  app.busy--;
  const failed = results.filter((r) => r.includes('FAILED')).length;
  toast(failed ? `${failed} of ${names.length} push(es) failed` : `Pushed ${names.length} branch(es)`, failed ? 'error' : 'success', { details: results.join('\n') });
  emit('changed');
}

/** Flatten a stack tree (as returned by the `stacks` RPC) into branch names, parents first. */
export function flatten(node, { includeRoot = false } = {}) {
  const out = includeRoot ? [node.name] : [];
  for (const c of node.children || []) out.push(...flatten(c, { includeRoot: true }));
  return out;
}

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tokenize } from './git.js';
import { resolveNodeScript, run } from './project-tools.js';

const MAX_PROFILE = 32 * 1024 * 1024;
const MAX_ROWS = 100;

function frameLocation(root, frame) {
  const url = typeof frame.url === 'string' ? frame.url : '';
  let file = url || '(native)';
  if (url.startsWith('file:')) {
    let absolute;
    try { absolute = fileURLToPath(url); } catch { return { file: '(invalid file URL)', local: false }; }
    const relative = path.relative(root, absolute);
    const local = relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    return { file: local ? relative.split(path.sep).join('/') : '(outside repository)', local: !!local };
  }
  return { file, local: false };
}

export function summarizeCpuProfile(profile, root) {
  if (!profile || !Array.isArray(profile.nodes) || !Array.isArray(profile.samples)
    || !Array.isArray(profile.timeDeltas) || profile.samples.length !== profile.timeDeltas.length) {
    throw new Error('Node returned an invalid CPU profile');
  }
  const nodes = new Map();
  for (const item of profile.nodes) {
    if (!Number.isSafeInteger(item.id) || !item.callFrame || nodes.has(item.id)
      || item.children != null && !Array.isArray(item.children)) throw new Error('Node returned invalid CPU profile nodes');
    const frame = item.callFrame;
    const location = frameLocation(root, frame);
    nodes.set(item.id, {
      id: item.id, name: typeof frame.functionName === 'string' && frame.functionName ? frame.functionName : '(anonymous)',
      key: JSON.stringify([frame.functionName, frame.url, frame.lineNumber, frame.columnNumber]),
      file: location.file, local: location.local,
      line: Number.isInteger(frame.lineNumber) && frame.lineNumber >= 0 ? frame.lineNumber + 1 : null,
      children: item.children || [], parent: null, selfUs: 0, totalUs: 0,
    });
  }
  for (const node of nodes.values()) {
    for (const id of node.children) {
      const child = nodes.get(id);
      if (!child || child.parent !== null) throw new Error('Node returned an invalid CPU call tree');
      child.parent = node.id;
    }
  }
  let sampledUs = 0;
  let idleUs = 0;
  let idleSamples = 0;
  for (let i = 0; i < profile.samples.length; i++) {
    const node = nodes.get(profile.samples[i]);
    const time = profile.timeDeltas[i];
    if (!node || !Number.isSafeInteger(time) || time < 0 || !Number.isSafeInteger(sampledUs + idleUs + time)) {
      throw new Error('Node returned invalid CPU samples');
    }
    if (node.name === '(idle)' && node.file === '(native)') {
      idleUs += time;
      idleSamples++;
    } else {
      node.selfUs += time;
      sampledUs += time;
    }
  }
  const pending = new Map([...nodes.values()].map((node) => [node.id, node.children.length]));
  const leaves = [...nodes.values()].filter((node) => !node.children.length);
  let processed = 0;
  for (let i = 0; i < leaves.length; i++) {
    const node = leaves[i];
    processed++;
    node.totalUs += node.selfUs;
    if (node.parent !== null) {
      const parent = nodes.get(node.parent);
      parent.totalUs += node.totalUs;
      pending.set(parent.id, pending.get(parent.id) - 1);
      if (pending.get(parent.id) === 0) leaves.push(parent);
    }
  }
  if (processed !== nodes.size) throw new Error('Node returned a cyclic CPU call tree');
  const rows = new Map();
  const tree = [];
  let treeCount = 0;
  const roots = [...nodes.values()].filter((node) => node.parent === null);
  const active = new Set();
  const stack = roots.slice().reverse().map((node) => ({ node, depth: -1, exit: false }));
  while (stack.length) {
    const entry = stack.pop();
    const { node, depth } = entry;
    if (entry.exit) {
      if (entry.added) active.delete(node.key);
      continue;
    }
    const row = rows.get(node.key) || { name: node.name, file: node.file, local: node.local, line: node.line, selfUs: 0, totalUs: 0 };
    row.selfUs += node.selfUs;
    const added = !active.has(node.key);
    if (added) {
      row.totalUs += node.totalUs;
      active.add(node.key);
    }
    rows.set(node.key, row);
    if (depth >= 0 && node.totalUs > 0) {
      treeCount++;
      if (tree.length < MAX_ROWS) tree.push({ name: node.name, file: node.file, local: node.local, line: node.line, selfUs: node.selfUs, totalUs: node.totalUs, depth });
    }
    stack.push({ node, depth, exit: true, added });
    const children = node.children.map((id) => nodes.get(id)).sort((a, b) => b.totalUs - a.totalUs);
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], depth: depth + 1, exit: false });
  }
  const functions = [...rows.values()].filter((row) => row.totalUs > 0 && row.name !== '(root)')
    .sort((a, b) => b.selfUs - a.selfUs || b.totalUs - a.totalUs);
  const localFunctions = functions.filter((row) => row.local);
  return {
    sampledUs, samples: profile.samples.length - idleSamples, idleUs, idleSamples,
    functions: functions.slice(0, MAX_ROWS), functionsTruncated: functions.length > MAX_ROWS,
    localFunctions: localFunctions.slice(0, MAX_ROWS), localFunctionsTruncated: localFunctions.length > MAX_ROWS,
    tree, treeTruncated: treeCount > MAX_ROWS,
  };
}

export async function runCpuProfile(cwd, p) {
  if (p.args != null && (typeof p.args !== 'string' || p.args.length > 8000 || p.args.includes('\0'))) {
    throw new Error('Script arguments must be text of at most 8,000 characters');
  }
  const args = tokenize(p.args || '');
  const { root, file } = await resolveNodeScript(cwd, p.path);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-cpu-'));
  const profileFile = path.join(directory, 'profile.cpuprofile');
  try {
    const execution = await run(process.execPath, ['--cpu-prof', `--cpu-prof-dir=${directory}`, '--cpu-prof-name=profile.cpuprofile', file, ...args], {
      cwd: root, env: { ...process.env, CI: 'true' },
    });
    let profile = null;
    let profileError = execution.reason;
    if (!profileError) {
      try {
        const stat = await fs.lstat(profileFile);
        if (!stat.isFile() || stat.size > MAX_PROFILE) throw new Error('CPU profile must be a regular file no larger than 32 MiB');
        const data = await fs.readFile(profileFile, 'utf8');
        if (Buffer.byteLength(data) > MAX_PROFILE) throw new Error('CPU profile exceeds 32 MiB');
        profile = summarizeCpuProfile(JSON.parse(data), root);
      } catch (err) {
        profileError = err.code === 'ENOENT' ? 'Node did not produce a CPU profile' : `Could not read CPU profile: ${err.message}`;
      }
    }
    return { ...execution, profile, profileError };
  } finally {
    await fs.rm(profileFile, { force: true });
    await fs.rmdir(directory);
  }
}

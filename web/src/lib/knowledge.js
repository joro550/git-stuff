export function knowledgeKeys(repo) {
  return { inactive: `knowledge-inactive:${JSON.stringify(repo)}`, aliases: `knowledge-aliases:${JSON.stringify(repo)}` };
}

export function loadKnowledgePreferences(storage, repo) {
  const keys = knowledgeKeys(repo);
  const inactive = JSON.parse(storage.getItem(keys.inactive) || '[]');
  const aliases = JSON.parse(storage.getItem(keys.aliases) || '[]');
  if (!Array.isArray(inactive) || !inactive.every((v) => typeof v === 'string')) throw new Error('Invalid inactive contributor list');
  if (!Array.isArray(aliases) || !aliases.every((g) => Array.isArray(g) && g.length > 1 && g.every((v) => typeof v === 'string'))) throw new Error('Invalid contributor aliases');
  const members = aliases.flat();
  if (new Set(members).size !== members.length) throw new Error('A contributor is in multiple alias groups');
  return { inactive, aliases };
}

export function aliasGroup(id, aliases) {
  return aliases.find((group) => group.includes(id)) || [id];
}

export function isInactive(id, inactive, aliases) {
  return aliasGroup(id, aliases).some((member) => inactive.includes(member));
}

export function linkAliases(aliases, first, second) {
  const a = aliasGroup(first, aliases);
  const b = aliasGroup(second, aliases);
  if (a === b || a.includes(second)) throw new Error('These identities are already linked');
  return [...aliases.filter((group) => group !== a && group !== b), [...new Set([...a, ...b])]];
}

export function groupContributors(people, aliases, inactive) {
  const groups = new Map();
  for (const person of people) {
    const members = aliasGroup(person.id, aliases);
    const id = members[0];
    if (!groups.has(id)) groups.set(id, { id, members, names: [], lines: 0, commits: 0, inactive: isInactive(id, inactive, aliases) });
    const group = groups.get(id);
    group.names.push(person);
    group.lines += person.lines;
    group.commits += person.commits;
  }
  return [...groups.values()].sort((a, b) => b.lines - a.lines || b.commits - a.commits);
}

export function knowledgeEntries(files, scope, inactive, aliases) {
  const prefix = scope ? `${scope}/` : '';
  const entries = new Map();
  for (const file of files) {
    if (file.path !== scope && !file.path.startsWith(prefix)) continue;
    const rest = file.path === scope ? scope.slice(scope.lastIndexOf('/') + 1) : file.path.slice(prefix.length);
    if (!rest) continue;
    const slash = rest.indexOf('/');
    const name = slash < 0 ? rest : rest.slice(0, slash);
    const path = file.path === scope ? scope : prefix + name;
    if (!entries.has(path)) entries.set(path, { name, path, folder: slash >= 0, lines: 0, unknown: 0, touches: 0 });
    const entry = entries.get(path);
    entry.lines += file.lines;
    entry.touches += file.touches || 0;
    entry.unknown += file.owners.reduce((n, owner) => n + (isInactive(owner.id, inactive, aliases) ? owner.lines : 0), 0);
  }
  return [...entries.values()].sort((a, b) => b.lines - a.lines || a.name.localeCompare(b.name));
}

export function layoutKnowledgeMap(entries) {
  const items = entries.filter((entry) => entry.lines > 0);
  const boxes = [];
  function split(list, x, y, width, height) {
    if (!list.length) return;
    if (list.length === 1) {
      boxes.push({ ...list[0], x, y, width, height });
      return;
    }
    const total = list.reduce((sum, item) => sum + item.lines, 0);
    let left = 0;
    let cut = 0;
    while (cut < list.length - 1 && left < total / 2) left += list[cut++].lines;
    const ratio = left / total;
    if (width >= height) {
      split(list.slice(0, cut), x, y, width * ratio, height);
      split(list.slice(cut), x + width * ratio, y, width * (1 - ratio), height);
    } else {
      split(list.slice(0, cut), x, y, width, height * ratio);
      split(list.slice(cut), x, y + height * ratio, width, height * (1 - ratio));
    }
  }
  split(items, 0, 0, 100, 100);
  return boxes;
}

export function knowledgeFolders(files, scope, inactive, aliases) {
  const folders = new Map();
  const prefix = scope ? `${scope}/` : '';
  for (const file of files) {
    if (!file.path.startsWith(prefix)) continue;
    const parts = file.path.split('/');
    for (let i = scope ? scope.split('/').length + 1 : 1; i < parts.length; i++) {
      const path = parts.slice(0, i).join('/');
      if (!folders.has(path)) folders.set(path, { name: path.slice(prefix.length), path, lines: 0, unknown: 0, touches: 0 });
      const folder = folders.get(path);
      folder.lines += file.lines;
      folder.touches += file.touches || 0;
      folder.unknown += file.owners.reduce((n, owner) => n + (isInactive(owner.id, inactive, aliases) ? owner.lines : 0), 0);
    }
  }
  return [...folders.values()].filter((f) => f.lines).sort((a, b) => b.unknown / b.lines - a.unknown / a.lines || b.touches - a.touches || a.path.localeCompare(b.path));
}

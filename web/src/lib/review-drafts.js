export function reviewDraftKey(repo, forge, number) {
  return `review-drafts:${JSON.stringify([repo, forge.apiUrl, forge.repo, String(number)])}`;
}

export function loadReviewDrafts(storage, key) {
  const drafts = JSON.parse(storage.getItem(key) || '[]');
  if (!Array.isArray(drafts)) throw new Error('Invalid saved review drafts');
  return drafts;
}

export function saveReviewDrafts(storage, key, drafts) {
  if (drafts.length) storage.setItem(key, JSON.stringify(drafts));
  else storage.removeItem(key);
}

export function suggestionBody(body, replacement, type) {
  if (/^`{3,}/m.test(replacement)) throw new Error('Suggested code cannot contain a line starting with three backticks');
  const fence = type === 'gitlab' ? '```suggestion:-0+0' : '```suggestion';
  return `${body.trim()}${body.trim() ? '\n\n' : ''}${fence}\n${replacement}\n\`\`\``;
}

export async function publishReviewDrafts(drafts, { post, save, onChange }) {
  let remaining = [...drafts];
  let posted = 0;
  try {
    while (remaining.length) {
      await post(remaining[0]);
      posted++;
      remaining = remaining.slice(1);
      try {
        save(remaining);
      } catch (err) {
        throw new Error(`A comment was posted but could not be removed from local storage. Check the host before retrying: ${err.message}`);
      }
      onChange(remaining);
    }
    return posted;
  } catch (err) {
    throw new Error(`${posted} comment(s) posted. ${err.message}`);
  }
}

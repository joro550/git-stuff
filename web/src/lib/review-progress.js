export function reviewProgressKey(repo, data, mergeBase) {
  const { pr, forge } = data;
  if (!pr.sha || data.diffHeadSha !== pr.sha || !data.baseMatches || !mergeBase) return null;
  return `review-progress:${JSON.stringify([repo, forge.apiUrl, forge.repo, pr.number, pr.sha, mergeBase])}`;
}

export function loadReviewProgress(storage, key, files) {
  const saved = JSON.parse(storage.getItem(key) || '{}');
  const paths = new Set(files.map((file) => file.path));
  return {
    reviewed: Array.isArray(saved.reviewed) ? saved.reviewed.filter((path) => typeof path === 'string' && paths.has(path)) : [],
    last: typeof saved.last === 'string' && paths.has(saved.last) ? saved.last : null,
  };
}

export function saveReviewProgress(storage, key, reviewed, last) {
  storage.setItem(key, JSON.stringify({ reviewed, last }));
}

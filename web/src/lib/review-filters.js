const KEY = 'review-filter-presets';

export function loadReviewFilters(storage) {
  const filters = JSON.parse(storage.getItem(KEY) || '[]');
  if (!Array.isArray(filters) || !filters.every((f) =>
    typeof f.name === 'string' && f.name.trim() && typeof f.query === 'string'
    && ['all', 'open', 'draft'].includes(f.state) && typeof f.failedOnly === 'boolean' && typeof f.inbox === 'boolean')) {
    throw new Error('Invalid saved review filters');
  }
  if (new Set(filters.map((f) => f.name.toLowerCase())).size !== filters.length) throw new Error('Duplicate saved review filters');
  return filters;
}

export function saveReviewFilters(storage, filters) {
  storage.setItem(KEY, JSON.stringify(filters));
}

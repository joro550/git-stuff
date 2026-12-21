// Must match the themes enabled in web/src/app.css.
export const THEMES = ['dark', 'light', 'dim', 'night', 'nord', 'dracula', 'sunset', 'business', 'synthwave', 'coffee', 'corporate', 'emerald', 'winter', 'cupcake'];

export function currentTheme() {
  return document.documentElement.dataset.theme;
}

export function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem('theme', t);
}

export function initTheme() {
  const saved = localStorage.getItem('theme');
  document.documentElement.dataset.theme = THEMES.includes(saved) ? saved : matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

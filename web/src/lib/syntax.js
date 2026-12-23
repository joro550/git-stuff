import './prism-manual.js';
import Prism from 'prismjs';
import 'prismjs/components/prism-typescript.js';
import 'prismjs/components/prism-jsx.js';
import 'prismjs/components/prism-tsx.js';
import 'prismjs/components/prism-csharp.js';
import 'prismjs/components/prism-python.js';
import 'prismjs/components/prism-json.js';
import 'prismjs/components/prism-bash.js';
import 'prismjs/components/prism-powershell.js';
import 'prismjs/components/prism-sql.js';
import 'prismjs/components/prism-java.js';
import 'prismjs/components/prism-c.js';
import 'prismjs/components/prism-cpp.js';
import 'prismjs/components/prism-go.js';
import 'prismjs/components/prism-rust.js';
import 'prismjs/components/prism-ruby.js';
import 'prismjs/components/prism-markup-templating.js';
import 'prismjs/components/prism-php.js';
import 'prismjs/components/prism-kotlin.js';
import 'prismjs/components/prism-swift.js';
import 'prismjs/components/prism-yaml.js';
import 'prismjs/components/prism-toml.js';
import 'prismjs/components/prism-docker.js';
import 'prismjs/components/prism-ini.js';
import 'prismjs/components/prism-markdown.js';
import 'prismjs/components/prism-graphql.js';
import 'prismjs/components/prism-makefile.js';
import { esc } from './format.js';

const EXTENSIONS = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
  cs: 'csharp', py: 'python', pyi: 'python', json: 'json', jsonc: 'javascript',
  html: 'markup', htm: 'markup', xml: 'markup', svg: 'markup', xaml: 'markup', csproj: 'markup', svelte: 'markup', vue: 'markup',
  css: 'css', sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell', psm1: 'powershell',
  sql: 'sql', java: 'java', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
  go: 'go', rs: 'rust', rb: 'ruby', php: 'php', kt: 'kotlin', kts: 'kotlin', swift: 'swift',
  yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'ini', cfg: 'ini', md: 'markdown',
  markdown: 'markdown', graphql: 'graphql', gql: 'graphql',
};
const NAMES = { dockerfile: 'docker', makefile: 'makefile', '.gitignore': 'bash', '.gitattributes': 'bash' };
const MAX_HIGHLIGHT_SIZE = 256 * 1024;
const MAX_LINE_SIZE = 10000;

export function languageForPath(file) {
  const name = String(file || '').split(/[\\/]/).pop().toLowerCase();
  return NAMES[name] || EXTENSIONS[name.slice(name.lastIndexOf('.') + 1)] || null;
}

function segmentsFor(text, language) {
  const lines = [[]];
  const append = (value, classes) => {
    const parts = value.split('\n');
    parts.forEach((part, i) => {
      if (i) lines.push([]);
      if (part) lines[lines.length - 1].push({ value: part, classes });
    });
  };
  const walk = (nodes, classes = []) => {
    for (const node of Array.isArray(nodes) ? nodes : [nodes]) {
      if (typeof node === 'string') append(node, classes);
      else if (node) {
        const types = [node.type, ...[].concat(node.alias || [])].filter((type) => /^[\w-]+$/.test(type));
        walk(node.content, [...classes, ...types]);
      }
    }
  };
  const grammar = language && Prism.languages[language];
  if (!grammar || text.length > MAX_HIGHLIGHT_SIZE || text.split('\n').some((line) => line.length > MAX_LINE_SIZE)) append(text, []);
  else walk(Prism.tokenize(text, grammar));
  return lines;
}

function renderLine(segments, marks = []) {
  let offset = 0;
  return segments.map(({ value, classes }) => {
    const start = offset;
    const end = start + value.length;
    offset = end;
    let html = '';
    let pos = start;
    for (const [from, to] of marks) {
      const a = Math.max(start, from, pos);
      const b = Math.min(end, to);
      if (a >= b) continue;
      html += esc(value.slice(pos - start, a - start)) + `<mark>${esc(value.slice(a - start, b - start))}</mark>`;
      pos = b;
    }
    html += esc(value.slice(pos - start));
    return classes.length ? `<span class="${classes.map((type) => `syntax-${type}`).join(' ')}">${html}</span>` : html;
  }).join('');
}

/** Returns escaped HTML for each line; mark ranges are UTF-16 offsets within each line. */
export function highlightLines(text, file, marks = []) {
  return segmentsFor(text, languageForPath(file)).map((segments, i) => renderLine(segments, marks[i]));
}

export function highlightCode(text, file) {
  return highlightLines(text, file).join('\n');
}

export function matchRanges(text, regex) {
  if (!regex) return [];
  const ranges = [];
  regex.lastIndex = 0;
  let match;
  while ((match = regex.exec(text))) {
    if (!match[0]) {
      if (!regex.global) break;
      regex.lastIndex++;
      continue;
    }
    ranges.push([match.index, match.index + match[0].length]);
    if (!regex.global) break;
  }
  return ranges;
}

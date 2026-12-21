// Used as GIT_SEQUENCE_EDITOR for interactive rebases started from the UI.
// Usage: node seq-editor.js <prepared-todo-file> <git-todo-file>
import fs from 'node:fs';

const [prepared, target] = process.argv.slice(2);
if (!prepared || !target) {
  console.error('seq-editor: expected <prepared> <target>');
  process.exit(1);
}
fs.copyFileSync(prepared, target);

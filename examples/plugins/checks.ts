@external('wasi_snapshot_preview1', 'fd_read')
declare function fdRead(fd: i32, iovs: usize, count: i32, written: usize): i32;
@external('wasi_snapshot_preview1', 'fd_write')
declare function fdWrite(fd: i32, iovs: usize, count: i32, written: usize): i32;

export function pluginAbort(_message: string | null, _file: string | null, _line: i32, _column: i32): void {
  unreachable();
}

const IO = memory.data(16);
const INPUT = memory.data(65536);
let size = 0;
let emitted = 0;
const starts = new Array<i32>();
const ends = new Array<i32>();
const lines = new Array<i32>();

function readInput(): void {
  while (size < 65536) {
    store<usize>(IO, INPUT + size);
    store<usize>(IO + 4, 65536 - size);
    if (fdRead(0, IO, 1, IO + 8) != 0) unreachable();
    const count = load<i32>(IO + 8);
    if (!count) break;
    size += count;
  }
}

function writeText(fd: i32, value: string): void {
  const buffer = String.UTF8.encode(value);
  let offset = 0;
  while (offset < buffer.byteLength) {
    store<usize>(IO, changetype<usize>(buffer) + offset);
    store<usize>(IO + 4, buffer.byteLength - offset);
    if (fdWrite(fd, IO, 1, IO + 8) != 0) unreachable();
    const count = load<i32>(IO + 8);
    if (count <= 0) unreachable();
    offset += count;
  }
}

function report(token: i32, message: string): void {
  if (emitted == 200) writeText(2, 'Only the first 200 findings were returned for this file.\n');
  if (emitted >= 200) { emitted++; return; }
  writeText(1, lines[token].toString() + '\twarning\t' + message + '\n');
  emitted++;
}

function byteAt(index: i32): i32 {
  return index < size ? load<u8>(INPUT + index) : -1;
}

function identifier(c: i32): bool {
  return c >= 65 && c <= 90 || c >= 97 && c <= 122 || c >= 48 && c <= 57 || c == 95 || c == 36;
}

function tokenize(): void {
  let pos = 0;
  let line = 1;
  while (pos < size) {
    const c = byteAt(pos);
    const next = byteAt(pos + 1);
    if (c <= 32) {
      if (c == 10) line++;
      pos++;
    } else if (c == 47 && next == 47) {
      pos += 2;
      while (pos < size && byteAt(pos) != 10) pos++;
    } else if (c == 47 && next == 42) {
      pos += 2;
      while (pos < size && !(byteAt(pos) == 42 && byteAt(pos + 1) == 47)) {
        if (byteAt(pos) == 10) line++;
        pos++;
      }
      if (pos < size) pos += 2;
    } else if (c == 34 || c == 39 || c == 96) {
      pos++;
      while (pos < size) {
        const ch = byteAt(pos++);
        if (ch == 10) line++;
        if (ch == 92 && pos < size) {
          if (byteAt(pos) == 10) line++;
          pos++;
        } else if (ch == c) break;
      }
    } else {
      const start = pos++;
      if (identifier(c)) while (pos < size && identifier(byteAt(pos))) pos++;
      starts.push(start);
      ends.push(pos);
      lines.push(line);
    }
  }
}

function isToken(index: i32, text: string): bool {
  if (index < 0 || index >= starts.length || ends[index] - starts[index] != text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (byteAt(starts[index] + i) != text.charCodeAt(i)) return false;
  }
  return true;
}

function subscriptions(): void {
  for (let i = 0; i < starts.length; i++) {
    if (isToken(i, '.') && isToken(i + 1, 'subscribe') && isToken(i + 2, '(')) {
      report(i + 1, 'Review subscription cleanup and error handling.');
    }
  }
}

function unsafeTypes(): void {
  for (let i = 0; i < starts.length; i++) {
    if (isToken(i, 'any')) report(i, 'Review this any; consider a narrower type.');
    if (isToken(i, 'as') && isToken(i + 1, 'unknown') && isToken(i + 2, 'as')) {
      report(i, 'Review this double assertion through unknown.');
    }
    if (isToken(i, '!') && i > 0 && ends[i - 1] == starts[i] && !isToken(i + 1, '=')
      && (identifier(byteAt(starts[i - 1])) || isToken(i - 1, ')') || isToken(i - 1, ']'))) {
      report(i, 'Review this possible non-null assertion.');
    }
  }
}

function debugCode(): void {
  for (let i = 0; i < starts.length; i++) {
    if (isToken(i, 'debugger')) report(i, 'Remove or review this debugger statement.');
    if (isToken(i, 'console') && isToken(i + 1, '.') && isToken(i + 2, 'log') && isToken(i + 3, '(')) {
      report(i, 'Remove or review this console.log call.');
    }
    if ((isToken(i, 'it') || isToken(i, 'test') || isToken(i, 'describe') || isToken(i, 'suite'))
      && isToken(i + 1, '.') && isToken(i + 2, 'only') && isToken(i + 3, '(')) {
      report(i, 'Remove or review this focused test.');
    }
  }
}

function switchChecks(): void {
  for (let i = 0; i < starts.length; i++) {
    if (!isToken(i, 'switch') || !isToken(i + 1, '(')) continue;
    let cursor = i + 2;
    let parens = 1;
    while (cursor < starts.length && parens > 0) {
      if (isToken(cursor, '(')) parens++;
      if (isToken(cursor, ')')) parens--;
      cursor++;
    }
    if (parens || !isToken(cursor, '{')) continue;
    let depth = 1;
    let covered = false;
    cursor++;
    while (cursor < starts.length && depth > 0) {
      if (isToken(cursor, '{')) depth++;
      else if (isToken(cursor, '}')) depth--;
      else if (depth == 1 && isToken(cursor, 'default') && isToken(cursor + 1, ':')) covered = true;
      if (depth > 0 && (isToken(cursor, 'assertNever') && isToken(cursor + 1, '(')
        || isToken(cursor, 'satisfies') && isToken(cursor + 1, 'never'))) covered = true;
      cursor++;
    }
    if (!depth && !covered) report(i, 'Review switch exhaustiveness; no default or recognized exhaustive check was found.');
  }
}

export function run(check: i32): void {
  readInput();
  tokenize();
  if (check == 1) subscriptions();
  else if (check == 2) unsafeTypes();
  else if (check == 3) debugCode();
  else if (check == 4) switchChecks();
}

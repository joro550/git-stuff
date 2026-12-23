import { parentPort, workerData } from 'node:worker_threads';
import { Detector, MemoryStore, mild } from '@jscpd/core';
import { Tokenizer, tokenize } from '@jscpd/tokenizer';

const MAX_RESULTS = 200;

async function detect(entries) {
  const store = new MemoryStore();
  const detector = new Detector(new Tokenizer(), store, [], { minLines: 4, minTokens: 50 });
  const known = new Map(entries.map((entry) => [entry.path, entry]));
  const lineStarts = new Map();
  const matches = [];
  let truncated = false;
  let rejected = 0;
  function lineAt(entry, offset) {
    let lines = lineStarts.get(entry.path);
    if (!lines) {
      lines = [0];
      for (let i = 0; i < entry.text.length; i++) if (entry.text.charCodeAt(i) === 10) lines.push(i + 1);
      lineStarts.set(entry.path, lines);
    }
    let low = 0;
    let high = lines.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (lines[middle] <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  }
  function tokens(side, format) {
    const entry = known.get(side.sourceId);
    if (!entry || !Array.isArray(side.range) || !Number.isInteger(side.range[0]) || !Number.isInteger(side.range[1])
      || side.range[0] < 0 || side.range[1] <= side.range[0] || side.range[1] > entry.text.length) return null;
    return {
      entry, offset: side.range[0],
      tokens: tokenize(entry.text.slice(side.range[0], side.range[1]), format)
        .filter((token) => token.format === format && mild(token)),
    };
  }
  try {
    for (const entry of entries) {
      let clones;
      try {
        clones = await detector.detect(entry.path, entry.text, entry.format);
      } catch (err) {
        throw new Error(`Could not scan ${entry.path}: ${err.message}`);
      }
      for (const clone of clones) {
        if (matches.length >= MAX_RESULTS) {
          truncated = true;
          continue;
        }
        const first = tokens(clone.duplicationA, clone.format);
        const second = tokens(clone.duplicationB, clone.format);
        if (!first || !second) {
          rejected++;
          continue;
        }
        let length = 0;
        while (length < first.tokens.length && length < second.tokens.length
          && first.tokens[length].type === second.tokens[length].type
          && first.tokens[length].value === second.tokens[length].value) length++;
        if (length < 50) {
          rejected++;
          continue;
        }
        const location = (side) => ({
          path: side.entry.path,
          start: lineAt(side.entry, side.offset + side.tokens[0].range[0]),
          end: lineAt(side.entry, side.offset + side.tokens[length - 1].range[1] - 1),
        });
        const firstLocation = location(first);
        const secondLocation = location(second);
        if (firstLocation.end - firstLocation.start < 4 || secondLocation.end - secondLocation.start < 4) {
          rejected++;
          continue;
        }
        matches.push({
          first: firstLocation,
          second: secondLocation,
        });
      }
    }
    return { matches, truncated, rejected };
  } finally {
    store.close();
  }
}

detect(workerData.entries).then(
  (result) => parentPort.postMessage({ result }),
  (err) => parentPort.postMessage({ error: err.message }),
);

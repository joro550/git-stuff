import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { reviewTemplateMethods as methods } from '../src/review-templates.js';

test('shared review templates persist and reject stale edits and duplicates', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitstuff-templates-'));
  try {
    const empty = await methods.reviewTemplates(dir);
    const items = [{ name: 'Checklist', body: '- [ ] Tests pass' }];
    const saved = await methods.saveReviewTemplates(dir, { items, revision: empty.revision });
    assert.deepEqual((await methods.reviewTemplates(dir)).items, items);
    await assert.rejects(methods.saveReviewTemplates(dir, { items: [], revision: null }), /changed on disk/);
    await assert.rejects(methods.saveReviewTemplates(dir, { items: [...items, { name: 'checklist', body: 'duplicate' }], revision: saved.revision }), /duplicate/);
    assert.deepEqual((await methods.reviewTemplates(dir)).items, items);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

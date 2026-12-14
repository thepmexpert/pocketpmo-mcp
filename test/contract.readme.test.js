// The README's tool table is generated from tools.js; fail on drift.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withToolTable } from '../scripts/gen-tool-table.mjs';

test('contract/README.md tool table matches tools.js (rerun scripts/gen-tool-table.mjs)', () => {
  const readme = fs.readFileSync(new URL('../contract/README.md', import.meta.url), 'utf8');
  assert.equal(readme, withToolTable(readme));
});

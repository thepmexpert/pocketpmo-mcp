// Drift guard: contract/index.d.ts is hand-written for TS consumers and must
// describe exactly the fields the JSON Schema defines (names and optionality).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA } from '../contract/index.js';

const DTS = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'contract', 'index.d.ts'), 'utf8');

const interfaces = {};
for (const m of DTS.matchAll(/export interface (\w+)(?: extends (\w+))? \{([\s\S]*?)\n\}/g)) {
  const [, name, parent, body] = m;
  const props = {};
  for (const p of body.matchAll(/^ {2}(\w+)(\?)?:/gm)) props[p[1]] = !p[2];
  interfaces[name] = { parent, props };
}
const flatten = (name) => {
  const i = interfaces[name];
  return i.parent ? { ...flatten(i.parent), ...i.props } : { ...i.props };
};
const unions = {};
for (const m of DTS.matchAll(/export type (\w+) =\s*([^;]+);/g)) {
  const lits = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  if (/^\s*"[^"]+"(\s*\|\s*"[^"]+")*\s*$/.test(m[2])) unions[m[1]] = lits;
}

describe('index.d.ts matches the JSON Schema', () => {
  // Interfaces that type the JS helpers rather than wire payloads.
  const HELPER_INTERFACES = ['ContractErrorDataBase', 'ContractRpcError', 'ErrorCatalogEntry', 'RetryPolicy', 'ToolDescriptor', 'ValidationResult'];

  test('every object def has an interface, and every other interface is a known helper', () => {
    const objectDefs = Object.entries(SCHEMA.$defs).filter(([, d]) => d.type === 'object').map(([n]) => n).sort();
    assert.deepEqual(Object.keys(interfaces).filter((n) => !HELPER_INTERFACES.includes(n)).sort(), objectDefs);
    for (const h of HELPER_INTERFACES) assert.ok(interfaces[h], `missing helper interface ${h}`);
  });

  for (const [name, def] of Object.entries(SCHEMA.$defs)) {
    if (def.type === 'object') {
      test(`${name}: same fields and optionality`, () => {
        const ts = flatten(name);
        assert.deepEqual(Object.keys(ts).sort(), Object.keys(def.properties).sort(), `${name} field names`);
        const tsRequired = Object.keys(ts).filter((k) => ts[k]).sort();
        assert.deepEqual(tsRequired, [...(def.required ?? [])].sort(), `${name} required fields`);
      });
    } else if (def.enum) {
      test(`${name}: same literal union`, () => {
        assert.deepEqual(unions[name], def.enum);
      });
    }
  }

  test('estimation modes are guided | assist | delegate', () => {
    assert.deepEqual(unions.EstimationMode, ['guided', 'assist', 'delegate']);
  });

  test('alias VerifyProjectInput = ProjectArtifactBundle', () => {
    assert.match(DTS, /export type VerifyProjectInput = ProjectArtifactBundle;/);
    assert.equal(SCHEMA.$defs.VerifyProjectInput.$ref, '#/$defs/ProjectArtifactBundle');
  });
});

describe('index.d.ts error and action unions match the catalog', () => {
  test('ErrorName and UserAction', async () => {
    const { ERROR_CATALOG } = await import('../contract/index.js');
    assert.deepEqual([...unions.ErrorName].sort(), ERROR_CATALOG.map((e) => e.name).sort());
    assert.deepEqual([...unions.UserAction].sort(), [...new Set([...ERROR_CATALOG.map((e) => e.user_action), 'verify_once_connected'])].sort());
  });
});

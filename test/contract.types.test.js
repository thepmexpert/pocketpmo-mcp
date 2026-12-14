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
  const types = {};
  for (const p of body.matchAll(/^ {2}(\w+)(\?)?: (.+);$/gm)) {
    props[p[1]] = !p[2];
    types[p[1]] = p[3].replace(/\s+/g, ' ').trim();
  }
  interfaces[name] = { parent, props, types };
}
const flatten = (name, key = 'props') => {
  const i = interfaces[name];
  return i.parent ? { ...flatten(i.parent, key), ...i[key] } : { ...i[key] };
};
const unions = {};
for (const m of DTS.matchAll(/export type (\w+) =\s*([^;]+);/g)) {
  const lits = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  if (/^\s*"[^"]+"(\s*\|\s*"[^"]+")*\s*$/.test(m[2])) unions[m[1]] = lits;
}

// Coarse TypeScript rendering of a property schema, for type-drift checks.
const DATE_ALIASES = new Set(['IsoDate', 'IsoDateTime']);
const literalUnion = (values) => values.map((v) => JSON.stringify(v)).join(' | ');
function expectedTs(schema) {
  if (schema.$ref) {
    const name = schema.$ref.split('/').pop();
    const def = SCHEMA.$defs[name];
    if (def.type === 'object' || def.enum || DATE_ALIASES.has(name)) return name;
    return expectedTs(def);
  }
  if ('const' in schema) return JSON.stringify(schema.const);
  if (schema.enum) return literalUnion(schema.enum);
  const prim = { string: 'string', integer: 'number', number: 'number', boolean: 'boolean', null: 'null', object: 'Record<string, unknown>' };
  if (Array.isArray(schema.type)) return [...new Set(schema.type.map((t) => prim[t]))].join(' | ');
  if (schema.type === 'array') {
    const inner = expectedTs(schema.items);
    return inner.includes('|') ? `(${inner})[]` : `${inner}[]`;
  }
  if (schema.type === 'object') {
    // An open object without a value schema is a bag of unknown values.
    const values = schema.additionalProperties;
    return values && typeof values === 'object' ? `Record<string, ${expectedTs(values)}>` : 'Record<string, unknown>';
  }
  return prim[schema.type];
}
// A named literal-union alias (e.g. ValidationRule) stands for its inline enum.
const sameType = (ts, expected) => ts === expected || (unions[ts] && literalUnion(unions[ts]) === expected);

describe('index.d.ts matches the JSON Schema', () => {
  // Interfaces that type the JS helpers rather than wire payloads.
  const HELPER_INTERFACES = ['ContractErrorDataBase', 'ContractRpcError', 'ErrorCatalogEntry', 'RetryPolicy', 'ToolAnnotations', 'ToolDescriptor', 'ValidationResult'];

  test('every object def has an interface, and every other interface is a known helper', () => {
    assert.ok(Object.keys(interfaces).length > 20, 'interface parser found nothing');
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

      test(`${name}: same field types`, () => {
        const tsTypes = flatten(name, 'types');
        for (const [field, schema] of Object.entries(def.properties)) {
          const want = expectedTs(schema);
          assert.ok(sameType(tsTypes[field], want), `${name}.${field}: index.d.ts says ${tsTypes[field]}, schema says ${want}`);
        }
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
  test('ErrorName, UserAction, and ContractErrorData', async () => {
    const { ERROR_CATALOG, ERROR_DATA_TYPES, RETRY_POLICY } = await import('../contract/index.js');
    assert.deepEqual([...unions.ErrorName].sort(), ERROR_CATALOG.map((e) => e.name).sort());
    assert.deepEqual([...unions.UserAction].sort(), [...new Set([...ERROR_CATALOG.map((e) => e.user_action), RETRY_POLICY.on_exhausted])].sort());
    const m = DTS.match(/export type ContractErrorData =\s*([^;]+);/);
    assert.ok(m, 'ContractErrorData union missing');
    const members = m[1].split('|').map((s) => s.trim()).sort();
    assert.deepEqual(members, [...new Set(Object.values(ERROR_DATA_TYPES))].sort());
  });
});

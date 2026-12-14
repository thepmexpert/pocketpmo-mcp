#!/usr/bin/env node
// Generate lib/hosted-tools.json: the contract's compute tool descriptors as
// the stdio bridge advertises them (contract/ is not in the npm package).
//
// The bridge fills organization_id from its own configuration, so it is
// optional in the advertised input schemas. preview_whatif is left out: it
// needs a verification run stored through the hosted verify flow and a
// routing context, neither of which a stdio client has. test/bridge.test.js fails when
// this file drifts from contract/tools.js: rerun after a contract change.
//
//   node scripts/gen-hosted-tools.mjs
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { COMPUTE_TOOLS, CONTRACT_VERSION, TOOLS } from '../contract/index.js';

export const BRIDGED_COMPUTE_TOOLS = COMPUTE_TOOLS.filter((name) => name !== 'preview_whatif');

export function hostedToolDescriptors() {
  return TOOLS.filter((t) => BRIDGED_COMPUTE_TOOLS.includes(t.name)).map((t) => {
    const inputSchema = structuredClone(t.inputSchema);
    const root = inputSchema.$defs[t.inputType];
    if (Array.isArray(root.required)) root.required = root.required.filter((k) => k !== 'organization_id');
    return {
      name: t.name,
      description: `${t.description} Runs on PocketPMO's hosted service; organization_id defaults to this server's configured organization.`,
      annotations: { ...t.annotations },
      inputSchema,
      outputSchema: structuredClone(t.outputSchema),
    };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = new URL('../lib/hosted-tools.json', import.meta.url);
  fs.writeFileSync(out, `${JSON.stringify({ contract_version: CONTRACT_VERSION, tools: hostedToolDescriptors() }, null, 2)}\n`);
  console.log(`wrote lib/hosted-tools.json (${BRIDGED_COMPUTE_TOOLS.length} tools, contract ${CONTRACT_VERSION})`);
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

// Pin (cubic PR #24): the MCP initialize response must advertise the
// package version. server.js derives SERVER_INFO from package.json at
// startup; before that it was a hardcoded '0.1.0' that drifted from every
// release. This test spawns the real server and fails on any future drift.
test('initialize reports the package version', async () => {
  const proc = spawn(process.execPath, [path.join(root, 'server.js')], {
    env: { ...process.env, PMO_PROJECTS_DIR: path.join(root, 'data') },
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  const reply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      // cubic round 2: never leave the child alive on a timeout — a hung
      // server would outlive the failing test and stall the test runner.
      proc.kill('SIGKILL');
      reject(new Error('initialize timed out'));
    }, 15000);
    let buf = '';
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      for (const line of buf.split('\n')) {
        const text = line.trim();
        if (!text) continue;
        try {
          const msg = JSON.parse(text);
          if (msg.id === 1) {
            clearTimeout(timer);
            resolve(msg);
            return;
          }
        } catch {
          // not a complete JSON line yet — keep buffering
        }
      }
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    // Crash before answering: fail fast instead of waiting out the timer.
    // (After a successful resolve this fires post-kill and is a no-op —
    // promises ignore late settlement.)
    proc.on('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error('server exited before initialize: code=' + code + ' signal=' + signal));
    });
    proc.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'pin-test', version: '0.0.0' },
        },
      }) + '\n'
    );
  });

  proc.kill('SIGTERM');
  await new Promise((r) => proc.on('exit', r));

  assert.ok(reply.result, 'initialize returned a result object');
  assert.equal(reply.result.serverInfo.name, pkg.name);
  assert.equal(reply.result.serverInfo.version, pkg.version);
});

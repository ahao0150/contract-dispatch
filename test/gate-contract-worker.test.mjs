import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/gate-contract-worker.mjs', import.meta.url));

function run(input, cwd) {
  const result = spawnSync(process.execPath, [script], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    cwd,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const root = mkdtempSync(join(tmpdir(), 'contract-dispatch-'));
mkdirSync(join(root, '.grok', 'contracts'), { recursive: true });

try {
  const ignored = run({
    subagent_type: 'explore',
    task: 'look around',
    workspaceRoot: root,
  }, root);
  assert.equal(ignored.permission, 'allow');

  const missingPath = run({
    subagent_type: 'contract-worker',
    task: 'implement greet.js',
    workspaceRoot: root,
  }, root);
  assert.equal(missingPath.permission, 'deny');

  const missingContract = run({
    subagent_type: 'contract-dispatch:contract-worker',
    task: 'Read `.grok/contracts/demo.md` and implement greet.js',
    workspaceRoot: root,
  }, root);
  assert.equal(missingContract.permission, 'deny');

  writeFileSync(join(root, '.grok', 'contracts', 'demo.md'), '# demo\n', 'utf8');
  const missingApproval = run({
    subagent_type: 'contract-worker',
    task: 'Read `.grok/contracts/demo.md` and implement greet.js',
    workspaceRoot: root,
  }, root);
  assert.equal(missingApproval.permission, 'deny');

  writeFileSync(join(root, '.grok', 'contracts', 'demo.approval.json'), JSON.stringify({
    approved: false,
    contractPath: '.grok/contracts/demo.md',
  }), 'utf8');
  const rejected = run({
    subagent_type: 'contract-worker',
    task: 'Read `.grok/contracts/demo.md` and implement greet.js',
    workspaceRoot: root,
  }, root);
  assert.equal(rejected.permission, 'deny');

  writeFileSync(join(root, '.grok', 'contracts', 'demo.approval.json'), JSON.stringify({
    approved: true,
    contractPath: '.grok/contracts/demo.md',
    workers: ['greet-js'],
  }), 'utf8');
  const approved = run({
    subagent_type: 'contract-worker',
    task: 'Read `.grok/contracts/demo.md` and implement greet.js',
    workspaceRoot: root,
  }, root);
  assert.equal(approved.permission, 'allow');

  writeFileSync(join(root, '.grok', 'contracts', 'demo.approval.json'), JSON.stringify({
    approved: true,
    contractPath: '.grok/contracts/demo.md',
    workers: ['greet-js'],
    selections: [{ name: 'greet-js', model: 'grok-4.7', effort: 'low', slug: 'grok-4.7-low' }],
  }), 'utf8');
  const matched = run({
    subagent_type: 'contract-worker',
    task: '先完整阅读契约文件 `.grok/contracts/demo.md`。你是写作者 `greet-js`，只负责 greet.js。',
    workspaceRoot: root,
    subagent_model: 'grok-4.7-low',
  }, root);
  assert.equal(matched.permission, 'allow');

  const mismatched = run({
    subagent_type: 'contract-worker',
    task: '先完整阅读契约文件 `.grok/contracts/demo.md`。你是写作者 `greet-js`，只负责 greet.js。',
    workspaceRoot: root,
    subagent_model: 'grok-4.7-high',
  }, root);
  assert.equal(mismatched.permission, 'deny');

  const placeholderRoot = run({
    subagent_type: 'contract-worker',
    task: '先完整阅读契约文件 `.grok/contracts/demo.md`。你是写作者 `greet-js`，只负责 greet.js。',
    workspaceRoot: '${workspaceFolder}',
    cwd: root,
    subagent_model: 'grok-4.7-low',
  }, root);
  assert.equal(placeholderRoot.permission, 'allow');

  console.log('GATE CONTRACT WORKER TESTS PASSED');
} finally {
  rmSync(root, { recursive: true, force: true });
}

#!/usr/bin/env node
/**
 * subagentStart gate for contract-worker.
 * Allows the worker only when the workspace already has:
 *   1. the contract markdown under .grok/contracts/
 *   2. a matching .approval.json with approved: true
 *
 * The approval card writes that file after the user clicks. The lead must not
 * launch workers before that click. This hook does not create approval; it only checks it.
 */

import { readFileSync, existsSync, statSync } from 'node:fs';
import { isAbsolute, normalize, resolve } from 'node:path';

const CONTRACT_RE = /\.grok[\\/]+contracts[\\/]+([a-z0-9][a-z0-9-]{0,63})\.md/i;

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function deny(message) {
  process.stdout.write(JSON.stringify({
    permission: 'deny',
    user_message: message,
  }));
  process.exit(0);
}

function allow() {
  process.stdout.write(JSON.stringify({ permission: 'allow' }));
  process.exit(0);
}

function isPlaceholder(value) {
  return typeof value !== 'string' || !value.trim() || /\$\{[^}]+\}|%[A-Za-z_][A-Za-z0-9_]*%/.test(value);
}

function workspaceRoot(input) {
  const candidates = [
    input.workspaceRoot,
    input.workspace_root,
    input.cwd,
    process.env.GROK_WORKSPACE_ROOT,
    process.env.CURSOR_WORKSPACE,
    process.cwd(),
  ];
  for (const value of candidates) {
    if (!isPlaceholder(value)) return resolve(value.trim());
  }
  return process.cwd();
}

function contractSlug(task) {
  if (typeof task !== 'string') return null;
  const match = task.replace(/\\/g, '/').match(CONTRACT_RE);
  return match ? match[1].toLowerCase() : null;
}

function insideRoot(root, target) {
  const normalizedRoot = normalize(root);
  const normalizedTarget = normalize(target);
  const prefix = normalizedRoot.endsWith('\\') || normalizedRoot.endsWith('/')
    ? normalizedRoot
    : normalizedRoot + (normalizedRoot.includes('\\') ? '\\' : '/');
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(prefix);
}

function isRegularFile(path) {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

const raw = readStdin().trim();
if (!raw) deny('contract-worker 启动被拒绝：hook 没有收到事件数据。');

let input;
try {
  input = JSON.parse(raw);
} catch {
  deny('contract-worker 启动被拒绝：hook 输入不是合法 JSON。');
}

const type = String(input.subagent_type || input.subagentType || '');
if (!/contract-worker/i.test(type)) allow();

const slug = contractSlug(input.task || input.prompt || '');
if (!slug) {
  deny('contract-worker 启动被拒绝：任务里必须写明契约路径 `.grok/contracts/<任务短名>.md`。');
}

const root = workspaceRoot(input);
const contractPath = resolve(root, '.grok', 'contracts', `${slug}.md`);
const approvalPath = resolve(root, '.grok', 'contracts', `${slug}.approval.json`);

if (isAbsolute(slug) || !insideRoot(root, contractPath) || !insideRoot(root, approvalPath)) {
  deny('contract-worker 启动被拒绝：契约路径越出工作区。');
}

if (!isRegularFile(contractPath)) {
  deny(`contract-worker 启动被拒绝：找不到契约文件 .grok/contracts/${slug}.md。`);
}

if (!isRegularFile(approvalPath)) {
  deny(`contract-worker 启动被拒绝：用户尚未批准 .grok/contracts/${slug}.md。请先展示审批卡并等待用户点击同意。`);
}

let approval;
try {
  approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
} catch {
  deny(`contract-worker 启动被拒绝：.grok/contracts/${slug}.approval.json 无法解析。`);
}

if (!approval || approval.approved !== true) {
  deny(`contract-worker 启动被拒绝：用户未批准契约 ${slug}。`);
}

if (typeof approval.contractPath === 'string') {
  const recorded = approval.contractPath.replace(/\\/g, '/');
  if (recorded !== `.grok/contracts/${slug}.md`) {
    deny(`contract-worker 启动被拒绝：审批记录与契约路径不一致。`);
  }
}

const workerMatch = String(input.task || input.prompt || '').match(/写作者\s*`([a-z][a-z0-9-]{0,31})`/);
const launchedModel = String(input.subagent_model || input.subagentModel || '').trim();
if (workerMatch && Array.isArray(approval.selections) && launchedModel) {
  const selection = approval.selections.find((item) => item && item.name === workerMatch[1]);
  if (selection) {
    const allowed = new Set(
      [selection.slug, selection.model, selection.effort ? `${selection.model}-${selection.effort}` : '']
        .filter(Boolean),
    );
    if (selection.model !== 'inherit' && !allowed.has(launchedModel)) {
      deny(`contract-worker 启动被拒绝：写作者 ${workerMatch[1]} 必须使用审批卡选定的模型 ${selection.slug || selection.model}。`);
    }
  }
}

allow();

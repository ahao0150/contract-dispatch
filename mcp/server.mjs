#!/usr/bin/env node
/**
 * Zero-dependency MCP server for contract-dispatch.
 * show_contract_card renders an MCP App approval card in the chat stream.
 * When the host cannot draw that card, the same payload is served at a local URL
 * for the side browser. wait_for_contract_decision listens until the user clicks.
 * record_contract_decision is app-only: the card writes the approval file after a user click.
 *
 * Contracts and approval files live in the current project:
 *   <workspace>/.grok/contracts/<slug>.md
 *   <workspace>/.grok/contracts/<slug>.approval.json
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import {
  listContractModels,
  normalizeRecommendation,
  normalizeRoutes,
  normalizeSelections,
} from './models.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(ROOT, '..');
const CARD_HTML = readFileSync(join(ROOT, 'card.html'), 'utf8');
const UI_URI = 'ui://contract-dispatch/approval-card';
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PLACEHOLDER = /\$\{[^}]+\}|%[A-Za-z_][A-Za-z0-9_]*%/;

let clientWorkspaceFolders = [];
let cardServer = null;
let cardPort = 0;
const cardSessions = new Map();

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function ok(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function textResult(text, structuredContent, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(structuredContent ? { structuredContent } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

function isPlaceholder(value) {
  return typeof value !== 'string' || !value.trim() || PLACEHOLDER.test(value);
}

function isDirectory(path) {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isRegularFile(path) {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function samePath(left, right) {
  return normalize(left).replace(/[\\/]+$/, '').toLowerCase() === normalize(right).replace(/[\\/]+$/, '').toLowerCase();
}

function isInstalledPluginRoot(path) {
  const normalized = normalize(path).replace(/\\/g, '/').toLowerCase();
  return normalized.includes('/.cursor/plugins/') || normalized.includes('/.grok/plugins/');
}

function uriToPath(value) {
  if (typeof value !== 'string' || !value.trim() || isPlaceholder(value)) return null;
  const trimmed = value.trim();
  if (trimmed.startsWith('file:')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  return trimmed;
}

function rememberInitialize(params) {
  const folders = [];
  const push = (value) => {
    const path = uriToPath(value);
    if (!path) return;
    const resolved = resolve(path);
    if (isDirectory(resolved) && !folders.some((item) => samePath(item, resolved))) {
      folders.push(resolved);
    }
  };
  if (Array.isArray(params?.workspaceFolders)) {
    for (const folder of params.workspaceFolders) {
      push(folder && typeof folder === 'object' ? folder.uri || folder.path : folder);
    }
  }
  push(params?.rootUri);
  push(params?.rootPath);
  clientWorkspaceFolders = folders;
}

function pushCandidate(list, value) {
  const path = uriToPath(value);
  if (!path) return;
  const resolved = resolve(path);
  if (!isDirectory(resolved)) return;
  if (list.some((item) => samePath(item, resolved))) return;
  list.push(resolved);
}

function sessionsDir() {
  return process.env.CONTRACT_SESSIONS_DIR
    || join(homedir(), '.grok', 'agent-host-daemon', 'sessions');
}

function readSessionMeta(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
  const metaFile = join(sessionsDir(), sessionId.trim(), 'meta.json');
  if (!isRegularFile(metaFile)) return null;
  try {
    return JSON.parse(readFileSync(metaFile, 'utf8'));
  } catch {
    return null;
  }
}

function sessionWorkspaceRoots() {
  const dir = sessionsDir();
  if (!isDirectory(dir)) return [];
  const preferredIds = [
    process.env.CURSOR_CONVERSATION_ID,
    process.env.CURSOR_SESSION_ID,
    process.env.GROK_CONVERSATION_ID,
  ].filter((value) => typeof value === 'string' && value.trim());
  const entries = [];
  const pushMeta = (meta, boost) => {
    if (!meta || !Array.isArray(meta.workspacePaths)) return;
    const updated = (Number(meta.updatedAtMs) || 0) + boost;
    for (const workspace of meta.workspacePaths) {
      if (typeof workspace !== 'string' || isPlaceholder(workspace)) continue;
      const resolved = resolve(workspace);
      if (!isDirectory(resolved) || isInstalledPluginRoot(resolved)) continue;
      entries.push({ root: resolved, updated });
    }
  };
  for (const id of preferredIds) pushMeta(readSessionMeta(id), 1e15);
  for (const name of readdirSync(dir)) {
    if (preferredIds.includes(name)) continue;
    pushMeta(readSessionMeta(name), 0);
  }
  entries.sort((left, right) => right.updated - left.updated);
  const roots = [];
  for (const entry of entries) pushCandidate(roots, entry.root);
  return roots;
}

function candidateRoots(explicit) {
  const roots = [];
  pushCandidate(roots, explicit);
  for (const folder of clientWorkspaceFolders) pushCandidate(roots, folder);
  for (const key of [
    'CONTRACT_WORKSPACE',
    'GROK_WORKSPACE_ROOT',
    'CURSOR_WORKSPACE',
    'WORKSPACE_FOLDER',
  ]) {
    pushCandidate(roots, process.env[key]);
  }
  for (const root of sessionWorkspaceRoots()) pushCandidate(roots, root);
  const cwd = process.cwd();
  if (isDirectory(cwd) && !isInstalledPluginRoot(cwd) && !samePath(cwd, PLUGIN_ROOT)) {
    pushCandidate(roots, cwd);
  } else if (isDirectory(PLUGIN_ROOT) && !isInstalledPluginRoot(PLUGIN_ROOT)) {
    pushCandidate(roots, PLUGIN_ROOT);
  }
  return roots;
}

function parseContractPath(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.includes('..')) return null;
  const relative = normalized.match(/^\.grok\/contracts\/([a-z0-9][a-z0-9-]{0,63})\.md$/);
  if (relative && SLUG.test(relative[1])) {
    return { slug: relative[1], contractPath: `.grok/contracts/${relative[1]}.md`, absoluteRoot: null };
  }
  const absolute = normalized.match(/^(.*)\/\.grok\/contracts\/([a-z0-9][a-z0-9-]{0,63})\.md$/);
  if (!absolute || !SLUG.test(absolute[2])) return null;
  const root = resolve(absolute[1]);
  if (!isAbsolute(root) || !isDirectory(root)) return null;
  return {
    slug: absolute[2],
    contractPath: `.grok/contracts/${absolute[2]}.md`,
    absoluteRoot: root,
  };
}

function resolveProjectRoot(args, parsed) {
  if (parsed?.absoluteRoot) return parsed.absoluteRoot;
  const explicit = typeof args?.workspaceRoot === 'string' ? args.workspaceRoot : '';
  if (explicit && !isPlaceholder(explicit)) {
    const resolved = resolve(uriToPath(explicit) || explicit);
    if (isDirectory(resolved)) return resolved;
  }
  const candidates = candidateRoots(explicit);
  if (parsed) {
    for (const root of candidates) {
      if (isRegularFile(join(root, '.grok', 'contracts', `${parsed.slug}.md`))) return root;
    }
  }
  return candidates[0] || null;
}

function contractFiles(root, parsed) {
  return {
    root,
    contractFile: resolve(root, '.grok', 'contracts', `${parsed.slug}.md`),
    approvalFile: resolve(root, '.grok', 'contracts', `${parsed.slug}.approval.json`),
  };
}

function runtimeFile() {
  return process.env.CONTRACT_CARD_RUNTIME
    || join(homedir(), '.grok', 'contract-dispatch-card-runtime.json');
}

function readApprovalRecord(files) {
  if (!isRegularFile(files.approvalFile)) return null;
  try {
    const record = JSON.parse(readFileSync(files.approvalFile, 'utf8'));
    if (!record || typeof record.approved !== 'boolean') return null;
    return record;
  } catch {
    return null;
  }
}

function currentApproval(files) {
  const record = readApprovalRecord(files);
  if (!record || !isRegularFile(files.contractFile)) return null;
  try {
    const decidedAt = Date.parse(record.decidedAt || '');
    if (Number.isFinite(decidedAt) && statSync(files.contractFile).mtimeMs > decidedAt + 2000) {
      return null;
    }
  } catch {
    return record;
  }
  return record;
}

function loadRuntime() {
  const file = runtimeFile();
  if (!isRegularFile(file)) return { port: 0, sessions: {} };
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return {
      port: Number(data.port) || 0,
      sessions: data.sessions && typeof data.sessions === 'object' ? data.sessions : {},
    };
  } catch {
    return { port: 0, sessions: {} };
  }
}

function persistRuntime() {
  const sessions = {};
  for (const [token, session] of cardSessions.entries()) {
    sessions[token] = {
      payload: session.payload,
      decision: session.decision,
    };
  }
  try {
    mkdirSync(dirname(runtimeFile()), { recursive: true });
    writeFileSync(runtimeFile(), JSON.stringify({ port: cardPort, sessions }, null, 2) + '\n', 'utf8');
  } catch {
    // Restore after restart is best-effort; the approval file remains the source of truth.
  }
}

function restoreSessions(saved) {
  for (const [token, item] of Object.entries(saved || {})) {
    if (!token || !item || !item.payload || cardSessions.has(token)) continue;
    cardSessions.set(token, {
      payload: item.payload,
      decision: item.decision || null,
      waiters: [],
    });
  }
}

function notifyWaiters(session) {
  const waiters = session.waiters.splice(0);
  for (const waiter of waiters) waiter(session.decision);
}

function hydrateSession(session) {
  if (!session) return null;
  if (session.decision) return session.decision;
  const parsed = parseContractPath(session.payload && session.payload.contractPath);
  const root = session.payload && session.payload.workspaceRoot;
  if (!parsed || typeof root !== 'string' || !isDirectory(root)) return null;
  const files = contractFiles(root, parsed);
  if (!isRegularFile(files.contractFile)) return null;
  const approval = currentApproval(files);
  if (!approval) return null;
  session.decision = approval;
  persistRuntime();
  notifyWaiters(session);
  return approval;
}

function sessionView(session) {
  hydrateSession(session);
  if (!session.decision) return session.payload;
  return {
    ...session.payload,
    approved: session.decision.approved,
    selections: Array.isArray(session.decision.selections) ? session.decision.selections : [],
    decidedAt: session.decision.decidedAt,
    source: session.decision.source,
  };
}

function missingWorkspaceMessage(parsed) {
  return `无法确定当前项目目录，因此找不到 ${parsed.contractPath}。请把契约写在当前项目的 .grok/contracts/ 下。`;
}

function normalizeWorkers(raw, routes) {
  if (!Array.isArray(raw) || raw.length < 1) return null;
  const workers = [];
  const names = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const description = typeof item.description === 'string' ? item.description.trim() : '';
    const files = typeof item.files === 'string' ? item.files.trim() : '';
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(name) || names.has(name) || !description) return null;
    names.add(name);
    workers.push({
      name,
      description,
      ...(files ? { files } : {}),
      recommended: normalizeRecommendation(item.recommended, routes),
    });
  }
  return workers;
}

async function showContractCard(args) {
  const parsed = parseContractPath(args && args.contractPath);
  const preview = typeof args?.contractPreview === 'string' ? args.contractPreview.trim() : '';
  const routes = normalizeRoutes(args && args.routes, listContractModels());
  const workers = normalizeWorkers(args && args.workers, routes);
  if (!parsed || !preview || !workers) {
    return textResult('show_contract_card 需要 contractPath、contractPreview 和 workers。', null, true);
  }
  const root = resolveProjectRoot(args, parsed);
  if (!root) return textResult(missingWorkspaceMessage(parsed), null, true);
  const files = contractFiles(root, parsed);
  if (!isRegularFile(files.contractFile)) {
    return textResult(`找不到契约文件 ${parsed.contractPath}（项目目录 ${root}，解析路径 ${files.contractFile}）。先在当前项目写下契约，再展示审批卡。`, null, true);
  }
  const existing = currentApproval(files);
  const structuredContent = await attachCardUrl({
    contractPath: parsed.contractPath,
    workspaceRoot: root,
    contractPreview: preview.slice(0, 4000),
    workers,
    routes,
    approved: existing ? existing.approved : null,
    ...(existing ? {
      selections: Array.isArray(existing.selections) ? existing.selections : [],
      decidedAt: existing.decidedAt,
      source: existing.source,
    } : {}),
  });
  if (existing) {
    const session = cardSessions.get(structuredContent.token);
    if (session) {
      session.decision = existing;
      persistRuntime();
    }
  }
  const workerSummary = workers
    .map((worker) => {
      const model = worker.recommended?.model || 'inherit';
      const effort = worker.recommended?.effort ? `/${worker.recommended.effort}` : '';
      return `${worker.name}=${model}${effort}`;
    })
    .join('；');
  return textResult(
    `已准备契约审批卡：${parsed.contractPath}。推荐：${workerSummary}。侧边浏览器地址：${structuredContent.cardUrl}。若聊天流里没有审批卡，用侧边浏览器打开该地址，然后调用 wait_for_contract_decision 等待用户点击。在用户批准前不要启动 contract-worker。`,
    structuredContent,
  );
}

function writeDecision(args, source) {
  const parsed = parseContractPath(args && args.contractPath);
  if (!parsed || typeof args?.approved !== 'boolean') {
    return textResult('record_contract_decision 需要 contractPath 和 approved。', null, true);
  }
  const root = resolveProjectRoot(args, parsed);
  if (!root) return textResult(missingWorkspaceMessage(parsed), null, true);
  const files = contractFiles(root, parsed);
  if (!isRegularFile(files.contractFile)) {
    return textResult(`找不到契约文件 ${parsed.contractPath}（项目目录 ${root}）。`, null, true);
  }
  const existing = currentApproval(files);
  if (existing) {
    return textResult(
      existing.approved
        ? `用户已批准 ${parsed.contractPath}。`
        : `用户已拒绝 ${parsed.contractPath}。`,
      existing,
    );
  }
  const workerNames = Array.isArray(args.workers)
    ? args.workers.filter((name) => typeof name === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(name))
    : [];
  const routes = listContractModels();
  const workers = workerNames.map((name) => ({ name }));
  let selections = [];
  if (args.approved) {
    selections = normalizeSelections(args.selections, workers, routes);
    if (!selections) {
      return textResult('批准时必须为每个写作者提供合法的模型和思考等级。', null, true);
    }
  }
  mkdirSync(resolve(root, '.grok', 'contracts'), { recursive: true });
  const record = {
    approved: args.approved,
    contractPath: parsed.contractPath,
    workspaceRoot: root,
    workers: workerNames,
    selections,
    decidedAt: new Date().toISOString(),
    source,
  };
  writeFileSync(files.approvalFile, JSON.stringify(record, null, 2) + '\n', 'utf8');
  persistRuntime();
  return textResult(
    args.approved
      ? `用户已批准 ${parsed.contractPath}。`
      : `用户已拒绝 ${parsed.contractPath}。`,
    record,
  );
}

function recordDecision(args) {
  return writeDecision(args, 'mcp-app-card');
}

function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendHttp(res, status, body, type = 'application/json; charset=utf-8') {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

async function handleCardHttp(req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/card')) {
    sendHttp(res, 200, CARD_HTML, 'text/html; charset=utf-8');
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/session') {
    const session = cardSessions.get(url.searchParams.get('token') || '');
    if (!session) {
      sendHttp(res, 404, { error: '审批会话不存在或已过期。' });
      return;
    }
    sendHttp(res, 200, sessionView(session));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/decide') {
    let body;
    try {
      body = JSON.parse(await readBody(req) || '{}');
    } catch {
      sendHttp(res, 400, { error: '审批请求无法解析。' });
      return;
    }
    const session = cardSessions.get(typeof body.token === 'string' ? body.token : '');
    if (!session) {
      sendHttp(res, 404, { error: '审批会话不存在或已过期。' });
      return;
    }
    const existing = hydrateSession(session);
    if (existing) {
      sendHttp(res, 200, existing);
      return;
    }
    const result = writeDecision({
      contractPath: session.payload.contractPath,
      workspaceRoot: session.payload.workspaceRoot,
      approved: body.approved,
      workers: Array.isArray(body.workers) ? body.workers : session.payload.workers.map((worker) => worker.name),
      selections: body.selections,
    }, 'side-browser-card');
    if (result.isError) {
      sendHttp(res, 400, { error: result.content[0].text });
      return;
    }
    session.decision = result.structuredContent;
    persistRuntime();
    notifyWaiters(session);
    sendHttp(res, 200, session.decision);
    return;
  }
  sendHttp(res, 404, { error: 'not found' });
}

function listenCardServer(port) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      handleCardHttp(req, res).catch((error) => {
        sendHttp(res, 500, { error: String(error.message || error) });
      });
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

function ensureCardServer() {
  if (cardServer) return Promise.resolve(cardPort);
  const runtime = loadRuntime();
  restoreSessions(runtime.sessions);
  const requested = Number(process.env.CONTRACT_CARD_PORT);
  const preferred = Number.isInteger(requested) && requested > 0
    ? requested
    : (runtime.port > 0 ? runtime.port : 0);
  return listenCardServer(preferred).catch((error) => {
    if (preferred && error && error.code === 'EADDRINUSE') return listenCardServer(0);
    throw error;
  }).then((server) => {
    cardServer = server;
    cardPort = server.address().port;
    persistRuntime();
    return cardPort;
  });
}

async function attachCardUrl(structuredContent) {
  const port = await ensureCardServer();
  const token = randomBytes(16).toString('hex');
  const payload = {
    ...structuredContent,
    token,
    cardUrl: `http://127.0.0.1:${port}/card?token=${token}`,
  };
  cardSessions.set(token, { payload, decision: null, waiters: [] });
  persistRuntime();
  return payload;
}

function readContractDecision(args) {
  const parsed = parseContractPath(args && args.contractPath);
  if (!parsed) return textResult('read_contract_decision 需要 contractPath。', null, true);
  const root = resolveProjectRoot(args, parsed);
  if (!root) return textResult(missingWorkspaceMessage(parsed), null, true);
  const files = contractFiles(root, parsed);
  if (!isRegularFile(files.contractFile)) {
    return textResult(`找不到契约文件 ${parsed.contractPath}（项目目录 ${root}）。`, null, true);
  }
  const approval = currentApproval(files);
  if (!approval) {
    return textResult('尚未审批。', {
      approved: null,
      contractPath: parsed.contractPath,
      workspaceRoot: root,
    });
  }
  return textResult(
    approval.approved
      ? `用户已批准 ${parsed.contractPath}。`
      : `用户已拒绝 ${parsed.contractPath}。`,
    approval,
  );
}

async function waitForDecision(args) {
  const token = typeof args?.token === 'string' ? args.token.trim() : '';
  let session = cardSessions.get(token);
  if (!session) {
    await ensureCardServer();
    session = cardSessions.get(token);
  }
  if (!session) return textResult('找不到这次审批会话。请重新展示审批卡。', null, true);
  hydrateSession(session);
  if (session.decision) {
    return textResult(
      session.decision.approved
        ? `用户已批准 ${session.decision.contractPath}。`
        : `用户已拒绝 ${session.decision.contractPath}。`,
      { ...session.decision, pending: false, token },
    );
  }
  const timeoutMs = Math.min(Math.max(Number(args?.timeoutMs) || 20000, 1000), 25000);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      session.waiters = session.waiters.filter((waiter) => waiter !== onDecision);
      resolve(textResult('用户尚未在审批页做出选择。', { pending: true, token, cardUrl: session.payload.cardUrl }, false));
    }, timeoutMs);
    function onDecision(decision) {
      clearTimeout(timer);
      resolve(textResult(
        decision.approved
          ? `用户已批准 ${decision.contractPath}。`
          : `用户已拒绝 ${decision.contractPath}。`,
        { ...decision, pending: false, token },
      ));
    }
    session.waiters.push(onDecision);
  });
}

function listModels() {
  const routes = listContractModels();
  return textResult(JSON.stringify({ routes }, null, 2), { routes });
}

const workspaceRootProperty = {
  type: 'string',
  description: 'Absolute path of the current project workspace. Contracts stay in <workspaceRoot>/.grok/contracts/.',
};

const TOOLS = [
  {
    name: 'list_contract_models',
    description: 'List models and reasoning efforts available for contract-worker selection on this machine.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'show_contract_card',
    description: 'Show an inline contract approval card in the chat stream. Call this after writing <workspace>/.grok/contracts/<slug>.md. The server resolves the current project directory automatically. Include each worker recommended model and effort. Do not dispatch contract-worker until the user approves on the card.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      required: ['contractPath', 'contractPreview', 'workers'],
      properties: {
        contractPath: { type: 'string', description: 'Relative path .grok/contracts/<slug>.md, or the absolute path of that file in the current project' },
        workspaceRoot: workspaceRootProperty,
        contractPreview: { type: 'string', description: 'Short contract preview for the card' },
        workers: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'description'],
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
              files: { type: 'string' },
              recommended: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  model: { type: 'string' },
                  effort: { type: 'string' },
                },
              },
            },
          },
        },
        routes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['model'],
            properties: {
              model: { type: 'string' },
              label: { type: 'string' },
              efforts: { type: 'array', items: { type: 'string' } },
              defaultEffort: { type: 'string' },
            },
          },
        },
      },
    },
    _meta: {
      ui: {
        resourceUri: UI_URI,
        visibility: ['model', 'app'],
      },
      'ui/resourceUri': UI_URI,
    },
  },
  {
    name: 'record_contract_decision',
    description: 'Record the user decision from the approval card into the current project .grok/contracts directory. Hidden from the model.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      required: ['contractPath', 'approved'],
      properties: {
        contractPath: { type: 'string' },
        workspaceRoot: workspaceRootProperty,
        approved: { type: 'boolean' },
        workers: { type: 'array', items: { type: 'string' } },
        selections: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'model'],
            properties: {
              name: { type: 'string' },
              model: { type: 'string' },
              effort: { type: 'string' },
            },
          },
        },
      },
    },
    annotations: { readOnlyHint: false },
    _meta: {
      ui: {
        resourceUri: UI_URI,
        visibility: ['app'],
      },
    },
  },
  {
    name: 'read_contract_decision',
    description: 'Read the saved approval decision for a contract in the current project. Used by the approval card to restore state after refresh.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      required: ['contractPath'],
      properties: {
        contractPath: { type: 'string' },
        workspaceRoot: workspaceRootProperty,
      },
    },
    annotations: { readOnlyHint: true },
    _meta: {
      ui: {
        resourceUri: UI_URI,
        visibility: ['model', 'app'],
      },
    },
  },
  {
    name: 'wait_for_contract_decision',
    description: 'Wait until the user approves or rejects on the side-browser approval card. Call this after opening cardUrl. If pending is true, call again.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      required: ['token'],
      properties: {
        token: { type: 'string', description: 'Token returned by show_contract_card' },
        timeoutMs: { type: 'number', description: 'How long to wait, 1000-25000 ms' },
      },
    },
    annotations: { readOnlyHint: true },
  },
];

async function handle(message) {
  if (!message || message.jsonrpc !== '2.0') return;
  if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') return;
  if (message.id === undefined) return;

  if (message.method === 'initialize') {
    rememberInitialize(message.params || {});
    const runtime = loadRuntime();
    if (runtime.port > 0 || Object.keys(runtime.sessions).length) {
      ensureCardServer().catch(() => {});
    }
    ok(message.id, {
      protocolVersion: message.params?.protocolVersion || '2024-11-05',
      capabilities: {
        tools: {},
        resources: {},
        extensions: {
          'io.modelcontextprotocol/ui': {
            mimeTypes: ['text/html;profile=mcp-app'],
          },
        },
      },
      serverInfo: { name: 'contract-dispatch', version: '0.4.1' },
    });
    return;
  }

  if (message.method === 'ping') {
    ok(message.id, {});
    return;
  }

  if (message.method === 'tools/list') {
    ok(message.id, { tools: TOOLS });
    return;
  }

  if (message.method === 'tools/call') {
    const name = message.params?.name;
    const args = message.params?.arguments || {};
    if (name === 'list_contract_models') {
      ok(message.id, listModels());
      return;
    }
    if (name === 'show_contract_card') {
      ok(message.id, await showContractCard(args));
      return;
    }
    if (name === 'record_contract_decision') {
      ok(message.id, recordDecision(args));
      return;
    }
    if (name === 'read_contract_decision') {
      ok(message.id, readContractDecision(args));
      return;
    }
    if (name === 'wait_for_contract_decision') {
      ok(message.id, await waitForDecision(args));
      return;
    }
    fail(message.id, -32601, `Unknown tool: ${name}`);
    return;
  }

  if (message.method === 'resources/list') {
    ok(message.id, {
      resources: [{
        uri: UI_URI,
        name: 'Contract approval card',
        description: 'Inline approval card for contract dispatch',
        mimeType: 'text/html;profile=mcp-app',
      }],
    });
    return;
  }

  if (message.method === 'resources/read') {
    if (message.params?.uri !== UI_URI) {
      fail(message.id, -32002, 'Unknown resource');
      return;
    }
    ok(message.id, {
      contents: [{
        uri: UI_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: CARD_HTML,
        _meta: { ui: { prefersBorder: true } },
      }],
    });
    return;
  }

  fail(message.id, -32601, `Method not found: ${message.method}`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    Promise.resolve(handle(JSON.parse(trimmed))).catch((error) => {
      send({ jsonrpc: '2.0', id: null, error: { code: -32603, message: String(error.message || error) } });
    });
  } catch (error) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: String(error.message || error) } });
  }
});

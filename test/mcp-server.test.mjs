import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

const serverPath = fileURLToPath(new URL('../mcp/server.mjs', import.meta.url));
const pluginRoot = fileURLToPath(new URL('..', import.meta.url));

function startServer(options) {
  const runtime = options.runtime
    || join(tmpdir(), `contract-card-runtime-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
  const child = spawn(process.execPath, [serverPath], {
    cwd: options.cwd,
    env: { ...options.env, CONTRACT_CARD_RUNTIME: runtime },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const pending = new Map();
  let nextId = 1;
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  });
  function rpc(method, params) {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((resolve, reject) => {
      const waitMs = method === 'tools/call' && params?.name === 'wait_for_contract_decision' ? 8000 : 5000;
      const timer = setTimeout(() => reject(new Error('timeout ' + method)), waitMs);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  }
  return { child, rpc };
}

const root = mkdtempSync(join(tmpdir(), 'contract-card-'));
mkdirSync(join(root, '.grok', 'contracts'), { recursive: true });
writeFileSync(join(root, '.grok', 'contracts', 'demo.md'), '# demo\n', 'utf8');

const { child, rpc } = startServer({
  cwd: pluginRoot,
  env: { ...process.env, CONTRACT_WORKSPACE: root },
});

try {
  const initialized = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    clientInfo: { name: 'test', version: '0' },
  });
  assert.equal(initialized.result.serverInfo.name, 'contract-dispatch');
  assert.equal(initialized.result.serverInfo.version, '0.4.1');
  assert.ok(initialized.result.capabilities.extensions['io.modelcontextprotocol/ui']);

  const listed = await rpc('tools/list', {});
  const show = listed.result.tools.find((tool) => tool.name === 'show_contract_card');
  const record = listed.result.tools.find((tool) => tool.name === 'record_contract_decision');
  const models = listed.result.tools.find((tool) => tool.name === 'list_contract_models');
  const wait = listed.result.tools.find((tool) => tool.name === 'wait_for_contract_decision');
  const readDecision = listed.result.tools.find((tool) => tool.name === 'read_contract_decision');
  assert.equal(show._meta.ui.resourceUri, 'ui://contract-dispatch/approval-card');
  assert.deepEqual(record._meta.ui.visibility, ['app']);
  assert.ok(models);
  assert.ok(wait);
  assert.ok(readDecision);
  assert.equal(readDecision.annotations.readOnlyHint, true);

  const catalog = await rpc('tools/call', { name: 'list_contract_models', arguments: {} });
  assert.ok(Array.isArray(catalog.result.structuredContent.routes));
  assert.ok(catalog.result.structuredContent.routes.some((route) => route.model === 'inherit'));
  const grok = catalog.result.structuredContent.routes.find((route) => route.model === 'grok-4.7')
    || catalog.result.structuredContent.routes.find((route) => route.model !== 'inherit');
  assert.ok(grok);

  const resource = await rpc('resources/read', { uri: 'ui://contract-dispatch/approval-card' });
  assert.equal(resource.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(resource.result.contents[0].text, /同意并派发/);
  assert.match(resource.result.contents[0].text, /思考等级/);
  assert.match(resource.result.contents[0].text, /ui\/initialize/);

  const missing = await rpc('tools/call', {
    name: 'show_contract_card',
    arguments: {
      contractPath: '.grok/contracts/missing.md',
      contractPreview: 'preview',
      workers: [{ name: 'greet-js', description: '实现 greet.js', files: 'greet.js' }],
    },
  });
  assert.equal(missing.result.isError, true);

  const shown = await rpc('tools/call', {
    name: 'show_contract_card',
    arguments: {
      contractPath: '.grok/contracts/demo.md',
      workspaceRoot: root,
      contractPreview: '契约预览：greet-js 只写 greet.js。',
      workers: [{
        name: 'greet-js',
        description: '实现 greet.js',
        files: 'greet.js',
        recommended: { model: grok.model, effort: (grok.efforts && grok.efforts.includes('high') ? 'high' : '') },
      }],
    },
  });
  assert.equal(shown.result.structuredContent.contractPath, '.grok/contracts/demo.md');
  assert.equal(shown.result.structuredContent.workspaceRoot, root);
  assert.equal(shown.result.structuredContent.workers[0].name, 'greet-js');
  assert.equal(shown.result.structuredContent.workers[0].recommended.model, grok.model);
  assert.ok(shown.result.structuredContent.routes.length > 1);
  assert.match(shown.result.content[0].text, /cardUrl|侧边浏览器/);
  assert.match(shown.result.structuredContent.cardUrl, /^http:\/\/127\.0\.0\.1:\d+\/card\?token=/);
  const cardPage = await fetch(shown.result.structuredContent.cardUrl);
  assert.equal(cardPage.status, 200);
  assert.match(await cardPage.text(), /同意并派发/);
  const session = await fetch(`http://127.0.0.1:${new URL(shown.result.structuredContent.cardUrl).port}/api/session?token=${shown.result.structuredContent.token}`);
  assert.equal(session.status, 200);
  const sessionBody = await session.json();
  assert.equal(sessionBody.workers[0].name, 'greet-js');
  assert.equal(sessionBody.approved, null);

  const missingSelection = await rpc('tools/call', {
    name: 'record_contract_decision',
    arguments: {
      contractPath: '.grok/contracts/demo.md',
      approved: true,
      workers: ['greet-js'],
    },
  });
  assert.equal(missingSelection.result.isError, true);

  const pending = await rpc('tools/call', {
    name: 'wait_for_contract_decision',
    arguments: { token: shown.result.structuredContent.token, timeoutMs: 1000 },
  });
  assert.equal(pending.result.structuredContent.pending, true);

  const effort = grok.efforts && grok.efforts.includes('low') ? 'low' : '';
  const cardPort = new URL(shown.result.structuredContent.cardUrl).port;
  const httpDecision = await fetch(`http://127.0.0.1:${cardPort}/api/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: shown.result.structuredContent.token,
      approved: true,
      workers: ['greet-js'],
      selections: [{ name: 'greet-js', model: grok.model, ...(effort ? { effort } : {}) }],
    }),
  });
  assert.equal(httpDecision.status, 200);
  const decidedBody = await httpDecision.json();
  assert.equal(decidedBody.approved, true);
  assert.equal(decidedBody.selections[0].model, grok.model);
  if (effort) assert.equal(decidedBody.selections[0].slug, grok.model + '-' + effort);

  const refreshed = await fetch(`http://127.0.0.1:${cardPort}/api/session?token=${shown.result.structuredContent.token}`);
  assert.equal(refreshed.status, 200);
  const refreshedBody = await refreshed.json();
  assert.equal(refreshedBody.approved, true);
  assert.equal(refreshedBody.selections[0].name, 'greet-js');
  assert.equal(refreshedBody.workers[0].name, 'greet-js');
  assert.equal(typeof refreshedBody.workers[0], 'object');

  const replay = await fetch(`http://127.0.0.1:${cardPort}/api/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: shown.result.structuredContent.token,
      approved: false,
    }),
  });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).approved, true);

  const waited = await rpc('tools/call', {
    name: 'wait_for_contract_decision',
    arguments: { token: shown.result.structuredContent.token, timeoutMs: 1000 },
  });
  assert.equal(waited.result.structuredContent.pending, false);
  assert.equal(waited.result.structuredContent.approved, true);
  const sideSaved = JSON.parse(readFileSync(join(root, '.grok', 'contracts', 'demo.approval.json'), 'utf8'));
  assert.equal(sideSaved.source, 'side-browser-card');
  assert.equal(sideSaved.approved, true);

  const reread = await rpc('tools/call', {
    name: 'read_contract_decision',
    arguments: { contractPath: '.grok/contracts/demo.md', workspaceRoot: root },
  });
  assert.equal(reread.result.structuredContent.approved, true);

  const reshown = await rpc('tools/call', {
    name: 'show_contract_card',
    arguments: {
      contractPath: '.grok/contracts/demo.md',
      workspaceRoot: root,
      contractPreview: '契约预览：greet-js 只写 greet.js。',
      workers: [{
        name: 'greet-js',
        description: '实现 greet.js',
        files: 'greet.js',
        recommended: { model: grok.model, effort: (grok.efforts && grok.efforts.includes('high') ? 'high' : '') },
      }],
    },
  });
  assert.equal(reshown.result.structuredContent.approved, true);
  const reshownSession = await fetch(`http://127.0.0.1:${new URL(reshown.result.structuredContent.cardUrl).port}/api/session?token=${reshown.result.structuredContent.token}`);
  assert.equal((await reshownSession.json()).approved, true);

  const mcpRecord = await rpc('tools/call', {
    name: 'record_contract_decision',
    arguments: {
      contractPath: '.grok/contracts/demo.md',
      workspaceRoot: root,
      approved: false,
    },
  });
  assert.equal(mcpRecord.result.structuredContent.approved, true);

  console.log('MCP SERVER + CARD RESOURCE TESTS PASSED');
} finally {
  child.kill();
  rmSync(root, { recursive: true, force: true });
}

const project = mkdtempSync(join(tmpdir(), 'contract-project-'));
const pluginCwd = mkdtempSync(join(tmpdir(), 'contract-plugin-cwd-'));
mkdirSync(join(project, '.grok', 'contracts'), { recursive: true });
writeFileSync(join(project, '.grok', 'contracts', 'demo.md'), '# demo\n', 'utf8');

const isolated = startServer({
  cwd: pluginCwd,
  env: { ...process.env, CONTRACT_WORKSPACE: '${workspaceFolder}', VSCODE_CWD: pluginCwd },
});

try {
  await isolated.rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
    workspaceFolders: [{ uri: pathToFileURL(project).href, name: 'project' }],
  });

  const shownFromFolder = await isolated.rpc('tools/call', {
    name: 'show_contract_card',
    arguments: {
      contractPath: '.grok/contracts/demo.md',
      contractPreview: '项目目录契约',
      workers: [{ name: 'greet-js', description: '实现 greet.js', files: 'greet.js' }],
    },
  });
  assert.equal(shownFromFolder.result.isError, undefined);
  assert.equal(shownFromFolder.result.structuredContent.workspaceRoot, project);

  const decidedInProject = await isolated.rpc('tools/call', {
    name: 'record_contract_decision',
    arguments: {
      contractPath: '.grok/contracts/demo.md',
      workspaceRoot: project,
      approved: false,
    },
  });
  assert.equal(decidedInProject.result.structuredContent.approved, false);
  assert.equal(existsSync(join(project, '.grok', 'contracts', 'demo.approval.json')), true);
  assert.equal(existsSync(join(pluginCwd, '.grok', 'contracts', 'demo.approval.json')), false);

  const shownAbsolute = await isolated.rpc('tools/call', {
    name: 'show_contract_card',
    arguments: {
      contractPath: join(project, '.grok', 'contracts', 'demo.md'),
      contractPreview: '绝对路径契约',
      workers: [{ name: 'greet-js', description: '实现 greet.js', files: 'greet.js' }],
    },
  });
  assert.equal(shownAbsolute.result.structuredContent.workspaceRoot, project);

  console.log('PROJECT WORKSPACE RESOLUTION TESTS PASSED');
} finally {
  isolated.child.kill();
  rmSync(project, { recursive: true, force: true });
  rmSync(pluginCwd, { recursive: true, force: true });
}

const sessionProject = mkdtempSync(join(tmpdir(), 'contract-session-project-'));
const sessionPluginCwd = mkdtempSync(join(tmpdir(), 'contract-session-plugin-'));
const sessionsRoot = mkdtempSync(join(tmpdir(), 'contract-sessions-'));
mkdirSync(join(sessionProject, '.grok', 'contracts'), { recursive: true });
writeFileSync(join(sessionProject, '.grok', 'contracts', 'demo.md'), '# demo\n', 'utf8');
mkdirSync(join(sessionsRoot, 'session-fps'), { recursive: true });
writeFileSync(join(sessionsRoot, 'session-fps', 'meta.json'), JSON.stringify({
  sessionId: 'session-fps',
  updatedAtMs: Date.now(),
  workspacePaths: [sessionProject],
}), 'utf8');

const fromSession = startServer({
  cwd: tmpdir(),
  env: {
    ...process.env,
    CONTRACT_WORKSPACE: '${workspaceFolder}',
    CONTRACT_SESSIONS_DIR: sessionsRoot,
    CURSOR_CONVERSATION_ID: '',
  },
});

try {
  await fromSession.rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  const shownFromSession = await fromSession.rpc('tools/call', {
    name: 'show_contract_card',
    arguments: {
      contractPath: '.grok/contracts/demo.md',
      contractPreview: '会话工作区契约',
      workers: [{ name: 'greet-js', description: '实现 greet.js', files: 'greet.js' }],
    },
  });
  assert.equal(shownFromSession.result.isError, undefined);
  assert.equal(shownFromSession.result.structuredContent.workspaceRoot, sessionProject);
  console.log('SESSION WORKSPACE DISCOVERY TESTS PASSED');
} finally {
  fromSession.child.kill();
  rmSync(sessionProject, { recursive: true, force: true });
  rmSync(sessionPluginCwd, { recursive: true, force: true });
  rmSync(sessionsRoot, { recursive: true, force: true });
}

const persistRoot = mkdtempSync(join(tmpdir(), 'contract-persist-'));
const persistRuntime = join(tmpdir(), `contract-card-runtime-persist-${process.pid}.json`);
mkdirSync(join(persistRoot, '.grok', 'contracts'), { recursive: true });
writeFileSync(join(persistRoot, '.grok', 'contracts', 'demo.md'), '# demo\n', 'utf8');

const persistFirst = startServer({
  cwd: pluginRoot,
  runtime: persistRuntime,
  env: { ...process.env, CONTRACT_WORKSPACE: persistRoot },
});

let persistCardUrl = '';
let persistToken = '';
try {
  await persistFirst.rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  const shown = await persistFirst.rpc('tools/call', {
    name: 'show_contract_card',
    arguments: {
      contractPath: '.grok/contracts/demo.md',
      workspaceRoot: persistRoot,
      contractPreview: '持久化审批',
      workers: [{ name: 'greet-js', description: '实现 greet.js', files: 'greet.js', recommended: { model: 'grok-4.7', effort: 'low' } }],
    },
  });
  persistCardUrl = shown.result.structuredContent.cardUrl;
  persistToken = shown.result.structuredContent.token;
  const decided = await fetch(`http://127.0.0.1:${new URL(persistCardUrl).port}/api/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: persistToken,
      approved: true,
      workers: ['greet-js'],
      selections: [{ name: 'greet-js', model: 'grok-4.7', effort: 'low' }],
    }),
  });
  assert.equal(decided.status, 200);
  persistFirst.child.kill();
  await new Promise((resolve) => persistFirst.child.once('exit', resolve));
} catch (error) {
  persistFirst.child.kill();
  throw error;
}

const persistSecond = startServer({
  cwd: pluginRoot,
  runtime: persistRuntime,
  env: {
    ...process.env,
    CONTRACT_WORKSPACE: persistRoot,
    CONTRACT_CARD_PORT: String(new URL(persistCardUrl).port),
  },
});

try {
  await persistSecond.rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const restoredPage = await fetch(persistCardUrl);
  assert.equal(restoredPage.status, 200);
  const restoredSession = await fetch(`http://127.0.0.1:${new URL(persistCardUrl).port}/api/session?token=${persistToken}`);
  assert.equal(restoredSession.status, 200);
  const restoredBody = await restoredSession.json();
  assert.equal(restoredBody.approved, true);
  const waited = await persistSecond.rpc('tools/call', {
    name: 'wait_for_contract_decision',
    arguments: { token: persistToken, timeoutMs: 1000 },
  });
  assert.equal(waited.result.structuredContent.pending, false);
  assert.equal(waited.result.structuredContent.approved, true);
  console.log('CARD STATE PERSISTENCE TESTS PASSED');
} finally {
  persistSecond.child.kill();
  rmSync(persistRoot, { recursive: true, force: true });
  rmSync(persistRuntime, { force: true });
}

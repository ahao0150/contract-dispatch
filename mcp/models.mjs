import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const GROK_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

const FALLBACK_ROUTES = [
  { model: 'inherit', label: '跟随主会话', efforts: [], defaultEffort: '' },
  { model: 'grok-4.7', label: 'Grok 4.7', efforts: GROK_EFFORTS, defaultEffort: 'high' },
  { model: 'grok-4.6', label: 'Grok 4.6', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  { model: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
  { model: 'claude-opus-5', label: 'Claude Opus 5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  { model: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', efforts: [], defaultEffort: '' },
];

function catalogCandidates() {
  return [
    process.env.CONTRACT_MODEL_CATALOG,
    join(homedir(), '.grok', 'build-desktop', 'model-catalog.json'),
  ].filter(Boolean);
}

function effortsOf(option) {
  const param = Array.isArray(option.parameters)
    ? option.parameters.find((item) => item && item.id === 'effort')
    : null;
  if (param && Array.isArray(param.values) && param.values.length) {
    return param.values
      .map((item) => (typeof item === 'string' ? item : item && item.value))
      .filter((value) => typeof value === 'string' && value);
  }
  if (/^grok-4\./.test(option.id)) return GROK_EFFORTS.slice();
  return [];
}

function readCatalogRoutes() {
  for (const path of catalogCandidates()) {
    if (!existsSync(path)) continue;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      const accounts = raw && raw.accounts && typeof raw.accounts === 'object' ? Object.values(raw.accounts) : [];
      const options = accounts[0]?.slots?.catalog?.value?.options;
      if (!Array.isArray(options) || options.length === 0) continue;
      const routes = [{ model: 'inherit', label: '跟随主会话', efforts: [], defaultEffort: '' }];
      const seen = new Set(['inherit']);
      for (const option of options) {
        if (!option || typeof option.id !== 'string' || option.id === 'default' || seen.has(option.id)) continue;
        seen.add(option.id);
        routes.push({
          model: option.id,
          label: option.label || option.clientDisplayName || option.id,
          efforts: effortsOf(option),
          defaultEffort: (option.defaults && option.defaults.effort) || '',
        });
      }
      if (routes.length > 1) return routes;
    } catch {
      // Try the next catalog path.
    }
  }
  return FALLBACK_ROUTES.map((route) => ({ ...route, efforts: route.efforts.slice() }));
}

export function listContractModels() {
  return readCatalogRoutes();
}

export function findRoute(routes, model) {
  return routes.find((route) => route.model === model) || null;
}

export function resolveTaskModel(model, effort) {
  if (!model || model === 'inherit') return '';
  if (effort) return `${model}-${effort}`;
  return model;
}

export function normalizeRecommendation(raw, routes) {
  const fallback = routes.find((route) => route.model !== 'inherit') || routes[0];
  const model = raw && typeof raw.model === 'string' && findRoute(routes, raw.model.trim())
    ? raw.model.trim()
    : fallback.model;
  const route = findRoute(routes, model) || fallback;
  const effort = raw && typeof raw.effort === 'string' ? raw.effort.trim() : '';
  const resolvedEffort = effort && route.efforts.includes(effort)
    ? effort
    : (route.defaultEffort && route.efforts.includes(route.defaultEffort) ? route.defaultEffort : '');
  return {
    model: route.model,
    ...(resolvedEffort ? { effort: resolvedEffort } : {}),
    slug: resolveTaskModel(route.model, resolvedEffort),
  };
}

export function normalizeRoutes(raw, fallbackRoutes) {
  const source = Array.isArray(raw) && raw.length ? raw : fallbackRoutes;
  const routes = [];
  const seen = new Set();
  for (const item of source) {
    if (!item || typeof item !== 'object' || typeof item.model !== 'string') continue;
    const model = item.model.trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    const efforts = Array.isArray(item.efforts)
      ? item.efforts.filter((value) => typeof value === 'string' && value)
      : [];
    routes.push({
      model,
      label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : model,
      efforts,
      defaultEffort: typeof item.defaultEffort === 'string' ? item.defaultEffort : '',
    });
  }
  if (!seen.has('inherit')) {
    routes.unshift({ model: 'inherit', label: '跟随主会话', efforts: [], defaultEffort: '' });
  }
  return routes.length ? routes : fallbackRoutes;
}

export function normalizeSelections(raw, workers, routes) {
  if (!Array.isArray(raw) || raw.length !== workers.length) return null;
  const byName = new Map();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string') return null;
    const name = item.name.trim();
    const model = typeof item.model === 'string' ? item.model.trim() : '';
    const effort = typeof item.effort === 'string' ? item.effort.trim() : '';
    const route = findRoute(routes, model);
    if (!name || !route || byName.has(name)) return null;
    if (effort && route.efforts.length && !route.efforts.includes(effort)) return null;
    byName.set(name, {
      name,
      model: route.model,
      ...(effort ? { effort } : {}),
      slug: resolveTaskModel(route.model, effort),
    });
  }
  const selections = [];
  for (const worker of workers) {
    const selection = byName.get(worker.name);
    if (!selection) return null;
    selections.push(selection);
  }
  return selections;
}

export { EFFORT_ORDER };

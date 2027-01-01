import { settings, save, syncSettings } from './preferences.mjs';
import { createTable } from './table.mjs';
import { bindReorder } from './reorder.mjs';
import { mergeOrder, ordered, rowName } from './model.mjs';

const $ = selector => document.querySelector(selector);
const root = document.documentElement;
const panel = window.webkit?.messageHandlers?.panel;
const table = $('#subscriptions');
const dashboard = createTable(table, $('#notes'), $('#updated'));
let providers = [];
let supported = [];
let lastLoad = 0;
let loading = false;
let error = '';

const modes = document.querySelectorAll('button[data-mode]');
function setMode(mode) {
  settings.mode = root.dataset.mode = mode;
  for (const button of modes) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  dashboard.update(mode);
}
for (const button of modes) {
  button.addEventListener('click', () => {
    setMode(button.dataset.mode);
    save();
  });
}
setMode(settings.mode);

const resets = document.querySelectorAll('button[data-resets]');
function setResets(choice) {
  settings.resets = root.dataset.resets = choice;
  for (const button of resets) button.setAttribute('aria-pressed', String(button.dataset.resets === choice));
  dashboard.update(settings.mode);
}
for (const button of resets) {
  button.addEventListener('click', () => {
    setResets(button.dataset.resets);
    save();
  });
}
setResets(settings.resets);

function render() {
  if (!dragging()) dashboard.render(providers, settings.mode, error, supported);
}
const dragging = bindReorder(table, (id, target) => {
  const from = providers.findIndex(item => item.id === id);
  const to = providers.findIndex(item => item.id === target);
  if (from < 0 || to < 0 || from === to) return render();
  const [provider] = providers.splice(from, 1);
  providers.splice(to, 0, provider);
  settings.order = mergeOrder(settings.order, providers.map(item => item.id));
  save();
  render();
  $('#announcement').textContent = rowName(provider) + ' moved to position ' + (to + 1);
});

async function request(path) {
  const response = await fetch('/api/' + path, {
    cache: 'no-store',
    headers: window.tilemeterSession ? { 'X-Tilemeter-Session': window.tilemeterSession } : {},
    signal: AbortSignal.timeout(140_000),
  });
  if (!response.ok) throw new Error('Unable to load usage');
  return response.json();
}

async function refresh(provider, fresh) {
  try {
    const reading = await request('usage/' + provider.id + (fresh ? '?refresh=1' : ''));
    Object.assign(provider, { warning: null, error: null, hint: null, problem: null, source: null, plan: null }, reading);
    provider.pending = false;
  } catch {
    provider.pending = false;
    provider.status = provider.meters.length ? 'stale' : 'offline';
    provider.warning = provider.hint = provider.problem = null;
    provider.error = 'Tilemeter could not refresh. Try again.';
  }
  render();
}

async function load(fresh = false) {
  if (loading) return;
  loading = true;
  for (const provider of providers) provider.pending = true;
  const button = $('#refresh');
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    error = '';
    // Asked every time: tools can be installed or removed while Tilemeter runs.
    const list = await request('providers').catch(failure => {
      if (providers.length) return providers;
      throw failure;
    });
    const known = new Map(providers.map(item => [item.id, item]));
    providers = ordered(list, settings.order).map(item => {
      const old = known.get(item.id);
      // A new revision means another account signed in: start empty.
      return old && old.revision === item.revision ? Object.assign(old, { account: item.account })
        : { ...item, status: 'loading', meters: [], ...item.last, pending: true }; // `last`: seen by an earlier run
    });
    // Nothing installed: list what Tilemeter supports.
    supported = providers.length ? [] : await request('providers?all=1');
    render();
    await Promise.all(providers.map(provider => refresh(provider, fresh)));
    lastLoad = Date.now();
  } catch {
    for (const provider of providers) provider.pending = false;
    error = 'Tilemeter could not connect. Click refresh to try again.';
    render();
  } finally {
    loading = false;
    button.disabled = false;
    button.setAttribute('aria-busy', 'false');
  }
}

$('#refresh').addEventListener('click', () => load(true));
window.onPanelOpen = force => {
  syncSettings();
  if (force || Date.now() - lastLoad > 20_000) load(Boolean(force));
  dashboard.update(settings.mode);
};
// The Mac app says when the popover is on screen; the page stays alive while it is closed.
window.onPanelVisible = dashboard.setOpen;
panel?.postMessage({ action: 'visibility' }); // A reload can happen while open.

if (panel) {
  new ResizeObserver(entries => {
    const { width, height } = entries[0].target.getBoundingClientRect();
    if (height > 100) panel.postMessage({ width: Math.ceil(width), height: Math.ceil(height) });
  }).observe($('.app'));
}
load();
setInterval(() => { if (!document.hidden) load(); }, 60_000);
setInterval(() => { if (!document.hidden) dashboard.update(settings.mode); }, 15_000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return dashboard.pause();
  window.onPanelOpen(false);
  dashboard.resume();
});

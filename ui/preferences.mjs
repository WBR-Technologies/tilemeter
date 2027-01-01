const $ = selector => document.querySelector(selector);
const root = document.documentElement;
const panel = window.webkit?.messageHandlers?.panel;
const system = matchMedia('(prefers-color-scheme: dark)');
const gear = $('#settings');
const view = $('#preferences');
const login = $('#login');
const loginInfo = $('#login-info');
const defaultDescription = loginInfo.textContent;
const updateButton = $('#update');
const releasesURL = 'https://github.com/WBR-Technologies/tilemeter/releases/latest';

function preferences() {
  let saved = window.tilemeterPreferences;
  try { saved ??= JSON.parse(localStorage.getItem('preferences')); } catch {}
  return {
    theme: ['system', 'light', 'dark'].includes(saved?.theme) ? saved.theme : 'dark',
    mode: saved?.mode === 'left' ? 'left' : 'used',
    resets: saved?.resets === 'clock' ? 'clock' : 'left',
    order: Array.isArray(saved?.order) ? saved.order.filter(id => typeof id === 'string') : [],
  };
}
export const settings = preferences();
export function save() {
  if (panel) panel.postMessage({ preferences: settings });
  else {
    try { localStorage.setItem('preferences', JSON.stringify(settings)); } catch {}
  }
}

root.classList.toggle('material', Boolean(window.tilemeterMaterial));
const themes = document.querySelectorAll('#theme button');
const descriptions = {
  system: 'System · Follows your Mac’s appearance.',
  light: 'Light · Always use a light background.',
  dark: 'Dark · Always use a dark background.',
};

function applyTheme() {
  const theme = settings.theme === 'system' ? (system.matches ? 'dark' : 'light') : settings.theme;
  root.dataset.theme = theme;
  $('#theme').dataset.selected = settings.theme;
  $('#theme-description').textContent = descriptions[settings.theme];
  for (const button of themes) {
    button.setAttribute('aria-pressed', String(button.dataset.appearance === settings.theme));
  }
  panel?.postMessage({ theme: settings.theme });
}
for (const button of themes) {
  button.addEventListener('click', () => {
    settings.theme = button.dataset.appearance;
    applyTheme();
    save();
  });
}
system.addEventListener('change', applyTheme);
applyTheme();

// The system is the source of truth for login items. Never save a second
// copy of this switch alongside theme and row order.
window.onTilemeterSettings = ({ enabled, requiresApproval, version, error, update }) => {
  login.disabled = false;
  login.setAttribute('aria-checked', String(enabled));
  $('#approve').hidden = !requiresApproval;
  loginInfo.textContent = requiresApproval ? 'Allow Tilemeter in Login Items to finish setup.' : defaultDescription;
  $('#version').textContent = 'Version ' + version;
  if (update) {
    updateButton.disabled = !update.action;
    updateButton.dataset.action = update.action;
    updateButton.textContent = update.action === 'install' ? 'Update & Restart'
      : update.action === 'check' ? 'Check for Updates' : 'Please wait…';
    $('#update-status').textContent = update.message || 'Check for a new version.';
  }
  $('#settings-error').textContent = error || '';
};

export function syncSettings() {
  if (view.inert) return;
  if (panel) {
    panel.postMessage({ action: 'settings' });
  } else {
    updateButton.textContent = 'View Downloads';
    $('#update-status').textContent = 'Open Tilemeter on your Mac for in-app updates.';
    loginInfo.textContent = 'Open the Mac app to change this setting.';
    fetch('/api/health').then(response => response.json()).then(({ version }) => {
      $('#version').textContent = 'Version ' + version;
    }).catch(() => { $('#version').textContent = 'Version unavailable'; });
  }
}

function showSettings(open) {
  const dashboard = $('#dashboard');
  dashboard.inert = open;
  view.inert = !open;
  gear.setAttribute('aria-expanded', String(open));
  syncSettings();
  (open ? $('#done') : gear).focus({ preventScroll: true });
}

window.openTilemeterSettings = () => showSettings(true);
gear.addEventListener('click', window.openTilemeterSettings);
$('#done').addEventListener('click', () => showSettings(false));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !view.inert) {
    event.preventDefault();
    showSettings(false);
  }
});
login.addEventListener('click', () => {
  login.disabled = true;
  panel.postMessage({ action: 'login', enabled: login.getAttribute('aria-checked') !== 'true' });
});
$('#approve').addEventListener('click', () => panel.postMessage({ action: 'approveLogin' }));
updateButton.addEventListener('click', () => {
  if (!panel) return window.open(releasesURL, '_blank', 'noopener,noreferrer');
  const action = updateButton.dataset.action;
  if (action === 'check' || action === 'install') panel.postMessage({ action });
});

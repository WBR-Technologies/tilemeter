import { groupMeters, columnsFor, shownColumns, displayMeter, countdown, remembered, outdated, resetClock, rowName, retarget, valueAt } from './model.mjs';
import { settings } from './preferences.mjs';

const resetIcon = document.querySelector('#reset-icon');
const none = document.querySelector('#empty');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
// A beat after the panel opens, so the last seen value registers before it moves.
const HOLD = 250;
const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
const resetDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const problems = new Map([
  ['signed-out', 'Sign in to see usage'], ['expired', 'Sign in again'],
  ['not-installed', 'App not found'], ['loading', 'Checking usage…'],
]);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function dragHandle(provider) {
  const grip = el('button', 'grip');
  grip.title = 'Drag or use the up and down arrows to reorder';
  grip.setAttribute('aria-label', 'Move ' + rowName(provider) + ' with up and down arrows');
  const dots = el('span');
  for (let i = 0; i < 6; i++) dots.append(el('i'));
  grip.append(dots);
  return grip;
}

function icon(provider) {
  const initial = el('span', 'initial', provider.name[0]);
  if (!provider.icon) return initial;
  const image = el('img');
  image.alt = '';
  image.draggable = false;
  image.onerror = () => image.replaceWith(initial);
  image.src = '/icons/' + provider.icon;
  return image;
}

function identity(provider, subtitle) {
  const cell = el('th', 'provider');
  cell.scope = 'row';
  const label = el('div', 'identity');
  const title = provider.account || provider.name;
  const detail = subtitle || '';
  label.title = [rowName(provider), detail].filter(Boolean).join(' · ');
  label.append(el('strong', '', title), el('small', '', detail));
  cell.append(icon(provider), label);
  return cell;
}

function makeCell(meter) {
  if (!meter) {
    const blank = el('td', 'empty', '—');
    blank.setAttribute('aria-label', 'No limit reported');
    return blank;
  }
  const cell = el('td', 'meter');
  const reading = el('div', 'reading');
  // The counting number is for eyes only; screen readers get the final value.
  const value = el('b');
  value.setAttribute('aria-hidden', 'true');
  reading.append(value, el('span', 'sr-only'), el('span', 'reset'));
  const track = el('div', 'meter-track');
  track.setAttribute('aria-hidden', 'true');
  track.append(el('span', 'meter-fill'));
  cell.append(reading, track);
  return cell;
}

// Stands in for a reading on its way, with a bar only in the columns this tool usually reports.
function pendingCell(expected) {
  const cell = el('td', 'ghost');
  if (expected) cell.append(el('span', 'ghost-value'), el('div', 'meter-track'));
  return cell;
}

function paintValue(cell, meter, tween, mode, now) {
  const usedPct = tween ? valueAt(tween, now) : meter.usedPct;
  // A new block applies once the number gets there, not while the old one is still showing.
  const limited = meter.limited && usedPct === tween?.to;
  const { label, level } = displayMeter({ usedPct, limited }, mode);
  cell.className = tween && level ? 'meter ' + level : 'meter';
  cell.querySelector('b').textContent = tween ? label : '—';
  const exact = mode === 'left' ? 100 - usedPct : usedPct;
  cell.querySelector('.meter-fill').style.width = !tween ? '0%' : usedPct === tween.to ? label : exact + '%';
}

function updateCell(cell, meter, tween, mode, now) {
  const remaining = countdown(meter.resetsAt);
  const expired = !tween;
  const counting = remaining && remaining !== 'Has reset';
  paintValue(cell, meter, tween, mode, now);
  cell.querySelector('.sr-only').textContent = expired ? 'Usage pending' : displayMeter(meter, mode).label + ' ' + mode;
  const note = cell.querySelector('.reset');
  const clock = counting && settings.resets === 'clock'
    ? resetClock(meter.resetsAt, Date.now(), window.tilemeterHour12) : '';
  note.textContent = clock || remaining || (meter.usedPct === 0 ? 'Not used' : '');
  note.classList.toggle('clock', Boolean(clock));
  if (counting) {
    if (!clock) note.prepend(resetIcon.content.cloneNode(true)); // a clock time needs the room
    note.title = 'Resets ' + resetDate.format(new Date(meter.resetsAt));
    note.setAttribute('aria-label', clock ? 'Resets ' + clock : 'Resets in ' + remaining);
  } else {
    note.removeAttribute('aria-label');
    note.title = expired ? 'Refresh to check the new window' : '';
  }
}

export function createTable(table, notes, updated) {
  const cells = new Map();
  // Kept by subscription, row and column, so it survives redraws and reordering.
  const tweens = new Map();
  let extraNotes = [];
  let shown = [];
  let currentMode = 'used';
  let frame = 0;
  // Values only move, and only count as seen, while the panel is really on screen.
  // In a browser the page itself is the panel.
  const seen = new Set();
  let open = !window.webkit?.messageHandlers?.panel;
  let openedAt = -HOLD;
  const onScreen = () => open && !document.hidden;

  // Freeze where the user left off, so the next showing carries on from there.
  function pause() {
    const now = performance.now();
    for (const tween of tweens.values()) {
      tween.from = valueAt(tween, now);
      tween.start = null;
    }
  }

  function resume() {
    openedAt = performance.now();
    frame ||= requestAnimationFrame(step);
  }

  function setOpen(value) {
    if (value === open) return;
    if (!value) pause();
    open = value;
    if (value) resume();
  }

  function step(now) {
    frame = 0;
    if (!onScreen()) return;
    for (const [cell, { meter, key }] of cells) {
      seen.add(key);
      const tween = tweens.get(key);
      if (!tween || tween.from === tween.to) continue;
      tween.start ??= Math.max(now, openedAt + HOLD);
      if (reducedMotion.matches || valueAt(tween, now) === tween.to) tween.from = tween.to;
      paintValue(cell, meter, tween, currentMode, now);
      if (tween.from !== tween.to) frame ||= requestAnimationFrame(step);
    }
  }

  function update(mode) {
    currentMode = mode;
    const now = performance.now();
    for (const [cell, { meter, key, provider }] of cells) {
      const expired = outdated(meter.resetsAt, provider);
      if (!expired) {
        // A value nobody has seen is replaced, not animated from.
        const previous = seen.has(key) || onScreen() ? tweens.get(key) : undefined;
        tweens.set(key, retarget(previous, meter.usedPct, now, reducedMotion.matches));
      } else if (onScreen()) tweens.delete(key);
      if (onScreen()) seen.add(key);
      updateCell(cell, meter, expired ? undefined : tweens.get(key), mode, now);
    }
    frame ||= requestAnimationFrame(step);
    const lines = extraNotes.map(item => typeof item === 'string' ? item : noteFor(item, mode));
    // Only touched when the words change, so screen readers aren't told the same thing again.
    if (lines.join('\n') !== Array.from(notes.children, node => node.textContent).join('\n')) {
      notes.replaceChildren(...lines.map(line => el('p', '', line)));
    }
  }

  function noteFor({ name, meter }, mode) {
    const remaining = countdown(meter.resetsAt);
    const resets = !remaining || remaining === 'Has reset' ? ''
      : settings.resets === 'clock' ? 'resets ' + resetClock(meter.resetsAt, Date.now(), window.tilemeterHour12)
        : remaining === 'now' ? 'resets now' : 'resets in ' + remaining;
    return [name, meter.label, displayMeter(meter, mode).label + ' ' + mode, resets].filter(Boolean).join(' · ');
  }

  function render(providers, mode, error, supported = []) {
    const focused = document.activeElement?.closest('tbody')?.dataset.id;
    const subscriptions = [];
    cells.clear();
    extraNotes = error ? [error] : [];
    for (const provider of providers) provider.columns = columnsFor(provider);
    shown = shownColumns(providers, shown);
    const span = Math.max(1, shown.length);
    const empty = !providers.length && !error && supported.length > 0;
    // Sets the column count and the panel width. A failed load with nothing to show leaves both alone.
    if (providers.length || empty) document.documentElement.style.setProperty('--columns', span);
    if (empty && none.hidden) document.querySelector('#announcement').textContent = none.querySelector('h2').textContent;
    none.hidden = !empty;
    table.hidden = notes.hidden = empty;
    none.querySelector('ul').replaceChildren(...(empty ? supported : []).map(provider => {
      const item = el('li');
      item.append(icon(provider), el('span', '', provider.name), el('span', 'state', 'Not installed'));
      return item;
    }));
    table.tHead.hidden = !providers.length;
    [...table.tHead.rows[0].cells].slice(1).forEach((cell, index) => { cell.hidden = !shown.includes(index); });
    for (const provider of providers) {
      const { id, status, warning } = provider;
      const name = rowName(provider);
      const old = remembered(provider);
      if (warning || provider.error) {
        const since = old ? ', from ' + resetClock(provider.source.fetchedAt, Date.now(), window.tilemeterHour12) : '';
        const prefix = status === 'stale' ? 'Showing the last reading' + since + '.' : '';
        extraNotes.push([name + ' —', prefix, warning?.message || provider.error, warning?.hint || provider.hint].filter(Boolean).join(' '));
      }
      const { groups, extra } = groupMeters(provider);
      extraNotes.push(...extra.filter(meter => !(old && outdated(meter.resetsAt, provider)))
        .map(meter => ({ name, meter })));
      const body = el('tbody');
      body.dataset.id = id;
      // Marked until a fresh reading replaces them.
      body.classList.toggle('remembered', old);
      body.classList.toggle('updating', old && provider.pending);
      for (const [subtitle, meters] of groups) {
        const row = el('tr');
        row.append(identity(provider, status === 'loading' ? problems.get(status) : subtitle));
        if (status === 'loading') {
          for (const index of shown) row.append(pendingCell(provider.columns.includes(index)));
        } else if (status === 'ok' || status === 'stale') {
          for (const index of shown) {
            const meter = meters[index];
            const cell = makeCell(meter);
            if (meter) cells.set(cell, { meter, provider, key: [id, provider.revision, subtitle, index].join('/') });
            row.append(cell);
          }
        } else {
          const problem = el('td', 'problem', provider.problem ?? problems.get(status) ?? 'Unavailable');
          problem.colSpan = span;
          row.append(problem);
        }
        body.append(row);
      }
      body.rows[0].cells[0].prepend(dragHandle(provider));
      subscriptions.push(body);
    }
    table.replaceChildren(table.tHead, ...subscriptions);
    const live = new Set(Array.from(cells.values(), cell => cell.key));
    for (const key of tweens.keys()) {
      if (!live.has(key)) { tweens.delete(key); seen.delete(key); }
    }
    if (focused) subscriptions.find(body => body.dataset.id === focused)?.querySelector('.grip').focus({ preventScroll: true });
    // A remembered reading must not date the panel as fresh.
    const stamps = providers.filter(p => !remembered(p)).map(p => Date.parse(p.source?.fetchedAt)).filter(Number.isFinite);
    updated.textContent = empty ? '' : providers.some(p => remembered(p) && p.pending) ? 'Updating…'
      : stamps.length ? 'Updated ' + time.format(Math.max(...stamps))
      : providers.some(p => p.status === 'loading') ? 'Checking usage…' : 'No recent usage';
    update(mode);
  }
  return { render, update, setOpen, pause, resume };
}

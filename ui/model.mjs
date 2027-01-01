const columns = new Map([['5h', 0], ['rolling', 0], ['weekly', 1], ['monthly', 2]]);

export function groupMeters({ plan, meters }) {
  const groups = new Map();
  const extra = [];
  for (const meter of meters) {
    const name = meter.group || plan || '';
    const index = columns.get(meter.window);
    if (index === undefined || groups.get(name)?.[index]) {
      extra.push(meter);
      continue;
    }
    if (!groups.has(name)) groups.set(name, [null, null, null]);
    groups.get(name)[index] = meter;
  }
  if (!groups.size) groups.set(plan || '', [null, null, null]);
  return { groups, extra };
}

// Which limit columns a provider occupies. Without a reading it holds its last known
// (or usual) columns, so columns don't come and go while loading or after a failure.
export function columnsFor(provider) {
  const { status, meters, windows, columns: held } = provider;
  if (meters.length) {
    const groups = [...groupMeters(provider).groups.values()];
    return [0, 1, 2].filter(index => groups.some(group => group[index]));
  }
  if (status === 'signed-out' || status === 'not-installed') return [];
  return held ?? [...new Set((windows ?? [...columns.keys()]).map(window => columns.get(window)))];
}

// Columns appear at once but only leave when every reading is in, so the panel doesn't resize back and forth.
export function shownColumns(providers, previous = []) {
  const busy = providers.some(provider => provider.pending);
  return [0, 1, 2].filter(index => providers.some(provider => provider.columns.includes(index))
    || (busy && previous.includes(index)));
}

export function displayMeter(meter, mode) {
  const used = Math.round(meter.usedPct);
  const value = mode === 'left' ? 100 - used : used;
  const level = meter.limited || used > 90 ? 'full' : used >= 60 ? 'hot' : '';
  return { label: value + '%', level };
}

export const DURATION = 600;

// Where an animated percentage is right now. `start` stays null until the first frame,
// so a change that arrives while the panel is hidden still plays when it is shown.
export function valueAt({ from, to, start }, now) {
  const t = start === null ? 0 : Math.max(0, Math.min(1, (now - start) / DURATION));
  return t === 1 ? to : from + (to - from) * (1 - (1 - t) ** 3);
}

// The first reading, and reduced motion, appear at once. A new value mid-way carries on from here.
export function retarget(tween, to, now, still) {
  if (!tween || still) return { from: to, to, start: null };
  return tween.to === to ? tween : { from: valueAt(tween, now), to, start: null };
}

export function countdown(iso, now = Date.now()) {
  const ms = Date.parse(iso) - now;
  if (!Number.isFinite(ms)) return '';
  if (ms < -120000) return 'Has reset';
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return 'now';
  const d = Math.floor(minutes / 1440);
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  if (d) return d + 'd' + (h ? ' ' + h + 'h' : '');
  if (h) return h + 'h' + (m ? ' ' + m + 'm' : '');
  return m + 'm';
}

// A reading from an earlier run, shown until this one has its own.
export const remembered = ({ source }) => source?.mode === 'remembered';

// Whether a number is from before its window reset. While fresh data is on its way the last number stays, so a
// reset can ease down, but not one remembered from an earlier run.
export function outdated(resetsAt, provider, now = Date.now()) {
  if (remembered(provider)) return Date.parse(resetsAt) <= now;
  return !provider.pending && countdown(resetsAt, now) === 'Has reset';
}

// The clock time a limit resets, naming the day unless it is today.
export function resetClock(iso, now = Date.now(), hour12) {
  const reset = new Date(Date.parse(iso));
  if (!Number.isFinite(reset.valueOf())) return '';
  hour12 ??= new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12;
  const time = reset.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hourCycle: hour12 ? 'h12' : 'h23' });
  const midnight = date => new Date(date).setHours(0, 0, 0, 0);
  const days = Math.round((midnight(reset) - midnight(now)) / 86_400_000);
  if (!days) return time;
  // A weekday is only unambiguous within the coming week.
  const day = days > 0 && days < 7 ? { weekday: 'short' } : { month: 'short', day: 'numeric' };
  return reset.toLocaleDateString('en-US', day) + ' ' + time;
}

// What to call a row where there is no room for the label under its name.
export const rowName = ({ name, account }) => account ? name + ' (' + account + ')' : name;

export function ordered(items, order) {
  const ranks = new Map(order.map((id, index) => [id, index]));
  const rank = item => ranks.get(item.id) ?? order.length;
  return [...items].sort((a, b) => rank(a) - rank(b));
}

// Apply a new order of the visible rows without forgetting where hidden ones were.
export function mergeOrder(saved, visible) {
  const queue = [...visible];
  const merged = saved.map(id => visible.includes(id) ? queue.shift() : id);
  return [...merged, ...queue];
}

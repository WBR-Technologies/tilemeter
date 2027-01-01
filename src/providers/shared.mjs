import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { SourceError } from '../provider.mjs';

export const HOME = homedir();
export const MINUTE = 60_000;
export const VERSION = process.env.TILEMETER_VERSION || '1.0.0';
const USER_AGENT = 'Tilemeter/' + VERSION;

export const APP_DIRS = ['/Applications', join(HOME, 'Applications')];
// A menu bar app gets a bare PATH, so look where command-line tools are usually installed.
const BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin',
  ...['.local/bin', '.npm-global/bin', '.bun/bin', '.volta/bin'].map((dir) => join(HOME, dir))];

/** True when any trace of a tool is on this Mac: its app, its command or its data in the home folder. */
export const found = ({ apps = [], commands = [], data = [] }, exists = existsSync) => [
  ...APP_DIRS.flatMap((dir) => apps.map((app) => join(dir, app + '.app'))),
  ...BIN_DIRS.flatMap((dir) => commands.map((command) => join(dir, command))),
  ...data.map((path) => join(HOME, path)),
].some((path) => exists(path));

/** Locate an executable on PATH, in standard macOS tool directories, or in extra directories. */
export function findCommand(command, exists = existsSync, env = process.env, extraDirs = []) {
  const pathDirs = (env?.PATH ?? '').split(':').filter(Boolean);
  for (const dir of new Set([...pathDirs, ...BIN_DIRS, ...extraDirs])) {
    const path = join(dir, command);
    if (exists(path)) return path;
  }
  return null;
}

export const shortHash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 8);

/** Folders that could hold a tool's settings: one named by the environment, then `~/.tool*`. */
export async function configDirs(home, prefix, chosen) {
  const entries = await readdir(home, { withFileTypes: true }).catch(() => []);
  const siblings = entries
    .filter((entry) => entry.name.startsWith(prefix) && (entry.isDirectory() || entry.isSymbolicLink()))
    .map((entry) => join(home, entry.name))
    .sort();
  return [...new Set([...(chosen ? [chosen] : []), ...siblings])];
}

/**
 * One entry per signed-in account. `identify(place)` returns who is signed in there, or null
 * for a folder that is empty or unrelated. The first place wins when two hold the same account.
 * The usual place (`main`) also gets an entry, with no owner, when it is set up but only
 * another folder holds an account: its row must not vanish.
 */
export async function findAccounts(places, tool, identify) {
  const accounts = [];
  const seen = new Set();
  let unknown;
  // The label comes from the folder name, never from who is signed in.
  // The usual folder stays unlabeled so its row title defaults to the provider's name.
  const entry = (place, owner) => {
    const name = basename(place.dir).replace(/^\./, '');
    return {
      ...place,
      owner,
      key: place.main ? '' : shortHash(resolve(place.dir)),
      label: place.main ? null : name.replace(new RegExp(`^${tool}[-_. ]*`, 'i'), '') || name,
    };
  };
  for (const place of places) {
    const owner = await identify(place);
    if (!owner && place.main) unknown = place;
    if (!owner || seen.has(owner)) continue;
    seen.add(owner);
    accounts.push(entry(place, owner));
  }
  // Signed out, an API key or a keyring sign-in. Skipped if its folder is already listed.
  if (unknown && accounts.length && !accounts.some(({ dir }) => dir === unknown.dir)
      && [unknown.dir, unknown.file].some((path) => path && existsSync(path))) {
    accounts.unshift(entry(unknown, null));
  }
  return accounts;
}

export const readJSON = async (path) => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
};

export const exec = (file, args, options = {}) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 15_000, maxBuffer: 8 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout.trim());
      error.stdout = stdout;
      error.stderr = stderr;
      reject(error);
    });
  });

/** GET a JSON document. Network failures become a SourceError with a readable message. */
export async function getJSON(url, headers = {}, timeoutMs = 20_000) {
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.json().catch(() => null);
    return { status: response.status, ok: response.ok, body, headers: response.headers };
  } catch {
    throw new SourceError('unavailable', 'Could not reach the service. Check your connection and try again.');
  }
}

export function capitalize(word) {
  return typeof word === 'string' && word.length > 0 ? `${word[0].toUpperCase()}${word.slice(1)}` : word;
}

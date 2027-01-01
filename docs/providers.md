# Adding a subscription to Tilemeter

Each adapter implements the [Provider contract](../src/provider.mjs). It owns sign-in discovery, network calls, response parsing and service-specific naming. Only the adapter should understand the provider’s API. The server and dashboard work with percentages, windows, groups and reset times.

1. Create a module in `src/providers/` that exports a default provider. Use a stable lowercase ID with optional digits and hyphens. Put any icon in `icons/` and set `icon` to its filename. Without an icon the dashboard shows the first letter of the service name.
2. Import the module and add it to the list in [index.mjs](../src/providers/index.mjs). Its position is the default row order.
3. Add a fixture test for the parser under `tests/` and run `node --test tests/*.test.mjs`. Use sample responses without account details or secrets.

A minimal adapter with sample data looks like this.

```js
/** @satisfies {import('../provider.mjs').Provider} */
export default {
  id: 'example',
  name: 'Example',
  minIntervalMs: 60_000,
  async load() {
    return {
      plan: 'Plus',
      meters: [
        { label: 'Weekly limit', window: 'weekly', usedPct: 37, resetsAt: Date.now() + 3600000 },
      ],
    }
  },
}
```

- Return the **consumed percentage** in the range 0–100. Omit missing windows. A real zero means nothing was used. The UI computes the remaining percentage.
- Use `5h` or `rolling` for the first column, then `weekly` and `monthly`. Use `group` to create separate rows. Duplicate windows and `other` appear below the table.
- Pass an ISO timestamp or milliseconds since the Unix epoch as `resetsAt`. Omit it when unknown. Set `limited` if the service has blocked usage early.
- Keep credentials inside the adapter. Prefer a tool’s official CLI or local protocol (such as `agy usage --json` or `codex app-server`) over undocumented endpoints or direct token reads. Use `findCommand()` from `shared.mjs` to locate CLI binaries when the menu bar app runs with a bare `PATH`. Bound the duration of network calls and subprocesses. Throw a `SourceError` with a user-safe message, an optional recovery hint and optional short row text (`problem`). Use `signed-out`, `expired`, `not-installed` or `unavailable`. Sign-out and removal clear prior readings.
- The shared usage service deduplicates concurrent requests and caches readings in memory. Use `source: { mode: 'stored', fetchedAt }` and a warning when falling back to a saved reading. Provide `dispose()` if the adapter owns long-lived resources.

## Several accounts and model limits

If a tool can be signed in more than once on one Mac (separate settings folders, say), add `accounts()` and accept one of its entries in `load(account)`. The rules are in [AGENTS.md](../AGENTS.md#provider-contract).

The usual account keeps the tool's name as its row title. Extra folders use their folder label verbatim as the row title (leaving the subtitle for the plan or model group), and the usual location keeps its own row (say "Sign in to see usage") if it has been set up.

Claude Code and Codex look in `~/.claude*` and `~/.codex*`, plus `CLAUDE_CONFIG_DIR` and `CODEX_HOME` when the app can see them. An app opened from Finder does not get variables set in a shell profile.

Two Claude Code details are not documented by Anthropic, so check them first if a row looks wrong:

- the Keychain item for another folder is `Claude Code-credentials-` followed by the first 8 hex characters of the SHA-256 of the folder's path;
- a model's weekly limit arrives in the usage response's `limits` list with `kind: "weekly_scoped"`.

## Local checks

Use Node.js 24 for the unit tests. On a Mac with Xcode, run `mac-app/build.sh` and then `tests/smoke.sh`. The smoke test runs a temporary copy with sample readings and a separate preferences domain. Set `TILEMETER_SNAPSHOT` to an absolute PNG path to capture the rendered panel. The installed app and its accounts are left alone.

## Showing only installed tools

Add `installed(exists)` so the row appears only when the tool is on this Mac. Return `found()` from `shared.mjs` with the app name, command names and data folders, pass `exists` through so tests can fake the file system, and lean towards returning `true`: hiding a real subscription is worse than showing a signed-out row. Omit it to always show the row. It runs on every refresh, so keep it to file checks. List the paths that reveal the tool in `evidence` in `tests/installed.test.mjs`.

Add `windows`, the limits the service usually reports, so the dashboard can lay out its columns before the first reading arrives.

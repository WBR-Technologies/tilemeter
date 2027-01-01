# AGENTS.md

Tilemeter is a macOS menu bar app by WBR Technologies that shows usage limits for AI subscriptions. A Node server (`server.mjs`, `src/`) serves the dashboard (`index.html`, `ui/`) inside a Swift shell (`mac-app/`).

## Rules

1. **Every push to `main` publishes a GitHub release**, docs-only changes included. Work on a branch and open a PR. Never push or merge to `main` without the maintainer's explicit OK.
2. **Write for the public.** The repository and the app built from it are public. No secrets, tokens, account or personal data, or private company details in code, tests, docs, commits or PRs. Our only branding is "WBR Technologies" and "Tilemeter".
3. **Keep provider logic in `src/providers/`.** The server, core, UI and Mac app must not depend on any particular provider: no provider ids, names, API fields or special-case branches. If a provider needs something new, add it to the contract in a provider-neutral way. `src/providers/index.mjs` is the only list the app reads.
4. **Keep code clean and modular.** One provider per module (helpers may sit beside it), shared code in `src/providers/shared.mjs`, reuse before adding.
5. **Zero npm dependencies.** No `package.json` or `node_modules`. Use Node and browser built-ins.

## Provider contract

Every provider is the default export of a module in `src/providers/` and implements the `Provider` typedef in `src/provider.mjs`.

| Member | Rule |
| --- | --- |
| `id` | Unique, matches `^[a-z][a-z0-9-]*$`. Used in URLs and saved row order, so never change it. |
| `name` | Non-empty display name. |
| `icon` | Optional file in `icons/`, matches `^[a-z0-9_-]+\.(png\|svg)$`. |
| `minIntervalMs` | Integer, 0 or more. See Timing. |
| `windows` | Optional list of the `window` values the service usually reports. Holds the dashboard columns until a reading arrives; without it all columns are held. |
| `installed(exists)` | Optional, may be async. Returns `false` to hide the row when the tool is not on this Mac. Omit to always show it. See Showing a row. |
| `accounts()` | Optional, may be async. Lists the signed-in accounts when a Mac can hold several. See Accounts. |
| `load(account)` | Gets one entry from `accounts()`, or nothing for the usual sign-in. Resolves to a reading or throws `SourceError`. |
| `dispose()` | Optional, synchronous. Releases processes or other resources on shutdown. |

Put response parsing in a `parse()` method with no I/O, so tests can feed it sample data.

**Inputs.** The provider finds its own sign-ins on this Mac; the core only hands back an entry the provider listed. Credentials stay inside the provider and never appear in a reading, error message or log.

**Reading** returned by `load()`:

```js
{
  meters: [{                    // required, at least one
    window: 'weekly',           // required: '5h' | 'rolling' | 'weekly' | 'monthly' | 'other'
    usedPct: 37,                // required finite number: percent USED, not remaining
    label: 'Weekly limit',      // optional, defaults to window
    group: 'Chat',              // optional, gives a separate dashboard row
    resetsAt: 1767225600000,    // optional, ISO string or epoch milliseconds
    limited: false,             // optional, true if blocked below 100%
  }],
  plan: 'Pro',                                   // optional
  source: { mode: 'stored', fetchedAt: null },   // only for a saved reading
  warning: { message: '...', hint: '...' },      // optional, safe to show users
}
```

The core clamps `usedPct` to 0–100 and drops unknown fields. It rejects the whole reading if `meters` is empty or a meter lacks `window` or a finite `usedPct`. Omit a missing window; never report it as 0.

**Errors.** Throw `new SourceError(status, message, hint, problem)` with text that is safe to show users. The optional `problem` is a few words that replace the row's default status text, such as naming the tool that is missing.

| `status` | Use when | Last good reading |
| --- | --- | --- |
| `signed-out` | No sign-in, or the service rejects it | Cleared |
| `expired` | The sign-in needs a refresh | Kept, shown as `stale` |
| `not-installed` | The required app is absent | Cleared |
| `unavailable` | Network, rate limit, bad response, timeout | Kept, shown as `stale` |

Any other error becomes `unavailable` with a generic message. A successful read has status `ok`.

**Remembered readings.** The core keeps each row's last `plan`, `meters` and read time on this Mac, and nothing else. After a restart they show at once, marked as old, until `load()` answers. They are dropped when the row is signed out, changes `owner` or is no longer listed. Providers do nothing for this.

**Showing a row.** `installed()` runs on every refresh, so keep it to file checks. Return `found({ apps, commands, data }, exists)` from `shared.mjs`, passing `exists` through so tests can fake the file system. When in doubt show the row: hiding a real subscription is worse than showing a signed-out one. If `installed()` throws, the row is shown. When no row is shown, the dashboard lists every registered provider by `name` and `icon`.

**Accounts.** `accounts()` returns `[{ key, label, owner, ...private }]` and runs on every refresh, so keep it to file reads. Use `configDirs()` and `findAccounts()` from `shared.mjs`.

- `key` is a stable slug for the sign-in's folder, empty for the usual one. It becomes the row id `<id>-<key>`, so saved order survives.
- `label` is `null` for the usual sign-in (so its row title stays the provider's name) and becomes the row's title verbatim for any extra folder. Take it from the folder name, never from an email or account name.
- `owner` says who is signed in. When it changes, the core drops that row's readings. It never leaves the server.
- List only folders that hold a signed-in account. Empty and unrelated folders are not accounts.
- One exception, handled by `findAccounts()`: when another folder holds an account, the usual location stays listed with `owner: null` if it has been set up (signed out, API key or keyring sign-in), so its row never vanishes.
- Never switch accounts, refresh tokens or sign anyone in.

**Model limits.** A limit for one model is a meter with that model's name as its `group`, so it gets its own row. Report only what the service returns.

**Timing.**

- The dashboard polls every 60 seconds while visible, and also on manual refresh and on opening the panel if the last load is over 20 seconds old.
- `minIntervalMs` is the minimum gap after a successful read. The core answers from cache inside it, even on manual refresh. Set it to respect the service's rate limit.
- A failed result is cached for 30 seconds. Manual refresh retries at once.
- Concurrent requests share one `load()`.
- The core stops waiting after 130 seconds but cannot cancel the work, so give every network call and subprocess its own timeout (`getJSON` and `exec` in `shared.mjs` do).

## Adding a provider

1. Create `src/providers/<id>.mjs` with a default export that meets the contract.
2. Add it to `src/providers/index.mjs`. List order is the default row order.
3. Optionally add an icon to `icons/`. Without one the first letter is shown.
4. Add a parser test to `tests/adapters.test.mjs`, using made-up data. If it has `installed()`, list the paths that reveal the tool in `evidence` in `tests/installed.test.mjs`.
5. Add a sample reading to `tests/sample.mjs`, or the Mac smoke test silently skips the provider. Then update the row, cell and subscription counts and the panel height in `tests/Smoke.swift`; a stale value fails the release build.
6. Update `README.md` and `THIRD-PARTY-NOTICES.md`.

No server, core or UI change should be needed. `docs/providers.md` has an example; keep it in step with this file.

## Build and test

```sh
node --test tests/*.test.mjs   # unit tests, Node 24
node server.mjs --open         # run the dashboard with this Mac's real sign-ins
mac-app/build.sh               # Mac app, needs Xcode; downloads Node and Sparkle
tests/smoke.sh                 # after build.sh; uses sample data
```

CI runs only on pushes to `main`, so run the tests before opening a PR.

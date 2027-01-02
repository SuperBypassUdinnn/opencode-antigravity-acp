# Migration to opencode-antigravity-provider

This document describes migrating from the previous native Antigravity OAuth plugin
(`opencode-antigravity-auth`) to the ACP-only release (`opencode-antigravity-provider`).
The new release has a single inference path through Google's official `agy` binary
over the Agent Client Protocol (ACP). The native fetch interceptor, OAuth flow,
request transformation, account rotation, and `google_search` are removed.

## Install under the new package name

Add the ACP-only plugin to `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-antigravity-provider@0.1.0"]
}
```

The local package and plugin id is `opencode-antigravity-provider`; the provider id,
config filename, and commands stay unchanged (`antigravity-provider`, `antigravity.json`,
`/antigravity`, `/ag`).

For a local checkout, run `npm ci && npm run build` and replace the package name
above with the checkout's absolute path.

## Migration from the old package

The old native package is kept installable as the rollback path. Do not install both
plugins at the same time: they share the provider id `antigravity-provider` and the
`/antigravity` command surface, so installing both produces a duplicate registration.
Remove the old package before installing the new one:

```sh
npm uninstall -g opencode-antigravity-auth
npm install -g opencode-antigravity-provider@0.1.0
```

OpenCode config references the plugin by id, so updating the `plugins` array in
`opencode.json` is the only config change required. Your existing
`~/.config/opencode/antigravity.json` v2 config, if any, is read by the new plugin;
legacy native keys are reported by doctor and ignored, never silently written back.

## Stale native credentials and manual logout

When stale native credentials are detected (for example an existing
`~/.config/opencode/antigravity-accounts.json` from the old plugin), run the agy
logout commands manually to clear them before relying on the new plugin:

```sh
agy logout
```

or, to sign out of a single account home:

```sh
HOME=<profile home> agy logout --no-browser
```

The plugin never copies, exports, imports, or pools credentials. Each profile is
added only through agy's own login (`agy login`). Profile credentials stay owned by
agy and isolated under each profile's `.gemini` root; login/logout/status and
quota commands run with `HOME=<profile home>`, while ACP runtime children keep the
real `HOME` and pass `--gemini-dir <profile.home>/.gemini` with file-token storage
pinned (on agy 1.6.4 this redirects credential lookup as well as state).

## Old native-provider sessions fail as a missing provider

Sessions that were bound to the old native `google` provider fail with a missing
provider error because that provider no longer exists in this release. OpenCode
points those sessions at `antigravity-provider`; start a new conversation on the
`antigravity-provider` provider (or an `antigravity-provider/*` model) to resume. No native
session state is carried forward, and no silent fallback routes work to another
provider or profile.

## Legacy account cleanup behavior

Legacy `antigravity-accounts.json` is deleted only after a verified `0600` backup
and a valid effective v2 config. Backup files are mode `0600` inside a `0700`
`legacy-backups/` directory and are never deleted automatically. If cleanup fails
during checksum, flush, or unlink, the original file remains in place. Cleanup runs
only when explicitly triggered by startup after the config is valid; it never runs
during a plain load.

Legacy artifacts that may remain and are reported by doctor:
`antigravity-accounts.json.bak`, `antigravity-signature-cache.json`,
`antigravity-version-cache.json`, `antigravity-logs/`, and `antigravity-accounts.json`
only when cleanup left it in place.

## OpenCode auth records are untouched

The plugin does not modify OpenCode auth records or the user's real-home agy
credential files. `opencode auth login google` remains owned by OpenCode core; agy
owns its own sign-in through `agy login`. No token, account identifier, or
credential backup content is logged by the plugin.

## Named profiles: single-stage login

agy resolves its state and OAuth credentials under the directory given by
`--gemini-dir` when file-token storage is pinned (agy offers no separate
credential-path setting). Named profiles keep their credentials, conversations,
and plugin state under `<profile.home>/.gemini`; ACP runtime children derive
`--gemini-dir <profile.home>/.gemini` and keep the real user `HOME` for child
shells, while login/logout/status and quota commands run with
`HOME=<profile home>`. Existing `<profile.home>/.gemini` data needs no migration.

Consequences when upgrading an existing named profile:

- Sign in once through the dashboard (`/antigravity` -> Profiles -> Login).
  Auxiliary connections (`title`, `generate`, and fallback/override
  `compaction`) pass `--cli_dir_name aux` so they share that single primary
  login while isolating deny-all settings under
  `<profile.home>/.gemini/antigravity-cli/aux/settings.json` (no second
  `aux-home` sign-in is required). Legacy `<profile.home>/aux-home`
  directories are left untouched at runtime and removed only when deleting the
  profile with `deleteHome: true`.
- Re-running Login on an already-signed-in profile prompts to overwrite the
  existing credentials without deleting them first.
- agy conversation state from the previous layout does not migrate; the first
  turn after the sign-in starts a fresh agy session. OpenCode-side transcripts
  are unaffected.

## Rollback

Rollback is via the old npm package (`opencode-antigravity-auth`), which remains
installable. The new major release has no runtime fallback to its native path, so
after switching to `opencode-antigravity-provider` there is no dormant native path to
reactivate. Reinstalling the old package restores the previous native behavior.

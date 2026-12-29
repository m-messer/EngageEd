# ADR-016: Plugins are installed live, from signed archives in Postgres

Status: Accepted (2026-12-26). Amends ADR-015.

## Decision

A site admin installs, upgrades, disables or removes a question type plugin from the command line while EngageEd runs. Every API replica, worker and open browser picks the change up without a restart. The plugin is the shape ADR-015 froze; the bundled plugins stay in the build.

**The archive.** ADR-015's archive, with these additions:

- An optional `web.css`, for a type whose components have styles of their own. The browser loads it before the plugin's code.
- A bundle leaves out only what the host provides, which the SDK lists: `WEB_HOST_MODULES` (Vue, Vuetify's public components and the SDK's browser entries) and `SERVER_HOST_MODULES` (the SDK's server entries and `node:crypto`). It carries everything else, its own zod included. The build and the install both refuse any other import. The install's check matters most for the browser code, which the server cannot run.
- Reading an archive refuses links, folders, paths, duplicate or unexpected names, and contents over a size limit, counted while unpacking.

**The signature** covers a fixed text: a line naming the format, then one line for each file but `SIGNATURE`, in name order, with its SHA-256, size and name.

**Trust.** `PLUGIN_TRUSTED_KEYS` lists the publishers' keys the operator trusts. Each entry is a key id, a plugin id prefix and a public key, and a key signs only plugins under its prefix, so one trusted publisher cannot sign an upgrade of another's plugin. A key id is listed once: a publisher with two prefixes uses two key ids. The list is empty by default, which means nothing can be installed. There is no setting that allows an unsigned archive. The signature is checked at install and again each time a process loads the plugin, so a row changed in the database does not run.

**Storage.** Postgres holds the archives: `plugins` has a row for each plugin, with its active version and whether it is enabled, and `plugin_versions` a row for each version, with the archive's bytes. A version's row never changes, and the same version with other files is refused. Two archives hold the same files when their signed texts are equal, not their bytes, since the same files may compress differently on another machine. Old versions stay, so a page opened before an upgrade can still fetch the files it knows.

**Installing** is a command in the API's image, run beside a replica with its configuration. Before it writes anything it reads and verifies the archive, checks the manifest and the imports, imports the server code and builds a trial registry and checker facades with every plugin already installed. It refuses a bundled plugin's id, and a version whose `contentVersion` is lower than the active one's, which could not read what is stored. Upgrading, disabling and removing are refused while a question of the plugin's type is on screen in a live session. That is a guard for the admin, not a lock: a question opened in the same instant is unavailable (409), as ADR-015 has it for a type that is not installed.

**In the API and the worker.** Each process holds a snapshot of its registry and checker facades. A change is announced on Valkey (`PLUGINS_CHANGED_CHANNEL`), and since a published message can be missed, each process also compares its snapshot with the table every 30 seconds. It then builds a new snapshot and swaps it in. A request or job keeps the snapshot it started with until it ends. Services are given a registry that asks for the current snapshot, so none of them knows plugins can change. The worker reads the table again before it skips a job whose type it does not have. An installed plugin that fails to load is left out and logged by its id; a malformed bundled plugin still stops boot.

**Checker settings.** An installed plugin with a checker part takes its settings from the plugins command, `install <file>` or `configure <id>`, which replaces them all, given as `--checker KEY=value` or in a file, `--checker-file <file>`, of one `KEY=value` a line (for `configure`, `-` reads it from standard input). A secret goes in the file: an argument stays in the shell's history and in the process list. Settings are stored in plain text in Postgres, so whoever reads the database or its backups reads them; a secret that must not be there belongs in the checker's own configuration instead. They are stored with the plugin, not with a version, so an upgrade keeps them unless it is given others, and they go over its `CHECKER_<envName>_*` variables key by key. A key must be one the checker's options declare. A setting that is a URL must be `http` or `https`, and must name a host in `PLUGIN_CHECKER_HOSTS`, which is empty by default, when it names one; so must a value written as a host and a port without a scheme. A value counts as a URL when it parses as one and its scheme is one the URL parser always reads as a place or a slash follows its colon, so that `user:secret` is not one. Each process checks stored settings against its own list again whenever it loads them, and leaves the plugin out if it would refuse one. This guards against a mistaken setting and is not a control against server-side request forgery: a plugin's code is trusted and could reach any address anyway, and neither redirects nor what a host name resolves to are checked. A value may be a secret, so nothing prints or logs one, and the digest browsers see does not cover settings: a change of settings alone rebuilds each process's snapshot, announced and checked for as any other change, and gives browsers nothing to fetch. EngageEd does not start a checker's container; the operator deploys it beside the stack.

**In the browser.** A static import map in the page points each of `WEB_HOST_MODULES` at a small file of a fixed name that re-exports the app's own copy. Its content is fixed for a build of the same Vuetify, so the Content-Security-Policy names it by hash and otherwise stays `script-src 'self'`. A component's styles do not come with a module the browser imports natively, so the styles of the Vuetify components are one stylesheet, loaded before the first installed plugin and placed ahead of the app's own.

`GET /api/plugins` lists the enabled installed plugins that the answering process loaded, so it never offers a type it would refuse, and their files are at `/plugins/<id>/<version>/<hash>/<file>`, where the hash is a short one of the version's signed text: a plugin removed and installed again under the same version with other files gets other paths, so no browser uses files it cached for the earlier ones. Both are public: students never sign in, and a plugin's browser code holds no secret. Every API response carries a digest (`INSTALLED_PLUGINS_HEADER`) of what is enabled, loaded or not, so it is the same on every replica. The files stay served for a version this process left out: a page that another replica, which did load it, gave the list may still fetch them, as it may an old version's. A browser that holds another digest reads the list again before it uses the response, so it has a new type's code before it shows the type's question. A plugin whose browser code fails to load is left out, and its questions show as unavailable.

## Why

Postgres is the one store every replica and worker already reaches, and the target deployment (ADR-006) has no shared writable disk.

Refreshing on the response, rather than by a socket event, reaches every page, including those without a socket, and orders the two: the type arrives before the question that needs it.

Plugins carry their own zod because sharing it costs every student: exposed as a module of its own it cannot be tree-shaken, and in a trial with the other shared modules the first load grew from 140 KB to 168 KB compressed.

## Consequences

- Vue, Vuetify and the SDK are now an interface that plugins outside this repository are built against. A major upgrade of Vue or Vuetify, or a component leaving Vuetify, is a major version of the plugin contract.
- The page carries the whole of what a plugin may import from Vue, Vuetify's own module and the SDK, not only what the app uses, since each is one module the app and its plugins share. With nothing installed the first load grew by about 19 KB compressed, 12 KB of it Vue's; nothing under `/plugin-host/` is fetched until a plugin loads.
- Installed code runs with the API's privileges and on students' phones, as ADR-015 accepted. The lists of host modules keep a plugin to the contract; they do not confine it.
- A key taken off the trusted list stops its plugins at each process's next restart.
- For a moment after an upgrade, replicas differ. Content a new version wrote may reach a replica still on the old one, which answers 409, never 500.
- Node cannot unload a module, so each upgrade leaves the old version in memory until a restart.
- The bundled plugins' namespace, `io.github.m-messer.engageed`, stays provisional. It is to be replaced before the first deployment.

## Alternatives

- **A shared volume for archives.** Rejected: every replica would need it mounted, and the target cluster has no such disk.
- **A key that signs for any plugin.** Rejected: any trusted publisher could replace any plugin.
- **Rewriting a plugin's imports at install instead of an import map.** Rejected: the files served would no longer be the files signed.
- **Pinning a plugin's version with each question version.** Rejected: upgrading content on read (ADR-015) already keeps old questions readable, and pinning would keep every old version's code running.

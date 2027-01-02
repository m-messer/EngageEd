# Rating: a sample question type plugin

A student rates something on a scale of whole numbers, with a slider. This folder is built and installed as another publisher's plugin would be (ADR-016), so copy it to start your own. Its id, `org.example.rating`, is an example: use a reverse domain name you control.

## Layout

```
package.json           dependencies and scripts
src/plugin.ts          the manifest and the shared part, which both entries spread
src/schemas.ts         the zod schemas, which the shared part and the components use
src/server.ts          the server entry; its default export is the plugin
src/web.ts             the web entry; its default export is the plugin
src/components/        the Vue components, fetched by the web part's two loaders
tests/                 Vitest specs for the schemas and the components
```

The build reads `src/server.ts` and `src/web.ts` and nothing else by name, so the other files can be arranged as you like.

- `src/server.ts` exports, as its default, `defineServerPlugin({ ...shared, server: { toStoredContent, toStudentContent, validateAnswer } })`. It runs in the API and the worker.
- `src/web.ts` exports, as its default, `defineWebPlugin({ ...shared, web: { label, noun, emptyDraft, toDraft, toContent, loadStudentComponents, loadInstructorComponents } })`. It runs in the browser. Keep the components in the two loaders, behind `import()`, so a student's page never fetches the instructor's.

Both entries must give the same manifest, and the plugin's `type` must be its manifest's `id`. The build refuses a plugin that does not.

## Audience questions

A type can collect students' questions instead of answers. Set `audienceQuestions: true` on the shared part, and a question of the type is a Q&A slot: while it is on screen and open, students ask the instructor questions in place of answering it, and EngageEd refuses any answer to it. The flag takes only `true`; leave it out, as the rating type does, to collect answers. It arrived in contract version 1.1.0, so a plugin that sets it should require `^1.1.0` in its manifest.

## Building and signing

Archives are signed, and an operator installs a plugin only when they trust the publisher's key.

1. Make a key once: `npx engageed-plugin keygen --out keys`. It writes the private key to `keys/engageed-plugin.key`, readable by you alone, and prints the public key. Give operators the public key and the key id you sign with. Keep the private key secret and out of version control: this repository's `.gitignore` covers that file name, so check that yours does too before you add it to a repository.
2. Build: `npx engageed-plugin build . --out rating.tgz --key-id <your key id> --key-file keys/engageed-plugin.key`.

The command bundles the plugin, signs and packs it, then reads the archive back and verifies it before it writes the file, so an archive an install would refuse is never written.

## What the host provides

A bundle leaves out only what the host gives, and carries everything else, so a plugin has its own copy of zod and of any other library it imports.

- In the browser: `vue`, `vuetify`, each Vuetify component by name (`vuetify/components/VSlider`), and `@engageed/plugin-sdk`, `@engageed/plugin-sdk/web` and `@engageed/plugin-sdk/maths`.
- On the server: `@engageed/plugin-sdk`, `@engageed/plugin-sdk/server`, `@engageed/plugin-sdk/maths` and `node:crypto`.

The lists are `WEB_HOST_MODULES` and `SERVER_HOST_MODULES` in the SDK. The build refuses any other import of Node, of the rest of those packages (such as `vuetify/directives`) and of a package the plugin does not have, and names it. The install checks the imports again.

Components reach the app's own helpers, such as `RichText` and the form rules, only through the host kit (`HOST_KIT`, see `src/hostKit.ts`).

A plugin must not call `z.config()`. Recent versions of zod keep that setting on `globalThis`, so a call from a plugin would probably change the host's zod as well, and every other plugin's. We have not tested this, so treat it as a rule rather than a known failure.

Styles of your components end up in one `web.css`, which the browser loads before your code. Keep them few, and use Vuetify's components and utility classes first.

## Results on the projector

The presenter view (ADR-017) can show a question's results on the room's projector before the instructor reveals the answer. Since plugin contract 1.2.0 your `results` component may take two more props, both optional:

- `showCorrect`: absent means true. When it is false, nothing may say which answer is correct: no text, no text for screen readers only, no `aria-label` or `title`, no icon or chip, and no style that sets the correct answer apart. A type that groups what students typed must also not draw any answer no student gave, correct or not: results may hold the accepted answers as groups of no answers before anyone gives them, and leaving out only the correct ones would say which they are. A type with fixed options, such as this one, still shows every option, which students already see.
- `groupLimit`: absent means every group. When it is given, a type that groups what students typed shows at most the smaller of it and the question's own number of groups, the largest first, folds the rest into Other, and offers no field to change the number. A type with fixed options, such as this one, ignores it.

Declare `showCorrect` with a default of true (`withDefaults`, or a default in the props object), since Vue turns an absent boolean prop into false.

When your component honours both, say so with `resultsHideCorrect: true` on the web part, and require `^1.2.0` in the manifest, the first contract that has it. Any other value of the flag is refused at install. Without the flag, as here, the plugin still installs on 1.2.0, and until the answer is revealed the projector says "Results show here once the answer is revealed" in place of its results.

## Accessibility

Student views are used on phones at 360 pixels wide and must meet WCAG 2.2 AA: every control labelled, everything usable from the keyboard, a visible focus, errors announced, and nothing told by colour alone. EngageEd cannot enforce this in a plugin's components, so test it yourself.

## Tests

`npm test` runs the specs here. `vitest.config.ts` sets up Vuetify as the app does, and `tests/support/hostKit.ts` stands in for the app's host kit.

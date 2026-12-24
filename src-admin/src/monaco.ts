/**
 * Monaco, with the editor whole and the languages down to the one this tab edits.
 *
 * `monaco-editor`'s own entry point registers all eighty-odd languages and the four language
 * *services* (TypeScript, CSS, HTML, JSON); the TypeScript one alone is several megabytes, and none
 * of it is reachable from a script editor. `features/register.all` is the package's own answer to
 * that: every editor contribution, no languages. The engine's own language is then the only one
 * added -- see `registerLanguage` in `engine.ts`.
 *
 * The import paths go through the package's exports map (`monaco-editor/<path>` maps to
 * `esm/vs/<path>`), which is the only way in: a deep path of the `monaco-editor/esm/vs/...` kind
 * resolves to `esm/vs/esm/vs/...` and is not found.
 */
import 'monaco-editor/features/register.all.js';
// What the full entry point pulls in on top of `register.all`, minus the languages: the commands
// bound to keys, and the widgets the contributions above only register providers for.
import 'monaco-editor/editor/browser/coreCommands.js';
import 'monaco-editor/editor/common/standaloneStrings.js';
import 'monaco-editor/editor/contrib/caretOperations/browser/caretOperations.js';
import 'monaco-editor/editor/contrib/dropOrPasteInto/browser/copyPasteContribution.js';
import 'monaco-editor/editor/contrib/gotoError/browser/markerSelectionStatus.js';
import 'monaco-editor/editor/contrib/gotoSymbol/browser/goToCommands.js';
import 'monaco-editor/editor/contrib/semanticTokens/browser/documentSemanticTokens.js';
import 'monaco-editor/editor/contrib/suggest/browser/suggestController.js';

export * from 'monaco-editor/editor/editor.api.js';

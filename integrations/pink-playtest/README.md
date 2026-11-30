# Cocos Playtest for PinK

In the current PinK Agent chat type `/playtest <your game requirement>`. Include an iteration cap if desired. The default is six acceptance rounds. PinK uses its currently selected chat model. The tool launches Cocos CLI and keeps the planning and repair requests in the same chat.

The initial tool call stores the copied original intent and verbatim acceptance excerpts. The CLI verifies coverage, saves the generated goal and replays its assertions on each revision. PinK asks for a clarification when a required behavior is ambiguous. Installed PinK supplies prompt text to its Agent but has no supported third-party API to authenticate the raw user keystrokes. The exact copied intent appears in the initial tool result and the run report. The tool accepts edits only through the CLI's current file allowlist and source digests.

Reports and input/output artifacts are stored per job in the extension's PinK global storage. A result is successful only if the CLI confirms a successful acceptance run under the original intent and goal. Agent cancellation stops the process without undoing already-applied source changes.

## Local setup

- PinK 0.0.2.2 or an editor supporting contributed prompt files and language model tools.
- A trusted local Cocos workspace and a configured PinK SDK with a CLI supporting `playtest --request-file`.
- A supported Node.js executable. Set `cocosPlaytest.nodePath` if Node is missing from PinK’s process PATH. Set `cocosPlaytest.cliRoot` to use a specific compatible CLI checkout or SDK. `cocosPlaytest.enginePath` optionally overrides the engine.
- From this directory, create a local test VSIX with `npx --yes --package=@vscode/vsce@4.1.1 vsce package --allow-missing-repository --skip-license` and install it in PinK. Select Agent mode and use the current model. Textual scene, prefab, material, shader and code edits use the CLI source contract.

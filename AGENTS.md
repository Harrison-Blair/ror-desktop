# Repository layout

- `client/` contains the Tauri desktop app, including Rust, React, TypeScript and Vite files.
- Run desktop development and build commands from `client/`.
- `server/` will contain the server code, configuration and related resources.

# Chat agent tools

The chat panel agent uses app features only through the tool registry (`client/src/lib/chat/registry.ts`).

- When you add or change a feature, check whether the chat agent can use it.
- If a tool is useful, propose it to the user before you add it. Give the tool name, the inputs, the `read` or `write` flag, and the reason.
- Register each approved tool next to its feature, and add it to the feature's `tools` in `client/src/lib/chat/features.ts`. Add one line about the feature to the agent's system prompt: the feature's `summary` in the same file.
- Flag a tool `write` if it changes user data. Flag all other tools `read`.
- Add tests for each new tool. Test the permission gate (`client/src/lib/chat/gate.ts`) for `write` tools.

# Pull requests

- When the work has a pull request, do not report it as done until every CI check on the latest pushed commit passes.
- Wait for each pending check. Use `gh pr checks <number> --watch`.
- If a check fails, read its log. Fix the cause if your task allows it, push, and wait again. Otherwise, report the failure with the log lines.
- A skipped check is not a pass. CI skips every job on a draft pull request. Report each skipped check.
- The path filters in `.github/workflows/` start no check for some changes, such as a docs-only change. Then say in your report that no CI check ran.

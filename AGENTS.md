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

# Hidden pages

The pages in `client/src/AppShell.tsx` stay mounted in React `<Activity>`. A hidden page keeps its state. Its effects stop when it hides and run again when it shows. Chat tools can change notes, round notes and people while a page is hidden.

- When effects run again on show, do not use a kept snapshot of outside data, such as a file list, to prune paths or overwrite newer state. Reconcile only with a newly accepted read, and drop a read that an edit overtook.
- Drop the result of a read that an effect started once that effect stops. Showing the page starts a new read.
- A move function changes which note or screen a page shows, or calls an imperative ref (`useImperativeHandle`), and can run after an await. It takes a `Ticket` (`client/src/lib/hiddenSave.ts`) and does nothing if the page hid or showed since the ticket was taken: Activity detaches the ref. The handler where the user acts takes the ticket before its first await and passes it on. `showTab` returns a ticket for the page it shows. A chat tool takes a new ticket where it moves the page. No ticket is needed for a click handler that sets the screen with no await, such as PeopleMenu `setView`, or for a step that records a finished write, such as a new path, saved data or a form that closes after its save.
- Change the shown tab or Settings only through `showView` in `AppShell.tsx`. It counts each hide and show for the tickets at once.
- Do not call an imperative ref from outside a page that can be hidden. Give the page another path, such as `hiddenSave` for a pending save.
- For each new effect or handler of this kind, add a test in `client/src/App.chatTools.test.tsx` or the page's test file: hide the page while the tool or the await runs, show the page, and check what the user sees.

# Pull requests

- When the work has a pull request, do not report it as done until every CI check on the latest pushed commit passes.
- Wait for each pending check. Use `gh pr checks <number> --watch`.
- If a check fails, read its log. Fix the cause if your task allows it, push, and wait again. Otherwise, report the failure with the log lines.
- A skipped check is not a pass. CI skips every job on a draft pull request. Report each skipped check.
- The path filters in `.github/workflows/` start no check for some changes, such as a docs-only change. Then say in your report that no CI check ran.

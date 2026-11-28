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

The pages in `client/src/AppShell.tsx` stay mounted in React `<Activity>`. A hidden page keeps its state. Its effects stop when it hides and run again when it shows, over the state kept from before the hide. Chat tools can change notes and round notes while the page is hidden.

- Do not let an effect act on state kept from before a hide. Do not prune, overwrite or reset with it. For example, prune only when a new list arrives, and drop a read that an edit overtook.
- Drop an async result that an effect started before a hide, or that ends while the page is hidden. The effect starts a new read when the page shows.
- Do not reach an imperative ref (`useImperativeHandle`) from outside the page while it can be hidden. Activity detaches it. Give the page another path, such as `client/src/lib/hiddenSave.ts` for a pending save.
- For each new effect of this kind, add a test in `client/src/App.chatTools.test.tsx`: hide the page, run the chat tools, show the page, and check what the user sees.

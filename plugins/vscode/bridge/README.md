# veldr bridge

The VS Code extension veldr installs into code-server. It connects the code-server window to the veldr hub through the node's socket (`$VELDR_BRIDGE_SOCKET`), so veldr can open files at a position, diffs, Git Graph and media in the window, and the window can send its selection to the agent pane focused in veldr (**Send to Agent**), download files and folders through the browser that shows it (**Download (folders as zip)**), close the veldr pane that shows it, and give the keyboard back to that pane (**Give the Keyboard Back to veldr**).

Build: `pnpm install && pnpm run package`, which makes `veldr-bridge.vsix`; `scripts/build.sh` embeds it into the hub.

# Terminals Deck

Every VS Code window and its terminals in one list, in VS Code's side bar, where the Explorer is: on Windows and in
WSL alike, in the same order in every window.

![Terminals Deck in the side bar, listing three windows with their terminals](screenshots/side-bar.png)

- A window's row brings it forward. From WSL or Linux, its CPU, as a share of all cores, and its memory follow its
  name.
- A terminal's row shows it. Its bin, shown while the pointer is over the row, kills it, as does "Kill Terminal" in
  its right-click menu. "Rename Terminal..." in that menu asks for a name in the window you clicked in, and renames
  the terminal as VS Code's Rename does. That shows the terminal first, since VS Code renames only its active one, and
  from then on VS Code keeps the name, so a title the program in it sets no longer shows.
- A terminal running a Claude Code session gets a sparkle. If Claude left the terminal named after its shell, it shows
  the session's name instead. From WSL or Linux only, as both are read from Claude Code's session files and `/proc`.
- A terminal running Codex in the foreground on WSL or Linux gets a robot. Its name stays as you set it.
- The + at the right of a window's row, or "New Terminal" in its right-click menu, opens a terminal there, as VS
  Code's own + does. "New Window" opens an empty window of the same kind as the one you clicked in: in its WSL distro,
  or else on this computer.
- Dragging a window or a terminal onto another moves it before that one, in this list only: VS Code gives an
  extension no way to reorder its terminal tabs. The order, and which windows are collapsed, stay after VS Code
  restarts.

## Beside the terminal

The list can sit next to the terminal in the bottom panel instead: run "View: Move View" from the Command Palette,
pick "Windows", then "Terminal", and drag the line between the two to size them.

![Terminals Deck in the bottom panel, to the right of the terminal](screenshots/beside-terminal.png)

## In an editor tab, or a window of its own

"Terminals Deck: Open in Editor", in the Command Palette or as the window icon at the top of the list, opens the list
in an editor tab, where it works as it does in the side bar. VS Code moves only editors between windows, not views, so
the tab is how the list gets a window of its own: right-click the tab and pick "Move into New Window", or use
"Terminals Deck: Open in New Window", the icon next to it, which opens the tab in a new window, or shows it where it
already is. That window belongs to the VS Code window it came from, and closes with it. VS Code reopens the tab after a
reload or a restart, as it does other editors.

## Panels

Panels show, under the list, what programs of yours print: unread messages, open tasks, a build's state. Their total
shows on the Terminals Deck icon. List them in the `terminalsDeck.panels` setting:

```json
"terminalsDeck.panels": [
  { "title": "Inbox", "icon": "mail", "link": "https://mail.example.com", "command": ["/home/me/bin/unread-mail"], "every": 60 },
  { "title": "Chat", "icon": "comment-discussion", "link": "chat-app://open", "command": ["/usr/bin/node", "/home/me/bin/chat.js"] },
  { "title": "Tasks", "icon": "checklist", "command": ["/home/me/bin/my-tasks"], "every": 30, "badge": false },
  { "title": "Docs", "icon": "book", "link": "https://docs.example.com" }
]
```

- `title` is the panel's name, and `icon` its icon, by its name in
  [VS Code's icons](https://code.visualstudio.com/api/references/icons-in-labels#icon-listing) (`bell` by default).
  A click on the panel opens its `link`. A panel without a `command` is just that link.
- `command` is the program, then its arguments. It runs without a shell, in your home folder, so give the program's
  full path if VS Code doesn't find it. Each line it prints is the panel's whole content, as one line of JSON:

  ```json
  {"count": 2, "items": [{"label": "Lunch on Friday?", "description": "Ann", "link": "https://mail.example.com/#inbox/1"}]}
  ```

  `count` follows the panel's name, and goes into the icon's total; without it, the number of items counts, a group's
  items and not the group. The `items` are the rows under the panel, and a click on one opens its `link`. An item with
  `items` of its own is a group that opens and collapses, such as tasks by their status. A line's `error` shows above
  its items, so a program that keeps running can report a failure, such as a refused login. A line that isn't JSON
  shows under the panel as an error, as does the last line a program that fails writes to its errors.
- A panel with `"badge": false` keeps its count out of the icon's total, for a count that is always there, like open
  tasks.
- A program that keeps running updates its panel with each line it prints, so it can push a change as it comes. One
  that exits runs again `every` seconds later: 60 by default, 5 at least. A panel's refresh button runs it again now.
- The programs run only while the panels are shown: in the side bar, under the list, or under the list in its editor
  tab. Once they aren't, the programs stop, along with what they started, except on Windows. Each window shares its
  panels' counts with the other windows, which show the total on their icons too, as long as one window shows the
  panels, and for 2 minutes after.
- A link opens in the app that handles it, a web page in your browser, and from a WSL window, on Windows. A click opens
  only the panel's own links, never a `file:` or a `command:` link: a program may build its links from what it reads.
- Only your user settings can set it: a folder's settings can't, so a folder you open can't run a program. Every
  window reads the same list, on Windows and in WSL alike, so a program's path that exists on only one side fails on
  the other, as an error under the panel while that window shows it.

## Installing

Install it from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=frolad.terminals-deck):
search the Extensions view for "Terminals Deck", or run `code --install-extension frolad.terminals-deck`. It needs VS
Code 1.100 or newer.

The extension runs where a window's folders are, so it is installed once on each side you use: a window on Windows
runs the copy installed on Windows, and a window in WSL the copy installed in WSL. Run `code --install-extension` once
from a Windows terminal and once from a WSL terminal, or install it from the Extensions view once in a window of each
kind.

Without the Marketplace, download `terminals-deck.vsix` from the
[latest release](https://github.com/frolad/terminals-deck/releases/latest), and install it with
`code --install-extension terminals-deck.vsix`, or with "Install from VSIX..." in the Extensions view's `...` menu.

To build the `.vsix` yourself instead, with Node.js and npm:

```
git clone https://github.com/frolad/terminals-deck.git
cd terminals-deck
npm install
npm run package
```

With [Bun](https://bun.sh), `bun install` and `bun run package` do the same.

## How it works

VS Code shows an extension only its own window's terminals. So each window keeps its part of the list in a folder
every window reaches, and rewrites it every 5 seconds: `%LOCALAPPDATA%\terminals-deck` on Windows, which a window in
WSL reaches through the drives WSL mounts (`/mnt/c` by default), so windows on Windows and in WSL list each other.
Elsewhere, such as on a Mac, it is the extension's own storage, which the windows of one computer share.
`src/windows.ts` reads and arranges the list, and `src/list.ts` reads it again every second while the side bar view
or the editor tab shows it. The tab is a webview: its page, `src/webview.ts`, draws the list with
[VS Code Elements](https://vscode-elements.github.io)' tree. `src/panels.ts` runs the panels' programs, and each
window adds its panels' counts to its part of the list.

A window acts in another by opening that window's link: the one VS Code made for it, with a key the window adds,
`vscode://<publisher>.terminals-deck/<action>?windowId=<id>&key=<key>`. VS Code routes the link to the window by its
id, and brings the window forward. Any web page or program can open a link to the extension, so a link without the
window's key does nothing. The key is random and new each time the window starts, and only the shared folder and the
report URL get it. The actions are `focus`, `terminal?pid=<its shell>`, `killTerminal?pid=<its shell>`,
`renameTerminal?pid=<its shell>&name=<new name>` and `newTerminal`. VS Code decodes a link's query once before the
extension reads it, so a value is encoded twice in the link. A new action is a new entry in `actions` in
`src/extension.ts`. VS Code gives an extension no way to read the view's size, so each window keeps its own.

## Connecting another app

Set `terminalsDeck.reportUrl` in your user settings, and every window posts its report there every 5 seconds, as JSON:

```json
{
  "link": "vscode://<publisher>.terminals-deck/?windowId=2&key=3f9c…",
  "folders": ["file:///home/me/code/lab"],
  "workspace": false,
  "terminals": [356249, 334900],
  "extensionHost": 552332
}
```

`link` reaches the window, and the app acts in it with the actions above, keeping the link's query as it is, since it
holds the window's key. `folders` are the window's folders, as
URIs. `workspace` says whether the window has a workspace file open. `terminals` are its terminals' shells, by
process id. `extensionHost` is the process the extension runs in, from Linux only, for an app that adds its CPU and
memory to the terminals'. The setting is empty by default, and nothing is sent then. Only your user settings can set
it: a folder's own settings can't, so a folder you open can't have the reports sent elsewhere.

## Limits

- A window in WSL that can't run Windows' programs, or whose `cmd.exe` doesn't answer within 5 seconds, lists only the
  windows in WSL.
- CPU, memory and the Claude Code and Codex session icons depend on `/proc`, so a window on Windows or a Mac shows none of them.
- A window connected over SSH or to a container runs the extension on that machine, so it lists only the windows
  there.
- On Windows, a panel's program runs without a shell, so a script runs through its interpreter, such as
  `["powershell", "-File", "C:\\Users\\me\\unread.ps1"]`.

## Developing

`bun test` runs the tests, against temporary folders.

Install it once, from this folder, then replace the installed copy with a link to this folder, so VS Code runs what
is built here. From a WSL terminal:

```
bun install
bun run package
code --install-extension terminals-deck.vsix
rm -rf ~/.vscode-server/extensions/frolad.terminals-deck-0.0.4
ln -s "$PWD" ~/.vscode-server/extensions/frolad.terminals-deck-0.0.4
```

The folder's name is the extension's id and the version VS Code installed, which it keeps in
`~/.vscode-server/extensions/extensions.json`. After a change, `bun run build`, then "Developer: Reload Window" in
each window: VS Code loads an extension only when a window starts. A change to `package.json` takes a second reload:
VS Code starts the window from the manifest it cached, and sees the new one only after.

The extension runs where the window's folders are (`extensionKind: workspace`), so a WSL window runs it in WSL, and a
window on Windows needs it installed on Windows too, from a Windows terminal: `code --install-extension` with the
`.vsix`'s path, again after each change.

# Contributing

Bug reports, ideas and pull requests are welcome. For anything large, please open an issue first.

## Set up

```bash
npm install
npm start
```

To run two copies on one computer, give the second its own folder and port:

```bash
npm start -- --data-dir=/tmp/second --port=2426
```

Then add `127.0.0.1:2426` under **Settings → Network** in the first copy.

## Before a pull request

```bash
npm run typecheck
npm test
```

Please add a test for anything you fix or add. On Linux without a screen, use `xvfb-run npm test`.

## Where things are

| Folder | Contents |
| --- | --- |
| `src/core` | Protocol, encryption, networking and history. Runs without any interface. |
| `src/main` | The desktop shell: window, tray, notifications and file dialogs. |
| `src/renderer` | The interface, in React. |
| `test` | Tests, including two copies of the app talking to each other. |

[docs/design.md](docs/design.md) explains the main ideas.

## Releases

Set the version in `package.json`, add `docs/releases/v<version>.md`, and run the **Release** workflow from the Actions page. It builds the installers, then creates the tag and the release.

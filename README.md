<img src="build/icon.png" alt="" width="96">

# MesLAN

Chat and share files with everyone on your local network. No server, no account and no internet needed.

MesLAN speaks the IP Messenger protocol, so it also works with people who use IP Messenger and similar apps. It has been tested with IP Messenger 5.9.4 and iptux 0.8.4.

> **Beta.** MesLAN works, but it is new. Please [report](https://github.com/srija-reddy-singireddy/MesLAN/issues) anything that goes wrong.

![A chat in MesLAN with a picture and a file](docs/chat-light.png)

## Features

- **Finds people by itself.** Everyone on the same network appears in the list.
- **One-to-one and group chats**, with delivery and read receipts.
- **Encrypted messages and files.** You get a warning when someone's app does not support encryption, or when their security key changes.
- **Files and whole folders**, by drag and drop. Nothing is ever overwritten.
- **Paste screenshots** straight into a chat.
- **Search** across every conversation. History stays on your computer.
- **Light and dark themes** on Windows, macOS and Linux.

<details>
<summary>Dark theme</summary>

![A group chat in the dark theme](docs/chat-dark.png)

</details>

## Install

Download the file for your computer from [Releases](https://github.com/srija-reddy-singireddy/MesLAN/releases):

| Computer | File |
| --- | --- |
| Windows | `.exe` |
| Mac with Apple silicon | `mac-arm64.dmg` |
| Mac with Intel | `mac-x64.dmg` |
| Linux | `.AppImage` or `.deb` |

The installers are not signed yet, so your computer will warn you:

- **Windows:** choose **More info**, then **Run anyway**. When the firewall asks, allow **private networks**.
- **macOS:** open the app once, then go to **System Settings → Privacy & Security** and choose **Open Anyway**. Allow access to the local network when asked.

## Good to know

- MesLAN and IP Messenger use the same port (2425), so only one of them can run on a computer at a time.
- If nobody appears, check that your firewall allows MesLAN, that you are not on a guest network, and that your VPN is off. You can also add an IP address in Settings.
- Group chats need MesLAN. People using other apps receive group messages as ordinary messages.
- Encryption hides what you say, not that you are talking: names and online status are visible on the network. Chats saved on your computer are not encrypted. [More about security](docs/design.md#security)

## Run it from source

You need [Node.js](https://nodejs.org) 22 or newer.

```bash
npm install
npm start
```

See [CONTRIBUTING.md](CONTRIBUTING.md) to work on the code, and [docs/design.md](docs/design.md) for how it is built.

## Credits

MesLAN uses the [IP Messenger](https://ipmsg.org) protocol, created by Hiroaki Shirouzu. It is an independent project and is not affiliated with or endorsed by its author.

## Licence

[MIT](LICENSE)

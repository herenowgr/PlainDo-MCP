<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/plaindo-mcp-dark.svg">
    <img alt="PlainDo MCP" src="assets/readme/plaindo-mcp-light.svg" width="176" height="35">
  </picture>
</h1>

<p align="center">
  <strong>Ask your AI assistant what to do next. It answers from your own lists and calendar.</strong>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#what-you-can-ask">What you can ask</a> ·
  <a href="#connect-a-calendar">Calendar</a> ·
  <a href="#privacy">Privacy</a> ·
  <a href="docs/documentation.md">Documentation</a> ·
  <a href="https://plaindo.eu/mcp">Website</a>
</p>

> **You:** I'm at home. What's next for the kitchen renovation?
>
> **Assistant:** Choose tiles. It's ready to do at home.

PlainDo-MCP connects an assistant such as Claude, ChatGPT or Codex to your [GTD.txt](https://github.com/herenowgr/GTD.txt) lists and your calendar. It runs on your computer, reads the folder you choose, and uses the same rules as the [PlainDo app](https://github.com/herenowgr/PlainDo). You can use it with or without the app.

When you add an Inbox item or edit a calendar event, review the proposed change in the approval form. Declining skips that change. Checklist toggles follow your assistant client's approval policy.

**This is a beta.** Start with the [sample lists](https://plaindo.eu/gtdtxt-example-collection.zip), not with your real ones.

## What you can ask

| When you want to | Say |
| --- | --- |
| **Start your day** | "What does my day look like?" |
| **Use a free moment** | "What can I do in 15 minutes?" |
| **Capture an idea** | "Add 'Call the plumber' to my Inbox." |
| **Clear your Inbox** | "What's still in my Inbox?" |
| **Understand a delay** | "What has to happen before I can rehearse my presentation?" |
| **Check your projects** | "Which projects have no next action?" |
| **Plan a meeting** | "Am I free on Thursday afternoon?" |
| **Review your week** | "Continue my Weekly Review. Show me the next unfinished step." |

## What it supports

- **Lists:** read, search and filter all nine GTD.txt lists, by project, context, time or energy.
- **Changes:** capture, edit, move, complete, cancel, archive, restore and delete.
- **Ticklers** move to Inbox on approval. If moving one would change its title, the assistant tells you which line to edit.
- **Next Actions:** what is available now, and why the rest waits.
- **Notes and checklists:** read, create and update them, and work through a guided Weekly Review.
- **Calendar:** see events, check when you are free, and create or edit events, including repeating ones.
- **Tasks and events:** turn one into the other.
- **Undo** for the latest supported change.
- **Your lists on a WebDAV server,** as an alternative to a local folder.

## Install

Choose the assistant you use. Every file is on the [**Releases**](https://github.com/herenowgr/PlainDo-MCP/releases) page.

### Claude Desktop

Download `plaindo-mcp-….mcpb` for Windows or `plaindo-mcp-linux.mcpb` for Linux.

1. Download the file.
2. In Claude Desktop, open **Settings → Desktop app → Extensions → Manage → Advanced settings → Install Extension…** and choose the file.
3. Choose the folder with your lists. It is the folder that contains `inbox.txt`.
4. Ask: *What's still in my Inbox?*

### ChatGPT Desktop

You need `plaindo-mcp.exe`, on Windows.

1. Download it and put it in a folder where it can stay.
2. In ChatGPT, open **Settings → MCP servers → Add server**, choose **STDIO** and name it `plaindo`.
3. Enter the full path of the file as the command. Add two arguments: `--folder` and the path of your lists.
4. Save, select **Restart**, and ask: *What's still in my Inbox?*

### Codex CLI or Claude Code

Download `plaindo-mcp.exe` for Windows. For Linux, download `plaindo-mcp-linux-x64.tar.gz` or `plaindo-mcp-linux-arm64.tar.gz` and extract it. Open a terminal in the folder that has the program, and put your own path in place of the example.

**Codex, Windows PowerShell**

```powershell
codex mcp add plaindo -- "$PWD\plaindo-mcp.exe" --folder "C:\path\to\collection"
```

**Codex, Linux**

```sh
codex mcp add plaindo -- "$PWD/plaindo-mcp" --folder "/path/to/collection"
```

**Claude Code, Windows PowerShell**

```powershell
claude mcp add --transport stdio --scope user plaindo -- "$PWD\plaindo-mcp.exe" --folder "C:\path\to\collection"
```

**Claude Code, Linux**

```sh
claude mcp add --transport stdio --scope user plaindo -- "$PWD/plaindo-mcp" --folder "/path/to/collection"
```

Start a new chat and ask: *What's still in my Inbox?*

### If it does not start

Check that the program can read your lists:

```powershell
.\plaindo-mcp.exe check --folder "C:\path\to\collection"
```

The Windows executable is unsigned, so Windows may show a warning. You can compare it with `SHA256SUMS.txt` in the same release.

### Update or uninstall

- **Update:** replace the program or the extension with the new one and restart your assistant. Your lists and settings stay.
- **Uninstall:** remove `plaindo` from the settings of your assistant, or run `codex mcp remove plaindo` or `claude mcp remove --scope user plaindo`. Then delete the program. Your lists are not touched.

If you saved a calendar password, remove the account in calendar settings before you uninstall.

## Connect a calendar

1. Ask: *Open calendar settings.* A page opens in your browser, on your own computer.
2. Enter the CalDAV address, your username and your password or app password.
3. Choose **Test connection**, select your calendars and save.

Type your password only on that page, never in the chat. **Force read-only** lets the assistant see a calendar but not change it.

Direct sign-in for Google Calendar and Outlook is not available.

## Privacy

- **The server runs on your computer.** It has no account and no cloud service.
- **Your assistant sees the answers.** The tasks and events it asks for may be sent to its AI provider, such as Anthropic or OpenAI. This is how the assistant can talk about them.
- **Passwords** go only to the local settings page. If you choose to remember one, it is kept in the password store of your system.

## Technical details

- **Protocol:** a local MCP server over `stdio`, built with the MCP TypeScript SDK v2.
- **Systems:** Windows x64, and Linux x64 and ARM64 with glibc. The standalone programs include Node.js.
- **Rules and sync:** [PlainDo Core v0.1.15](https://github.com/herenowgr/PlainDo-core/releases/tag/v0.1.15), the same libraries as the app.
- **Write checks:** approval forms apply to the version shown. Checklist toggles use the revision the client read. Supported interrupted writes can be resumed.
- **WebDAV lists:** ask *Open MCP settings* and choose **Collection**. See [Collection settings](docs/documentation.md#collection-settings).

The [documentation](docs/documentation.md) describes every tool, its inputs and its errors, and how to recover an [interrupted transfer](docs/documentation.md#account-availability-and-write-errors).

### Build from source

Use Node.js 26.15.1.

```sh
npm ci
npm test
node dist/server.js check --folder "/path/to/collection"
```

To connect this build to an assistant, use `node` as the command and give the full path of `dist/server.js` as the first argument, before `--folder`. `npm run pack:mcpb` builds the Claude Desktop extension and `npm run pack:exe` builds the program.

## License

[MIT](LICENSE). You can use, change and share it in personal, educational and commercial work. Keep the copyright and license notices when you share it. Each package includes the notices of the libraries it contains.

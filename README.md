# throughline-console

A Claude Code mod (plugin) that shows your [Throughline](https://eduardocruz.com) pending-work queue in a pane beside the transcript. It lists a project's conversations, lets you open one to see its action items sorted into lanes, and can hand triage and summaries to the current session with one button press.

It is a single hooks module, `hooks/register.tsx`. There is no build step, no runtime dependencies and no server of its own.

## What it shows

**Conversation list** (`/throughline`): the project's 20 most recent conversations, one row each:

```
#123 * 4  11-27  Subject of the conversation
```

- `#123` is a button. Pressing it opens that conversation.
- `*` means the conversation is untriaged.
- The number is its count of open action items, or `-` when there are none.
- Then the date of the last message and the subject.

**Conversation focus** (`/throughline 123` or press an id): the conversation's subject and summary, then its action items in four lanes: DOING, TO DO, BACKLOG and DONE. Each row shows the item's ref, its priority (HIGH, MED or LOW) and its title. A blocked item keeps its lane and gets a red `!` after its ref. The lane comes from the `stage` field the server computes, so the pane groups work the same way the Throughline board does.

Buttons in the focus view:

- **← conversations** goes back to the list.
- **triage** or **re-triage** asks the current session to run the `triage` skill on the conversation's Throughline page. Re-triage appends goals to the existing ones, so the label warns you.
- **summarize** appears only when the conversation has no summary. It asks the session to read the thread, write a summary and store it through the Throughline MCP.

The two prompt buttons submit text to your session, which runs once the session is idle. A line under the buttons confirms the press. If the session refuses the prompt, the pane says why.

## Install locally

Requirements: a Claude Code build that supports mods, and the Throughline MCP server connected under the name `throughline`.

1. Clone this repository:

   ```bash
   git clone https://github.com/eduardocruz/throughline-console.git
   ```

2. Start Claude Code with the folder as a plugin directory:

   ```bash
   claude --plugin-dir /path/to/throughline-console
   ```

   Claude Code hot-reloads plugin directories, so edits to `hooks/register.tsx` take effect without restarting. To load it in every session, add the path to `CLAUDE_CODE_PLUGIN_DIRS`.

3. Check the manifest and module without starting a session:

   ```bash
   claude plugin validate /path/to/throughline-console
   ```

For editor type-checking, `tsconfig.json` includes `.claude/types`, which the engine writes into the plugin folder once it has loaded the mod. After one load, `tsc -p .` works.

## Install from the marketplace

The repository is also a one-plugin marketplace, so you can install it without cloning. Type this at a Claude Code prompt, in the terminal or in the desktop app's Code tab:

```
/plugin install throughline-console --marketplace eduardocruz/throughline-console
```

Answer `y` to add the marketplace, then pick a scope. After a later update, run `/reload-plugins`.

## Claude Code desktop app

The mod runs in the Code tab of the desktop app (mods work there from Claude Code v2.1.286; check with `/status`). It draws the same pane, with these differences:

- The pane can be minimized to a small widget. There the mod draws a glance instead of the list: the project, how many conversations are untriaged and how many items are open, plus the first two untriaged subjects. Expand the pane for the full view.
- The focus view ends with an "open in Throughline" link to the conversation's page.
- It does not load in WSL sessions, or in SSH sessions unless the mod is installed on the remote machine.
- The Throughline MCP server must be connected to the session under the name `throughline`, as in the terminal.

## Use

| Command | Result |
| --- | --- |
| `/throughline` | Open the pane on the selected project's conversation list |
| `/throughline <project>` | Switch to another project by slug, then show its list |
| `/throughline <id>` | Focus one conversation of the selected project |

The selected project is remembered across sessions in the mod's store. With no argument and nothing stored yet, the server picks the default project for your account. If you name a slug you cannot access, the pane shows the server's own error, which lists the slugs you can use.

## How it connects to Throughline

The pane reads Throughline through the **Throughline MCP server**. The mod calls it through `$.mcp.call('throughline', ...)`, so the server has to be connected in your Claude Code session under exactly that name. The MCP server is part of the control plane in [`twentysix`](https://github.com/eduardocruz/twentysix), served from `eduardocruz.com`.

Tools it calls:

- `list-conversations` with `limit: 20` for the list.
- `get-action-items` with `conversation_id` and `brief: true` for a conversation's items. If that read is too big for the client, it retries with `status: 'pending'` and the pane says "open items only".

Whenever a project slug is selected it is passed as `project`. The server scopes every call to one project and returns only what your account may see.

The summarize button asks the session to store a summary through the Throughline MCP, and the triage button asks it to use the `triage` skill from the CEO OS repo. Those two run in your session, not in the pane, so they need that skill and the matching MCP tool available there. The mod itself only reads.

Links to a conversation's page use `https://eduardocruz.com/eduardocruz/customers/{customer}/conversations/{id}`.

## State

The mod keeps the selected project, each project's last list and focus, the last error and the last button note in `$.store`, keyed by project slug. The store is shared by every session on the machine and survives hot reloads. Nothing is written to Throughline by the module itself.

## Layout

```
.claude-plugin/plugin.json   manifest (name, version, description)
hooks/hooks.json             points at the module
hooks/register.tsx           the whole mod: command, MCP reads, pane
tests/pane.test.tsx          pane tests (`claude plugin test .`)
.claude-plugin/marketplace.json   makes the repo installable with /plugin install
tsconfig.json                type-check config
```

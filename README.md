# codex-ipc.vim

`codex-ipc.vim` provides Codex TUI IDE context from Vim/Neovim through denops.

> [!WARNING]
> This plugins is **not officially supported** by the Codex team. Use it at your own risk.

## Requirements

- Vim or Neovim
- [denops.vim](https://github.com/vim-denops/denops.vim)
- Deno

## Usage

Install this plugin and `denops.vim` with your plugin manager. When denops loads the plugin, it
starts the Codex IPC server automatically.

Then enable IDE context in Codex TUI:

```text
/ide
```

The plugin exposes these commands:

```vim
:CodexIpcStart
:CodexIpcStop
:CodexIpcRestart
:CodexIpcStatus
```

## IPC endpoint

Unix:

```text
${TMPDIR:-/tmp}/codex-ipc/ipc-${uid}.sock
```

Windows:

```text
\\.\pipe\codex-ipc
```

The response includes the active file, current selection, selected text when visual mode is active,
and files visible in Vim/Neovim tab pages.

## License

This plugin is licensed under the MIT License. See [LICENSE](./LICENSE) for more details.

## Notice

This plugin's logic is based on original Codex CLI.
The original code is licensed under the Apache License 2.0. See [here](https://github.com/openai/codex/blob/main/LICENSE) for more details.

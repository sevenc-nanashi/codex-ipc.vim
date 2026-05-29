if exists('g:loaded_codex_ipc')
  finish
endif
let g:loaded_codex_ipc = 1

function! s:notify_error(error) abort
  echohl ErrorMsg
  echomsg string(a:error)
  echohl None
endfunction

function! s:echo_status(status) abort
  echomsg a:status
endfunction

command! CodexIpcStart call denops#request_async('codex_ipc', 'start', [], { _ -> v:null }, { e -> s:notify_error(e) })
command! CodexIpcStop call denops#request_async('codex_ipc', 'stop', [], { _ -> v:null }, { e -> s:notify_error(e) })
command! CodexIpcRestart call denops#request_async('codex_ipc', 'restart', [], { _ -> v:null }, { e -> s:notify_error(e) })
command! CodexIpcStatus call denops#request_async('codex_ipc', 'status', [], { v -> s:echo_status(v) }, { e -> s:notify_error(e) })

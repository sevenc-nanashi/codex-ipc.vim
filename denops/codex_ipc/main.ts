import type { Denops } from "jsr:@denops/std@^7.0.0";
import * as path from "jsr:@std/path@^1.0.0";
import * as v from "jsr:@valibot/valibot@^1.1.0";
import { Buffer } from "node:buffer";
import * as net from "node:net";

const MAX_FRAME_BYTES = 256 * 1024 * 1024;
const CLIENT_ID = "codex-ipc.vim";
const WINDOWS_PIPE = "\\\\.\\pipe\\codex-ipc";

const BaseMessageSchema = v.object({
  type: v.string(),
});

const RequestMessageSchema = v.object({
  type: v.literal("request"),
  requestId: v.string(),
  method: v.string(),
  params: v.optional(v.object({
    workspaceRoot: v.optional(v.unknown()),
  })),
});

type RequestMessage = v.InferOutput<typeof RequestMessageSchema>;

type Position = {
  line: number;
  character: number;
};

type Range = {
  start: Position;
  end: Position;
};

type FileDescriptor = {
  label: string;
  path: string;
  fsPath?: string;
};

type ActiveFileContext = FileDescriptor & {
  selection: Range;
  activeSelectionContent: string;
  selections: Range[];
};

type IdeContext = {
  activeFile: ActiveFileContext | null;
  openTabs: FileDescriptor[];
};

type ServerState = {
  abortController?: AbortController;
  listener?: Deno.Listener;
  pipeServer?: net.Server;
  endpoint?: string;
  lastEditorContext?: ActiveFileContext;
};

type AsyncReader = {
  read(buffer: Uint8Array): Promise<number | null>;
};

type AsyncWriter = {
  write(buffer: Uint8Array): Promise<number>;
};

const state: ServerState = {};

export async function main(denops: Denops): Promise<void> {
  denops.dispatcher = {
    async start(): Promise<string> {
      await startServer(denops);
      return statusText();
    },
    async stop(): Promise<string> {
      await stopServer();
      return statusText();
    },
    async restart(): Promise<string> {
      await stopServer();
      await startServer(denops);
      return statusText();
    },
    status(): string {
      return statusText();
    },
    async updateSnapshot(): Promise<void> {
      await updateLastEditorContext(denops, false);
    },
    async updateSnapshotFromSelection(): Promise<void> {
      await updateLastEditorContext(denops, true);
    },
  };

  await setupAutocmds(denops);
  await updateLastEditorContext(denops, false);

  try {
    await startServer(denops);
  } catch (error) {
    await denops.cmd("echohl ErrorMsg | echomsg msg | echohl None", {
      msg: `codex-ipc.vim: ${errorMessage(error)}`,
    });
  }
}

async function startServer(denops: Denops): Promise<void> {
  if (state.abortController !== undefined) {
    return;
  }

  state.abortController = new AbortController();

  if (Deno.build.os === "windows") {
    await startWindowsPipeServer(denops);
    return;
  }

  await startUnixSocketServer(denops);
}

async function stopServer(): Promise<void> {
  state.abortController?.abort();
  state.abortController = undefined;

  state.listener?.close();
  state.listener = undefined;

  if (state.pipeServer !== undefined) {
    await new Promise<void>((resolve) => {
      const server = state.pipeServer;
      if (server === undefined) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
    state.pipeServer = undefined;
  }

  if (Deno.build.os !== "windows" && state.endpoint !== undefined) {
    try {
      await Deno.remove(state.endpoint);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }
  }

  state.endpoint = undefined;
}

async function startUnixSocketServer(denops: Denops): Promise<void> {
  const endpoint = await unixEndpoint();
  await prepareUnixSocket(endpoint);

  const listener = Deno.listen({ transport: "unix", path: endpoint });
  state.listener = listener;
  state.endpoint = endpoint;

  acceptUnixConnections(denops, listener, state.abortController!.signal);
}

function startWindowsPipeServer(denops: Denops): Promise<void> {
  const server = net.createServer((socket) => {
    handleNodeSocket(denops, socket).catch((error) => {
      socket.destroy(error instanceof Error ? error : new Error(errorMessage(error)));
    });
  });

  state.pipeServer = server;
  state.endpoint = WINDOWS_PIPE;

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(WINDOWS_PIPE, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

async function unixEndpoint(): Promise<string> {
  const uid = Deno.uid();
  if (uid === null) {
    throw new Error("Deno.uid() returned null on a Unix platform");
  }

  const tmpDir = Deno.env.get("TMPDIR");
  const baseDir = tmpDir === undefined ? "/tmp" : tmpDir;
  return path.join(baseDir, "codex-ipc", `ipc-${uid}.sock`);
}

async function prepareUnixSocket(endpoint: string): Promise<void> {
  const parent = path.dirname(endpoint);
  await Deno.mkdir(parent, { mode: 0o700, recursive: true });
  await Deno.chmod(parent, 0o700);

  try {
    await Deno.remove(endpoint);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }
}

async function acceptUnixConnections(
  denops: Denops,
  listener: Deno.Listener,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    let conn: Deno.Conn;
    try {
      conn = await listener.accept();
    } catch (error) {
      if (signal.aborted || error instanceof Deno.errors.BadResource) {
        return;
      }
      throw error;
    }

    handleDenoConn(denops, conn).catch(() => {
      try {
        conn.close();
      } catch {
        // The connection may already be closed by the peer.
      }
    });
  }
}

async function handleDenoConn(denops: Denops, conn: Deno.Conn): Promise<void> {
  try {
    const frame = await readDenoFrame(conn);
    const response = await handleMessage(denops, frame);
    if (response !== undefined) {
      await writeDenoFrame(conn, response);
    }
  } finally {
    conn.close();
  }
}

async function handleNodeSocket(denops: Denops, socket: net.Socket): Promise<void> {
  const frame = await readNodeFrame(socket);
  const response = await handleMessage(denops, frame);
  if (response !== undefined) {
    socket.write(Buffer.from(encodeFrame(response)));
  }
  socket.end();
}

async function handleMessage(denops: Denops, payload: Uint8Array): Promise<unknown | undefined> {
  const decoded = new TextDecoder().decode(payload);
  const message = JSON.parse(decoded) as unknown;
  const base = v.safeParse(BaseMessageSchema, message);

  if (!base.success) {
    return undefined;
  }

  if (base.output.type !== "request") {
    return undefined;
  }

  const request = v.safeParse(RequestMessageSchema, message);
  if (!request.success) {
    return undefined;
  }

  if (request.output.method !== "ide-context") {
    return {
      type: "response",
      requestId: request.output.requestId,
      resultType: "error",
      error: "no-handler-for-request",
    };
  }

  const workspaceRoot = workspaceRootFromRequest(request.output);
  const ideContext = await collectIdeContext(denops, workspaceRoot);

  return {
    type: "response",
    requestId: request.output.requestId,
    resultType: "success",
    method: "ide-context",
    handledByClientId: CLIENT_ID,
    result: {
      ideContext,
    },
  };
}

function workspaceRootFromRequest(request: RequestMessage): string {
  const workspaceRoot = request.params?.workspaceRoot;
  if (typeof workspaceRoot !== "string") {
    throw new Error("ide-context request is missing params.workspaceRoot");
  }
  if (!path.isAbsolute(workspaceRoot)) {
    throw new Error("ide-context params.workspaceRoot must be an absolute path");
  }
  return workspaceRoot;
}

async function collectIdeContext(denops: Denops, workspaceRoot: string): Promise<IdeContext> {
  return {
    activeFile: await collectActiveFileForRequest(denops, workspaceRoot),
    openTabs: await collectOpenTabs(denops, workspaceRoot),
  };
}

async function collectActiveFileForRequest(
  denops: Denops,
  workspaceRoot: string,
): Promise<IdeContext["activeFile"]> {
  if (await isTerminalBuffer(denops)) {
    return activeFileForWorkspace(state.lastEditorContext, workspaceRoot);
  }

  const activeFile = await collectActiveFile(denops, workspaceRoot);
  if (activeFile !== null) {
    state.lastEditorContext = activeFile;
  }
  return activeFile;
}

async function collectActiveFile(
  denops: Denops,
  workspaceRoot: string,
): Promise<IdeContext["activeFile"]> {
  if (await isTerminalBuffer(denops)) {
    return null;
  }

  const fsPath = await callString(denops, "expand", "%:p");
  if (fsPath.length === 0) {
    return null;
  }

  const label = await callString(denops, "fnamemodify", fsPath, ":t");
  if (label.length === 0) {
    return null;
  }

  const mode = await callString(denops, "mode");
  const selection = await currentSelectionRange(denops, mode);
  const activeSelectionContent = await selectedText(denops, mode, selection);

  return {
    label,
    path: relativeOrAbsolute(workspaceRoot, fsPath),
    fsPath,
    selection,
    activeSelectionContent,
    selections: [],
  };
}

async function setupAutocmds(denops: Denops): Promise<void> {
  await denops.cmd("augroup codex_ipc_vim");
  await denops.cmd("autocmd!");

  for (const event of ["BufEnter", "CursorMoved", "CursorMovedI"]) {
    await defineAutocmd(denops, event, "updateSnapshot");
  }
  for (const event of ["BufLeave", "WinLeave"]) {
    await defineAutocmd(denops, event, "updateSnapshotFromSelection");
  }

  await denops.cmd("augroup END");
}

async function defineAutocmd(
  denops: Denops,
  event: string,
  method: "updateSnapshot" | "updateSnapshotFromSelection",
): Promise<void> {
  const exists = await callNumber(denops, "exists", `##${event}`);
  if (exists === 0) {
    return;
  }

  await denops.cmd(
    `autocmd ${event} * call denops#request_async('codex_ipc', '${method}', [], { _ -> v:null }, { _ -> v:null })`,
  );
}

async function updateLastEditorContext(
  denops: Denops,
  preferLastVisualSelection: boolean,
): Promise<void> {
  if (await isTerminalBuffer(denops)) {
    return;
  }

  const context = await collectActiveFile(denops, "/");
  if (context === null) {
    return;
  }
  const mode = await callString(denops, "mode");
  if (preferLastVisualSelection && isVisualMode(mode)) {
    context.selection = await lastVisualSelectionRange(denops);
    context.activeSelectionContent = await selectedTextByRange(denops, context.selection);
  }
  state.lastEditorContext = context;
}

function activeFileForWorkspace(
  activeFile: ActiveFileContext | undefined,
  workspaceRoot: string,
): ActiveFileContext | null {
  if (activeFile === undefined) {
    return null;
  }

  const fsPath = activeFile.fsPath;
  if (fsPath === undefined) {
    throw new Error("active file snapshot is missing fsPath");
  }

  return {
    ...activeFile,
    path: relativeOrAbsolute(workspaceRoot, fsPath),
  };
}

async function isTerminalBuffer(denops: Denops): Promise<boolean> {
  const buftype = await callString(denops, "getbufvar", "", "&buftype");
  return buftype === "terminal";
}

async function collectOpenTabs(denops: Denops, workspaceRoot: string): Promise<FileDescriptor[]> {
  const tabCount = await callNumber(denops, "tabpagenr", "$");
  const seen = new Set<string>();
  const files: FileDescriptor[] = [];

  for (let tab = 1; tab <= tabCount; tab++) {
    const bufnrs = await callNumberArray(denops, "tabpagebuflist", tab);
    for (const bufnr of bufnrs) {
      const rawName = await callString(denops, "bufname", bufnr);
      if (rawName.length === 0) {
        continue;
      }

      const fsPath = await callString(denops, "fnamemodify", rawName, ":p");
      if (fsPath.length === 0 || seen.has(fsPath)) {
        continue;
      }

      const label = await callString(denops, "fnamemodify", fsPath, ":t");
      if (label.length === 0) {
        continue;
      }

      seen.add(fsPath);
      files.push({
        label,
        path: relativeOrAbsolute(workspaceRoot, fsPath),
        fsPath,
      });
    }
  }

  return files;
}

async function currentSelectionRange(denops: Denops, mode: string): Promise<Range> {
  if (!isVisualMode(mode)) {
    const line = await callNumber(denops, "line", ".");
    const column = await callNumber(denops, "col", ".");
    const position = toPosition(line, column);
    return { start: position, end: position };
  }

  const cursor = await getPosition(denops, ".");
  const visual = await getPosition(denops, "v");
  return normalizeRange({ start: visual, end: cursor });
}

async function lastVisualSelectionRange(denops: Denops): Promise<Range> {
  return normalizeRange({
    start: await getPosition(denops, "'<"),
    end: await getPosition(denops, "'>"),
  });
}

async function selectedText(denops: Denops, mode: string, selection: Range): Promise<string> {
  if (!isVisualMode(mode)) {
    return "";
  }

  return await selectedTextByRange(denops, selection);
}

async function selectedTextByRange(denops: Denops, selection: Range): Promise<string> {
  const startLine = selection.start.line + 1;
  const endLine = selection.end.line + 1;
  const lines = await callStringArray(denops, "getline", startLine, endLine);
  if (lines.length === 0) {
    return "";
  }

  if (lines.length === 1) {
    const line = lines[0];
    if (line === undefined) {
      throw new Error("getline() returned an empty first line");
    }
    return line.slice(selection.start.character, selection.end.character);
  }

  const first = lines[0];
  const last = lines[lines.length - 1];
  if (first === undefined || last === undefined) {
    throw new Error("getline() returned an invalid line list");
  }

  const middle = lines.slice(1, -1);
  return [
    first.slice(selection.start.character),
    ...middle,
    last.slice(0, selection.end.character),
  ].join("\n");
}

async function getPosition(denops: Denops, expr: string): Promise<Position> {
  const raw = await denops.call("getpos", expr);
  if (!Array.isArray(raw) || raw.length < 3) {
    throw new Error(`getpos(${expr}) returned an invalid value`);
  }

  const line = raw[1];
  const column = raw[2];
  if (typeof line !== "number" || typeof column !== "number") {
    throw new Error(`getpos(${expr}) returned a non-number position`);
  }

  return toPosition(line, column);
}

function toPosition(line: number, column: number): Position {
  return {
    line: Math.max(0, line - 1),
    character: Math.max(0, column - 1),
  };
}

function normalizeRange(range: Range): Range {
  const { start, end } = range;
  if (start.line < end.line) {
    return range;
  }
  if (start.line === end.line && start.character <= end.character) {
    return range;
  }
  return { start: end, end: start };
}

function isVisualMode(mode: string): boolean {
  return mode === "v" || mode === "V" || mode === "\x16";
}

function relativeOrAbsolute(workspaceRoot: string, fsPath: string): string {
  const relative = path.relative(workspaceRoot, fsPath);
  if (relative.length === 0) {
    return ".";
  }
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return fsPath;
  }
  return relative;
}

async function callString(
  denops: Denops,
  name: string,
  ...args: unknown[]
): Promise<string> {
  const value = await denops.call(name, ...args);
  if (typeof value !== "string") {
    throw new Error(`${name}() returned a non-string value`);
  }
  return value;
}

async function callNumber(
  denops: Denops,
  name: string,
  ...args: unknown[]
): Promise<number> {
  const value = await denops.call(name, ...args);
  if (typeof value !== "number") {
    throw new Error(`${name}() returned a non-number value`);
  }
  return value;
}

async function callNumberArray(
  denops: Denops,
  name: string,
  ...args: unknown[]
): Promise<number[]> {
  const value = await denops.call(name, ...args);
  if (!Array.isArray(value) || !value.every((item) => typeof item === "number")) {
    throw new Error(`${name}() returned a non-number array value`);
  }
  return value;
}

async function callStringArray(
  denops: Denops,
  name: string,
  ...args: unknown[]
): Promise<string[]> {
  const value = await denops.call(name, ...args);
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`${name}() returned a non-string array value`);
  }
  return value;
}

async function readDenoFrame(conn: AsyncReader): Promise<Uint8Array> {
  const header = await readDenoExactly(conn, 4);
  const length = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(
    0,
    true,
  );
  if (length > MAX_FRAME_BYTES) {
    throw new Error(`IPC frame is too large: ${length} bytes`);
  }
  return await readDenoExactly(conn, length);
}

async function readDenoExactly(reader: AsyncReader, length: number): Promise<Uint8Array> {
  const buffer = new Uint8Array(length);
  let offset = 0;

  while (offset < length) {
    const read = await reader.read(buffer.subarray(offset));
    if (read === null) {
      throw new Error("IPC connection closed before a complete frame was read");
    }
    offset += read;
  }

  return buffer;
}

async function writeDenoFrame(conn: AsyncWriter, message: unknown): Promise<void> {
  await conn.write(encodeFrame(message));
}

function encodeFrame(message: unknown): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(message));
  const frame = new Uint8Array(4 + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, true);
  frame.set(payload, 4);
  return frame;
}

function readNodeFrame(socket: net.Socket): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let expectedLength: number | undefined;

    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onEnd);
    };

    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    const onEnd = () => {
      cleanup();
      reject(new Error("IPC pipe closed before a complete frame was read"));
    };

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);

      if (expectedLength === undefined && buffer.byteLength >= 4) {
        expectedLength = buffer.readUInt32LE(0);
        if (expectedLength > MAX_FRAME_BYTES) {
          cleanup();
          reject(new Error(`IPC frame is too large: ${expectedLength} bytes`));
          return;
        }
      }

      if (expectedLength !== undefined && buffer.byteLength >= 4 + expectedLength) {
        const payload = buffer.subarray(4, 4 + expectedLength);
        cleanup();
        resolve(new Uint8Array(payload));
      }
    };

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("end", onEnd);
  });
}

function statusText(): string {
  if (state.abortController === undefined || state.endpoint === undefined) {
    return "codex-ipc.vim: stopped";
  }
  return `codex-ipc.vim: listening on ${state.endpoint}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export const __internal = {
  encodeFrame,
  handleMessage,
};

import type { Denops } from "jsr:@denops/std@^7.0.0";
import { assertEquals } from "jsr:@std/assert@^1.0.0";
import { __internal } from "./main.ts";

Deno.test("encodeFrame writes a little-endian length prefix", () => {
  const frame = __internal.encodeFrame({ ok: true });
  const length = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0, true);

  assertEquals(length, frame.byteLength - 4);
  assertEquals(new TextDecoder().decode(frame.subarray(4)), '{"ok":true}');
});

Deno.test("handleMessage returns no-handler-for-request for unknown methods", async () => {
  const request = {
    type: "request",
    requestId: "request-1",
    method: "unknown",
    params: {
      workspaceRoot: Deno.cwd(),
    },
  };

  const response = await __internal.handleMessage(
    {} as unknown as Denops,
    new TextEncoder().encode(JSON.stringify(request)),
  );

  assertEquals(response, {
    type: "response",
    requestId: "request-1",
    resultType: "error",
    error: "no-handler-for-request",
  });
});

Deno.test("handleMessage ignores non-request messages", async () => {
  const response = await __internal.handleMessage(
    {} as unknown as Denops,
    new TextEncoder().encode(JSON.stringify({ type: "broadcast" })),
  );

  assertEquals(response, undefined);
});

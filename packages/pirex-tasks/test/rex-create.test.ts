import { execFile } from "node:child_process";
import { beforeEach, expect, it, vi } from "vitest";
import { createRexBlock } from "../lib/rex.ts";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));

const execute = vi.mocked(execFile);
const timeout = Object.assign(new Error("timed out"), {
  stderr: "Error: context deadline exceeded",
});
const supported = {
  input_schema: { properties: { idempotency_key: { type: "string" } } },
};
const request = { label: "test" };

function respond(error: Error | null, value?: object): void {
  execute.mockImplementationOnce((_command, _args, _options, callback) => {
    const done = callback as
      | ((error: Error | null, output: { stdout: string; stderr: string }) => void)
      | undefined;
    done?.(error, { stdout: value ? JSON.stringify(value) : "", stderr: "" });
    return {} as ReturnType<typeof execFile>;
  });
}

beforeEach(() => execute.mockReset());

it.each(["session.new_block", "session.new_layer"] as const)(
  "reuses the exact %s request once after a timeout",
  async (method) => {
    respond(timeout);
    respond(null, supported);
    respond(null, { block_id: "block:test" });
    await expect(createRexBlock("session:test", method, request, "test-key")).resolves.toEqual({
      block_id: "block:test",
    });
    expect(execute.mock.calls).toHaveLength(3);
    expect(execute.mock.calls[0][1]).toEqual(execute.mock.calls[2][1]);
    expect(execute.mock.calls[0][1]).toContain('{"label":"test","idempotency_key":"test-key"}');
  },
);

it("does not retry a timed-out request if idempotency support is unconfirmed", async () => {
  respond(timeout);
  respond(null, { input_schema: { properties: {} } });
  await expect(
    createRexBlock("session:test", "session.new_block", request, "test-key"),
  ).rejects.toBe(timeout);
  expect(execute.mock.calls).toHaveLength(2);
});

it("does not retry a rejection or retry a timeout twice", async () => {
  const rejection = new Error("invalid session");
  respond(rejection);
  await expect(
    createRexBlock("session:test", "session.new_block", request, "test-key"),
  ).rejects.toBe(rejection);
  expect(execute.mock.calls).toHaveLength(1);

  execute.mockClear();
  respond(timeout);
  respond(null, supported);
  respond(timeout);
  await expect(
    createRexBlock("session:test", "session.new_block", request, "test-key"),
  ).rejects.toBe(timeout);
  expect(execute.mock.calls).toHaveLength(3);
});

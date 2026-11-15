import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv-provider.js";
import { toolSpecs } from "../src/tools/specs.mjs";
import { draftDefinitions } from "../src/tools/qq-drafts.mjs";

test("native MCP accepts CLI summaries across draft actions without weakening business validation", async (t) => {
  const tools = toolSpecs(["qq_draft"]);
  const original = structuredClone(tools);
  const calls = [];
  const ref = {
    draftId: "11111111-1111-4111-8111-111111111111",
    expectedVersion: 1,
  };
  const reviewToken = "a".repeat(64);
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer synthetic-mcp-token");
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/catalog") return res.end(JSON.stringify({ tools }));
    if (req.url === "/lease") return res.end(JSON.stringify({ alive: true }));
    assert.equal(req.url, "/call");
    let body = "";
    for await (const chunk of req) body += chunk;
    const call = JSON.parse(body);
    calls.push(call);
    const parsed = draftDefinitions.qq_draft[1].safeParse(call.arguments);
    const result =
      parsed.success && call.arguments.action === "prepare"
        ? {
            draft: { draftId: ref.draftId, version: ref.expectedVersion },
            preparation: { state: "ready", token: reviewToken },
          }
        : { action: call.arguments.action, confirmed: parsed.success };
    res.end(
      JSON.stringify({
        ...(parsed.success ? {} : { isError: true }),
        content: [
          {
            type: "text",
            text: parsed.success
              ? JSON.stringify(result)
              : "INVALID_TOOL_ARGUMENTS",
          },
        ],
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new Client({ name: "synthetic-acp", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      fileURLToPath(
        new URL("../src/backends/antigravity-mcp.mjs", import.meta.url),
      ),
    ],
    env: {
      ...process.env,
      QQ_AGY_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
      QQ_AGY_TOKEN: "synthetic-mcp-token",
    },
    stderr: "pipe",
  });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  await client.connect(transport);
  const listed = await client.listTools();
  const inputSchema = listed.tools[0].inputSchema;
  const validate = new AjvJsonSchemaValidator().getValidator(inputSchema);
  const rootProperties = inputSchema.properties || {};
  assert.deepEqual(rootProperties.action?.enum, [
    "list",
    "read",
    "revise",
    "discard",
    "prepare",
    "continue",
  ]);
  assert.deepEqual(inputSchema.required, ["action"]);
  assert.equal(inputSchema.oneOf.length, 6);
  for (const key of ["action", "draftId", "expectedVersion", "inputReview"]) {
    assert.ok(
      Object.hasOwn(rootProperties, key),
      `catalog root properties [${Object.keys(rootProperties).join(", ")}] must advertise ${key} to clients that only inspect the root schema`,
    );
  }
  const rootOnlyArguments = (input) =>
    Object.fromEntries(
      Object.entries(input).filter(([key]) =>
        Object.hasOwn(rootProperties, key),
      ),
    );
  const inputs = [
    { action: "list" },
    { action: "read", draftId: ref.draftId },
    {
      action: "revise",
      ...ref,
      position: 0,
      input: { text: "synthetic reply" },
    },
    { action: "discard", ...ref },
    { action: "prepare", ...ref },
  ];
  let prepared;
  for (const input of inputs) {
    assert.equal(validate(input).valid, true);
    assert.equal(draftDefinitions.qq_draft[1].safeParse(input).success, true);
    const args = rootOnlyArguments({
      ...input,
      toolSummary: "Handle this saved draft",
    });
    assert.deepEqual(args, {
      ...input,
      toolSummary: "Handle this saved draft",
    });
    assert.equal(validate(args).valid, true, input.action);
    const result = await client.callTool({ name: "qq_draft", arguments: args });
    assert.notEqual(result.isError, true);
    assert.deepEqual(calls.at(-1), { name: "qq_draft", arguments: input });
    if (input.action === "prepare")
      prepared = JSON.parse(result.content[0].text);
  }
  assert.equal(prepared.preparation.state, "ready");
  assert.equal(prepared.preparation.token, reviewToken);
  const continuation = {
    action: "continue",
    draftId: prepared.draft.draftId,
    expectedVersion: prepared.draft.version,
    inputReview: {
      token: prepared.preparation.token,
      decision: "continue",
    },
  };
  const continuationArgs = rootOnlyArguments({
    ...continuation,
    toolSummary: "Continue the reviewed draft",
  });
  assert.deepEqual(continuationArgs, {
    ...continuation,
    toolSummary: "Continue the reviewed draft",
  });
  assert.equal(validate(continuationArgs).valid, true, "continue");
  const continued = await client.callTool({
    name: "qq_draft",
    arguments: continuationArgs,
  });
  assert.notEqual(continued.isError, true);
  assert.deepEqual(calls.at(-1), {
    name: "qq_draft",
    arguments: continuation,
  });
  for (const args of [
    { ...continuation, unexpected: true, toolSummary: "synthetic" },
    { ...continuation, expectedVersion: "1", toolSummary: "synthetic" },
    { ...continuation, expectedVersion: 0, toolSummary: "synthetic" },
    { ...continuation, action: "send", toolSummary: "synthetic" },
    { action: "list", draftId: ref.draftId, toolSummary: "synthetic" },
    { action: "read", ...ref, toolSummary: "synthetic" },
    {
      action: "prepare",
      ...ref,
      inputReview: continuation.inputReview,
      toolSummary: "synthetic",
    },
    {
      action: "continue",
      ...continuation,
      position: 0,
      toolSummary: "synthetic",
    },
    {
      ...continuation,
      inputReview: { ...continuation.inputReview, toolSummary: "nested" },
      toolSummary: "synthetic",
    },
    {
      ...inputs[2],
      input: { text: "synthetic", toolSummary: "nested" },
      toolSummary: "synthetic",
    },
  ]) {
    assert.equal(validate(args).valid, false);
    const { toolSummary: _summary, ...bridgeArgs } = args;
    assert.equal(
      draftDefinitions.qq_draft[1].safeParse(bridgeArgs).success,
      false,
    );
    const result = await client.callTool({ name: "qq_draft", arguments: args });
    assert.equal(result.isError, true);
    assert.equal(Object.hasOwn(calls.at(-1).arguments, "toolSummary"), false);
  }
  assert.equal(validate({ action: "list", toolSummary: 123 }).valid, false);
  const legacy = await client.callTool({
    name: "qq_draft",
    arguments: { action: "list" },
  });
  assert.notEqual(legacy.isError, true);
  assert.deepEqual(calls.at(-1).arguments, { action: "list" });
  assert.deepEqual(tools, original);
});

test("the bridge MCP helper exits after losing its lease even when stdin remains open", async (t) => {
  let leases = 0;
  const ready = Promise.withResolvers();
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer synthetic-lease-token");
    if (req.url === "/lease") {
      leases++;
      if (leases >= 2) ready.resolve();
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ alive: true }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(
        new URL("../src/backends/antigravity-mcp.mjs", import.meta.url),
      ),
    ],
    {
      env: {
        ...process.env,
        QQ_AGY_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
        QQ_AGY_TOKEN: "synthetic-lease-token",
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let diagnostic = "";
  child.stderr.on("data", (data) => {
    diagnostic += data;
  });
  t.after(() => {
    child.kill();
    server.closeAllConnections();
    server.close();
  });
  const deadline = new Promise((_, reject) => {
    const timer = setTimeout(
      () => reject(Error("MCP_LEASE_TEST_TIMEOUT")),
      15000,
    );
    timer.unref();
  });
  await Promise.race([ready.promise, deadline]);
  assert.equal(child.exitCode, null, diagnostic);
  assert.equal(child.stdin.destroyed, false);
  const exited = once(child, "exit");
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  const [code] = await Promise.race([exited, deadline]);
  assert.equal(code, 0, diagnostic);
  assert(leases >= 2);
});

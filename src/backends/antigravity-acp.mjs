// @ts-check
import { execFileSync } from "node:child_process";
import path from "node:path";
import crossSpawn from "cross-spawn";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MAX_VIDEO_DETAIL_FRAMES } from "../video/policy.mjs";

const LIMIT = 128 * 1024 * 1024;
const DIAGNOSTIC_LIMIT = 8192;

/** @param {any} content */
function hasResponseContent(content) {
  if (content?.type === "text")
    return typeof content.text === "string" && content.text.trim().length > 0;
  if (content?.type === "image" || content?.type === "audio")
    return typeof content.data === "string" && content.data.length > 0;
  if (content?.type === "resource_link")
    return typeof content.uri === "string" && content.uri.trim().length > 0;
  if (content?.type === "resource")
    return (
      (typeof content.resource?.text === "string" &&
        content.resource.text.trim().length > 0) ||
      (typeof content.resource?.blob === "string" &&
        content.resource.blob.length > 0)
    );
  return false;
}

/** @param {string} text */
function isLocationRefusal(text) {
  // Only the standalone native refusal is an error. Ordinary discussion or
  // quoted diagnostics in an assistant response must remain valid prose.
  return /^(?:Error:\s*)?(?:agent executor error:\s*)?(?:generating and executing:\s*)?FAILED_PRECONDITION \(code 400\): User location is not supported for the API use\.?$/i.test(
    text.trim(),
  );
}

/** @param {string} route @param {{receiptId: string}} [body] */
async function takeAcpMedia(route, body) {
  const endpoint = new URL(process.env.QQ_AGY_ENDPOINT || "http://invalid");
  const token = process.env.QQ_AGY_TOKEN;
  if (
    !token ||
    endpoint.protocol !== "http:" ||
    endpoint.hostname !== "127.0.0.1" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
  const response = await fetch(new URL(route, endpoint), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      ...(body && { "content-type": "application/json" }),
    },
    ...(body && { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
  return response.json();
}

/** @returns {Promise<{image: {type: "image", mimeType: "image/jpeg", data: string}, receiptId: string} | null>} */
async function takeAcpDesktopFrame() {
  const { image, receiptId } = await takeAcpMedia("/desktop-frame");
  if (image === null) return null;
  if (
    image?.type !== "image" ||
    image.mimeType !== "image/jpeg" ||
    typeof image.data !== "string" ||
    image.data.length > 65536 ||
    typeof receiptId !== "string" ||
    !/^[a-f0-9]{32}$/.test(receiptId)
  )
    throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
  return { image, receiptId };
}

async function takeAcpVideoFrames() {
  const { contents } = await takeAcpMedia("/video-frames");
  // Metadata, one label per image, and one optional timed-text block.
  if (
    !Array.isArray(contents) ||
    contents.length > 2 * MAX_VIDEO_DETAIL_FRAMES + 2
  )
    throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
  return contents;
}

/** Translate ACP into the existing supervisor's terminal protocol. The supervisor
 * still owns tool authorization, cancellation, session binding and send settlement.
 * @param {any} options @param {string} prompt
 * @param {(event: any) => void} emit @param {typeof crossSpawn} [launch]
 * @param {import("./session-contract.mjs").InputImage[]} [inputImages]
 * @param {typeof takeAcpDesktopFrame} [takeDesktopFrame]
 * @param {typeof takeAcpVideoFrames} [takeVideoFrames]
 * @param {(receiptId: string) => Promise<void>} [ackDesktopFrame] */
export async function runAcp(
  options,
  prompt,
  emit,
  launch = crossSpawn,
  inputImages = [],
  takeDesktopFrame = takeAcpDesktopFrame,
  takeVideoFrames = takeAcpVideoFrames,
  ackDesktopFrame = async (receiptId) => {
    await takeAcpMedia("/desktop-frame-ack", { receiptId });
  },
) {
  // Windows CLI installations expose .cmd shims. Use the argv-aware launcher
  // already used by headless instead of native spawn, which rejects those shims.
  const child = launch(
    options.command,
    [
      "--settings",
      options.settings,
      "acp",
      "--agent",
      "qq-agents",
      "--gemini-dir",
      options.profile,
      "--app-data-dir",
      "cli",
      "--include-default-customizations=false",
      "--disable-telemetry",
    ],
    {
      cwd: options.workspace,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let serial = 0,
    buffer = "",
    bytes = 0,
    closed = false;
  let activeSessionId = "",
    promptRequestId = 0,
    acceptingUsage = false;
  /** @type {{used: number, size: number} | undefined} */
  let contextUsage;
  let responseSeen = false,
    toolOutcomeSeen = false,
    generationFailed = false,
    responseText = "",
    responseTruncated = false,
    diagnosticText = "",
    acceptingDiagnostics = false,
    draining = false;
  /** @type {() => void} */
  let resolveDrained;
  /** @type {Promise<void>} */
  const drained = new Promise((resolve) => {
    resolveDrained = resolve;
  });
  /** @type {Set<string>} */
  const promptTools = new Set();
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (
      process.platform === "win32" &&
      Number.isInteger(child.pid) &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      try {
        // A .cmd shim adds a wrapper; stopping only it would orphan the CLI.
        // Only this live, owned child may authorize termination of its tree.
        execFileSync(
          path.join(
            process.env.SystemRoot || "C:\\Windows",
            "System32",
            "taskkill.exe",
          ),
          ["/pid", String(child.pid), "/T", "/F"],
          { stdio: "ignore", windowsHide: true, timeout: 10000 },
        );
        return;
      } catch {
        // Preserve the original fallback if Windows refuses tree termination.
      }
    }
    child.kill();
  };
  /** @type {Map<number, {resolve: (value: any) => void, reject: (error: Error) => void}>} */
  const pending = new Map();
  const fail = () => {
    closed = true;
    acceptingUsage = false;
    for (const item of pending.values())
      item.reject(Error("ANTIGRAVITY_PROTOCOL_ERROR"));
    pending.clear();
    stop();
  };
  child.once("error", fail);
  child.once("close", () => {
    acceptingDiagnostics = false;
    if (!draining) fail();
    resolveDrained();
  });
  child.stdin?.on("error", fail);
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (data) => {
    if (!acceptingDiagnostics) return;
    // Inspect only the native executor's fatal marker, not login warnings or
    // tool errors. Retain a bounded private window and never forward its text.
    diagnosticText = (diagnosticText + data).slice(-DIAGNOSTIC_LIMIT);
    if (
      /(?:^|\n)(?:E\d{4}\s+[^\r\n]*\berrorreport\.go:\d+\]\s*)?agent executor error:\s*generating and executing:\s*\S/.test(
        diagnosticText,
      )
    )
      generationFailed = true;
  });
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (data) => {
    bytes += Buffer.byteLength(data);
    buffer += data;
    if (bytes > LIMIT) return fail();
    while (buffer.includes("\n")) {
      const end = buffer.indexOf("\n"),
        line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        if (message.jsonrpc !== "2.0") throw Error();
        if (message.method && message.id !== undefined) {
          // Allow rules and the PreToolUse hook authorize bridge tools. Any
          // additional interactive permission or client filesystem request is denied.
          child.stdin?.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              ...(message.method === "session/request_permission"
                ? { result: { outcome: { outcome: "cancelled" } } }
                : {
                    error: {
                      code: -32601,
                      message: "Client capability unavailable",
                    },
                  }),
            }) + "\n",
          );
        } else if (message.method === "session/update") {
          const update = message.params?.update;
          if (!acceptingUsage || message.params?.sessionId !== activeSessionId)
            continue;
          if (update?.sessionUpdate === "usage_update")
            contextUsage =
              Number.isSafeInteger(update.used) &&
              update.used >= 0 &&
              Number.isSafeInteger(update.size) &&
              update.size > 0
                ? { used: update.used, size: update.size }
                : undefined;
          else if (update?.sessionUpdate === "agent_message_chunk") {
            responseSeen ||= hasResponseContent(update.content);
            if (
              update.content?.type === "text" &&
              typeof update.content.text === "string"
            ) {
              const text = responseText + update.content.text;
              responseTruncated ||= text.length > DIAGNOSTIC_LIMIT;
              responseText = text.slice(0, DIAGNOSTIC_LIMIT);
            }
          } else if (
            typeof update?.toolCallId === "string" &&
            update.toolCallId &&
            (update.sessionUpdate === "tool_call" ||
              (update.sessionUpdate === "tool_call_update" &&
                promptTools.has(update.toolCallId)))
          ) {
            promptTools.add(update.toolCallId);
            // A tool failure can be handled by the agent; it is not evidence
            // of failed generation. Pending calls alone prove no completion.
            if (update.status === "completed" || update.status === "failed")
              toolOutcomeSeen = true;
          }
        } else if (!message.method) {
          const item = pending.get(message.id);
          if (!item) throw Error();
          pending.delete(message.id);
          // Close the usage window in the parser: later frames in this same
          // stdout chunk must not replace the completed prompt's occupancy.
          if (message.id === promptRequestId) acceptingUsage = false;
          if (message.error)
            item.reject(
              Error(
                message.id === promptRequestId
                  ? "ANTIGRAVITY_TURN_FAILED"
                  : "ANTIGRAVITY_PROTOCOL_ERROR",
              ),
            );
          else if (message.result && typeof message.result === "object")
            item.resolve(message.result);
          else {
            item.reject(Error("ANTIGRAVITY_PROTOCOL_ERROR"));
            fail();
          }
        }
      } catch {
        fail();
      }
    }
  });
  /** @param {string} method @param {any} params */
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      if (closed) return reject(Error("ANTIGRAVITY_PROTOCOL_ERROR"));
      const id = ++serial;
      pending.set(id, { resolve, reject });
      if (method === "session/prompt") {
        promptRequestId = id;
        acceptingUsage = true;
        acceptingDiagnostics = true;
        contextUsage = undefined;
        responseSeen = false;
        toolOutcomeSeen = false;
        responseText = "";
        responseTruncated = false;
        promptTools.clear();
      }
      child.stdin?.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
  /** @param {any} result */
  const checkPrompt = (result) => {
    if (closed || result.stopReason !== "end_turn")
      throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
    // end_turn closes a prompt; it does not prove an inference succeeded.
    // Never manufacture the supervisor's DONE response for an empty/error turn.
    if (
      generationFailed ||
      (!responseSeen && !toolOutcomeSeen) ||
      (!responseTruncated && isLocationRefusal(responseText))
    )
      throw Error("ANTIGRAVITY_TURN_FAILED");
  };
  const finishWorker = async () => {
    // stderr and stdout have no shared ordering. Drain both pipes after the
    // owned CLI stops before certifying success, including late fatal logs.
    draining = true;
    child.stdin?.end();
    stop();
    /** @type {NodeJS.Timeout | undefined} */
    let drainTimer;
    try {
      await Promise.race([
        drained,
        new Promise((_, reject) => {
          drainTimer = setTimeout(
            () => reject(Error("ANTIGRAVITY_PROTOCOL_ERROR")),
            10000,
          );
        }),
      ]);
    } finally {
      clearTimeout(drainTimer);
    }
    if (closed) throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
    if (generationFailed) throw Error("ANTIGRAVITY_TURN_FAILED");
  };
  const timer = setTimeout(fail, 660000);
  try {
    const init = await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "qq-agents", version: "1" },
    });
    if (
      init.protocolVersion !== 1 ||
      init.agentCapabilities?.promptCapabilities?.image !== true ||
      (options.session && init.agentCapabilities?.loadSession !== true)
    )
      throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
    const session = await request(
      options.session ? "session/load" : "session/new",
      {
        cwd: options.workspace,
        mcpServers: [
          {
            name: "qq-agents",
            command: process.execPath,
            args: [
              fileURLToPath(new URL("./antigravity-mcp.mjs", import.meta.url)),
            ],
            env: ["QQ_AGY_ENDPOINT", "QQ_AGY_TOKEN"].map((name) => ({
              name,
              value: process.env[name] || "",
            })),
          },
        ],
        ...(options.session ? { sessionId: options.session } : {}),
      },
    );
    const id = options.session || session.sessionId;
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id || ""))
      throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
    activeSessionId = id;
    if (options.model)
      await request("session/set_model", {
        sessionId: id,
        modelId: options.model,
      });
    if (options.effort)
      await request("session/set_config_option", {
        sessionId: id,
        configId: "thought_level",
        value: options.effort,
      });
    emit({ event: "init", conversation_id: id });
    const result = await request("session/prompt", {
      sessionId: id,
      prompt: [
        {
          type: "text",
          text:
            (options.session
              ? 'ACP session resumed. For qq_send, qq_send_burst, or qq_draft, prefer mcp_qq-agents_qq_reply_call if listed: pass the logical name and argumentsJson containing the serialized original arguments. For another bridge action, use the native MCP tool if it is listed for this turn. If the native name is absent or returns unknown tool before execution, use the available call_mcp_tool with ServerName="qq-agents", ToolName equal to the logical tool name (for example qq_send), and the same Arguments. Reuse the same requestId for the same send. A pending or unknown delivery is not a tool lookup error. Check its receipt before any further send. Tool errors from earlier turns do not determine the current catalogue. Only tools authorized by the current bridge may run.\n\n'
              : "") +
            (options.videoFrames
              ? 'For video_read, use mcp_qq-agents_qq_video_call with name="video_read" and argumentsJson containing the serialized video arguments.\n\n'
              : "") +
            (options.desktop
              ? "For desktop_native_control or desktop_browser_control, use the listed qq_desktop_call with the logical tool name and argumentsJson. If desktop_screen_view says a screenshot is ready, finish that response without a desktop decision so the bridge can supply the image.\n\n"
              : "") +
            prompt,
        },
        ...inputImages.flatMap((image) => [
          { type: "text", text: image.label },
          ...(image.data
            ? [{ type: "image", mimeType: image.mimeType, data: image.data }]
            : []),
        ]),
      ],
    });
    checkPrompt(result);
    // Retain capacity for one screenshot and up to two video batches.
    // Either tool can be called during any earlier media continuation.
    const maxVideoBatches = options.videoFrames ? 2 : 0;
    const maxBatches = maxVideoBatches + Number(Boolean(options.desktopScreen));
    let screenDelivered = false;
    let screenReceipt = "";
    let videoBatches = 0;
    for (let i = 0; i < maxBatches; i++) {
      const video =
        videoBatches < maxVideoBatches ? await takeVideoFrames() : [];
      // Claim the screen last so no unrelated media request delays its prompt.
      const frame =
        options.desktopScreen && !screenDelivered
          ? await takeDesktopFrame()
          : null;
      if (closed) throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
      if (!frame && !video.length) break;
      if (frame) screenDelivered = true;
      if (video.length) videoBatches++;
      const parts = [
        ...(frame
          ? [
              {
                type: "text",
                text: "这是当前桌面回合已授权的截图。请依据画面回应刚才的请求，并提交一次桌面决定。",
              },
              frame.image,
            ]
          : []),
        ...(video.length
          ? [
              {
                type: "text",
                text: "这是刚才已授权读取的视频采样帧。看完概览后可直接交流，或按自己的兴趣选一小段回看一次。只有实际入眼的画面才可作为观察证据。",
              },
              ...video,
            ]
          : []),
      ];
      const result = await request("session/prompt", {
        sessionId: id,
        prompt: parts,
      });
      checkPrompt(result);
      if (frame) screenReceipt = frame.receiptId;
    }
    await finishWorker();
    if (screenReceipt) await ackDesktopFrame(screenReceipt).catch(() => {});
    // Only session usage_update describes current occupancy. Prompt-result
    // usage sums inferences and must never substitute for missing telemetry.
    emit({
      event: "step_update",
      step_update: {
        conversation_id: id,
        step_index: 0,
        state: "DONE",
        step_type: "agent_response",
        ...(contextUsage ? { usage: contextUsage } : {}),
      },
    });
    emit({
      event: "result",
      result: { conversation_id: id, status: "SUCCESS" },
    });
  } catch (error) {
    if (
      !closed &&
      error instanceof Error &&
      error.message === "ANTIGRAVITY_TURN_FAILED"
    )
      emit({
        event: "result",
        result: {
          conversation_id: activeSessionId,
          status: "ERROR",
          error: "ANTIGRAVITY_TURN_FAILED",
        },
      });
    throw error;
  } finally {
    clearTimeout(timer);
    child.stdin?.end();
    stop();
  }
}

async function main() {
  let input = "";
  for await (const part of process.stdin) {
    input += part;
    if (Buffer.byteLength(input) > LIMIT)
      throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
  }
  const message = JSON.parse(input);
  if (message.event !== "user" || typeof message.message?.content !== "string")
    throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
  await runAcp(
    JSON.parse(process.argv[2]),
    message.message.content,
    (event) => process.stdout.write(JSON.stringify(event) + "\n"),
    undefined,
    message.message.inputImages || [],
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    process.stderr.write(
      error instanceof Error && error.message === "ANTIGRAVITY_TURN_FAILED"
        ? "ANTIGRAVITY_TURN_FAILED\n"
        : "ANTIGRAVITY_PROTOCOL_ERROR\n",
    );
    process.exitCode = 1;
  });

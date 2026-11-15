// @ts-check
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const endpoint = new URL(process.env.QQ_AGY_ENDPOINT || "http://invalid");
if (
  endpoint.protocol !== "http:" ||
  endpoint.hostname !== "127.0.0.1" ||
  endpoint.username ||
  endpoint.password ||
  endpoint.search ||
  endpoint.hash
)
  throw Error("ANTIGRAVITY_ENDPOINT_INVALID");
const token = process.env.QQ_AGY_TOKEN;
if (!token) throw Error("ANTIGRAVITY_TURN_INACTIVE");
/** @param {string} route @param {unknown} [body] */
async function request(route, body) {
  const response = await fetch(new URL(route, endpoint), {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(660000),
    redirect: "error",
  });
  if (!response.ok) throw Error("ANTIGRAVITY_TURN_INACTIVE");
  return response.json();
}
const server = new Server(
  { name: "qq-agents", version: "1.0.0" },
  { capabilities: { tools: {} } },
);
/** Combine model-facing alternatives without replacing authoritative branches.
 * @param {any} left @param {any} right @returns {any} */
function propertyAlternatives(left, right) {
  if (JSON.stringify(left) === JSON.stringify(right)) return left;
  const alternatives = [left, right].flatMap((schema) =>
    Object.keys(schema).length === 1 && Array.isArray(schema.anyOf)
      ? schema.anyOf
      : [schema],
  );
  if (
    alternatives.every(
      (schema) =>
        schema.type === "string" &&
        Object.keys(schema).every((key) =>
          ["type", "const", "enum"].includes(key),
        ) &&
        (typeof schema.const === "string" ||
          (Array.isArray(schema.enum) &&
            schema.enum.every(
              (/** @type {any} */ value) => typeof value === "string",
            ))),
    )
  )
    return {
      type: "string",
      enum: [
        ...new Set(
          alternatives.flatMap((schema) => schema.enum ?? [schema.const]),
        ),
      ],
    };
  return { anyOf: alternatives };
}
/** Expose union fields to native clients that project only root properties.
 * Retain the strict branches and leave nested business schemas untouched.
 * @param {any} schema @returns {any} */
function nativeInputSchema(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema))
    return schema;
  const result = { ...schema };
  const properties = { ...schema.properties };
  const required = new Set(schema.required || []);
  for (const key of ["oneOf", "anyOf", "allOf"]) {
    if (!Array.isArray(schema[key])) continue;
    const branches = schema[key].map(nativeInputSchema);
    result[key] = branches;
    for (const branch of branches) {
      for (const [name, value] of Object.entries(branch?.properties || {}))
        properties[name] = Object.hasOwn(properties, name)
          ? propertyAlternatives(properties[name], value)
          : value;
    }
    const branchRequired = branches.map(
      (/** @type {any} */ branch) => branch?.required || [],
    );
    const candidates =
      key === "allOf"
        ? branchRequired.flat()
        : (branchRequired[0] || []).filter((/** @type {string} */ name) =>
            branchRequired.every((/** @type {string[]} */ fields) =>
              fields.includes(name),
            ),
          );
    for (const name of candidates) required.add(name);
  }
  if (schema.type === "object" || Object.keys(properties).length)
    result.properties = {
      ...properties,
      toolSummary: {
        type: "string",
        description:
          "CLI display summary only; never a bridge argument or authorization.",
      },
    };
  if (required.size) result.required = [...required];
  return result;
}
server.setRequestHandler(ListToolsRequestSchema, async () => {
  const catalogue = await request("/catalog");
  return {
    ...catalogue,
    tools: catalogue.tools.map((/** @type {any} */ tool) => ({
      ...tool,
      inputSchema: nativeInputSchema(tool.inputSchema),
    })),
  };
});
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  try {
    // ACP requires this display field, but strict logical schemas reject it.
    // Strip only the native metadata; business validation remains in the bridge.
    const { toolSummary: _summary, ...args } = req.params.arguments || {};
    return await request("/call", {
      name: req.params.name,
      arguments: args,
    });
  } catch {
    return {
      isError: true,
      content: [{ type: "text", text: "ANTIGRAVITY_TURN_INACTIVE" }],
    };
  }
});
await server.connect(new StdioServerTransport());

// Windows cannot kill a tree through an already exited root PID. A bridge-owned
// MCP helper therefore watches the bridge itself, including while its CLI is idle.
// Two failures tolerate brief event-loop stalls without leaving an orphan behind.
let checkingLease = false,
  leaseFailures = 0;
const leaseTimer = setInterval(async () => {
  if (checkingLease) return;
  checkingLease = true;
  try {
    const response = await fetch(new URL("/lease", endpoint), {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!response.ok || (await response.json()).alive !== true)
      throw Error("ANTIGRAVITY_TURN_INACTIVE");
    leaseFailures = 0;
  } catch {
    if (++leaseFailures >= 2) {
      clearInterval(leaseTimer);
      // This is the bridge helper only, never the CLI, a QQ process or another MCP.
      process.exit(0);
    }
  } finally {
    checkingLease = false;
  }
}, 1000);
leaseTimer.unref();

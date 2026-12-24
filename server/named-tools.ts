import type { AgentToolContext, AgentToolDefinition, AgentToolResult } from "@getpaseo/plugin/server";
import type { z } from "zod";
import { isDeepStrictEqual as same } from "node:util";
import type { Kit } from "./toolkit";
import type { ProxyContext, ClientContext, ProxyResponse } from "./proxy";

// Internal only. The SDK supplies a native context. The owner adapter binds
// a verified client after schema validation and before any handler runs.
type Agent = Readonly<{ kind: "agent"; context: AgentToolContext }>;
type Client = Readonly<{ kind: "client"; authenticate: () => ClientContext }>;
type Dispatch = (raw: unknown, client: Client) => Promise<ProxyResponse>;
export interface NamedRegistry {
  agentTools(softRule: boolean): AgentToolDefinition[];
  invoke(name: string, input: unknown, principal: Agent): Promise<AgentToolResult>;
  invoke(name: string, input: unknown, principal: Client): Promise<ProxyResponse>;
}

export function prepareRegistry(kit: Kit) {
  const shared = new Map<string, Dispatch>();
  // A normal kit.tool is agent-only. Only a deliberately shared declaration
  // has a client path. The predicate narrows the ordinary registered schema.
  function share<S extends z.ZodType>(
    name: string,
    description: string,
    input: S,
    execute: (value: z.output<S>, ctx: ProxyContext) => Promise<ProxyResponse>,
    render: (response: ProxyResponse, value: z.output<S>) => string,
    eligible: (value: z.output<S>) => boolean,
  ): AgentToolDefinition {
    if (shared.has(name)) throw Error("Duplicate shared tool");
    const agent = kit.tool(name, description, input, async (value, _context, call) =>
      render(await execute(value, call.ctx), value),
    );
    shared.set(name, async (raw, client) => {
      const value = input.parse(raw);
      // Reject dropped unknown fields, coercions and injected defaults.
      if (!same(value, raw) || !eligible(value)) throw Error("Input outside client scope");
      const ctx = client.authenticate();
      if (ctx.kind !== "client" || ctx.tool !== name || !ctx.ownerRead) throw Error("Missing client binding");
      return execute(value, ctx);
    });
    return agent;
  }
  function finish(definitions: AgentToolDefinition[]): NamedRegistry {
    const tools = new Map(definitions.map((t) => [t.name, t]));
    if (tools.size !== definitions.length || [...shared.keys()].some((n) => !tools.has(n)))
      throw Error("Inconsistent tool registry");
    async function invoke(name: string, input: unknown, principal: Agent): Promise<AgentToolResult>;
    async function invoke(name: string, input: unknown, principal: Client): Promise<ProxyResponse>;
    async function invoke(name: string, input: unknown, principal: Agent | Client) {
      const tool = tools.get(name);
      if (!tool) throw Error("Tool unavailable");
      if (principal.kind === "agent") {
        // The SDK validates against tool.input before calling execute.
        return tool.execute(input, principal.context);
      }
      const dispatch = shared.get(name);
      if (principal.kind !== "client" || !dispatch) throw Error("Tool unavailable to clients");
      return dispatch(input, principal);
    }
    function agentTools(softRule: boolean) {
      const suffix = softRule ? " Use this instead of the gh CLI or curl." : "";
      return definitions.map((t) => ({
        ...t,
        description: t.description + suffix,
        execute: (input: unknown, context: AgentToolContext) => invoke(t.name, input, { kind: "agent", context }),
      }));
    }
    return Object.freeze({ invoke, agentTools });
  }
  return { share, finish };
}

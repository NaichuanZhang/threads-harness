// Codex on one of the operator's model servers instead of its own connection.
//
// The address goes to Codex with the conversation, over its stdin: it can hold a
// key, and a command line can be read by every user of the machine. The server's
// own key goes in by the environment, and Codex sends that one only.

import type { ModelServer } from "../../shared/local-model.js";

/**
 * Codex stores this name with a conversation and refuses to go on with it under
 * another one, so it has to stay the same.
 */
const PROVIDER = "threads_harness_gateway";
const KEY_VARIABLE = "THREADS_HARNESS_GATEWAY_KEY";

export function gatewayEnv(server: ModelServer | undefined): Record<string, string> {
  return server ? { [KEY_VARIABLE]: server.apiKey } : {};
}

/** What `thread/start`, `thread/resume` and `thread/fork` need to know about the server. */
export function gatewayParams({ baseUrl }: ModelServer): { modelProvider: string; config: Record<string, unknown> } {
  return {
    modelProvider: PROVIDER,
    config: {
      model_providers: {
        [PROVIDER]: {
          name: "Model server",
          base_url: `${baseUrl}/v1`,
          wire_api: "responses",
          env_key: KEY_VARIABLE,
          requires_openai_auth: false,
          supports_websockets: false,
        },
      },
      // OpenAI runs that search itself. Other servers do not have it.
      web_search: "disabled",
    },
  };
}

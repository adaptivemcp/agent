import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  ElicitRequestSchema,
  ElicitationCompleteNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  CompletionTracker,
  createElicitationHandler,
  type ElicitationAsk,
  type ElicitationMode,
} from "../elicitation.js";

/** The elicitation options both transports (stdio and HTTP) accept. */
export interface ElicitationClientOptions {
  /**
   * How to answer a server's `elicitation/create` request. Opt-in: with no value the client does
   * not advertise the capability at all, so a server cannot ask a host that has no way to answer.
   * `defaults` accepts with the schema's own defaults (SEP-1034); `decline` refuses explicitly.
   */
  elicitation?: ElicitationMode;
  /**
   * The prompt used in `elicitation: "prompt"` mode. Read at request time so a REPL can install
   * its own reader (and remove it) without rebuilding the toolset.
   */
  elicitationAsk?: () => ElicitationAsk | undefined;
  /** How long to wait for `notifications/elicitation/complete` after a URL confirmation. */
  elicitationCompleteTimeoutMs?: number;
  /** Where form/url/review lines go. Defaults to stderr; tests inject a collector. */
  elicitationNotify?: (line: string) => void;
}

/** Client capabilities for the configured mode — nothing when elicitation is off. */
export function elicitationClientCapability(mode?: ElicitationMode): Record<string, unknown> {
  if (!mode) return {};
  return {
    elicitation: {
      form: { applyDefaults: mode === "defaults" },
      // URL-mode is only worth advertising when a person can act on the link; a headless host
      // would accept nothing but decline.
      ...(mode === "prompt" ? { url: {} } : {}),
    },
  };
}

/**
 * Register the elicitation request and completion handlers on a client.
 *
 * The same wiring for both transports: a server asking the host is a protocol request, not a
 * transport feature, and Basalt's stdio bridge relies on it for `basalt_make` apply confirmation.
 */
export function wireElicitation(
  client: Client,
  options: ElicitationClientOptions,
  completions: CompletionTracker,
): void {
  if (!options.elicitation) return;
  const mode = options.elicitation;
  // A url-mode flow finishes out of band; the server says so with this notification.
  client.setNotificationHandler(ElicitationCompleteNotificationSchema, (notification) => {
    const id = notification.params.elicitationId;
    if (typeof id === "string") completions.markComplete(id);
  });
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    const params = request.params as {
      mode?: string;
      message?: string;
      requestedSchema?: unknown;
      url?: string;
      elicitationId?: string;
    };
    // The ask function is resolved per request: the REPL installs one while it owns the terminal
    // and removes it afterwards.
    const handler = createElicitationHandler(
      mode,
      options.elicitationAsk?.(),
      options.elicitationNotify ?? ((line) => console.error(line)),
      {
        waitForCompletion: (id, timeoutMs) => completions.waitFor(id, timeoutMs),
        ...(options.elicitationCompleteTimeoutMs
          ? { timeoutMs: options.elicitationCompleteTimeoutMs }
          : {}),
      },
    );
    return handler(params);
  });
}

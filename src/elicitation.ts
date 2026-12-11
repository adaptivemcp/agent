/**
 * Answering a server's `elicitation/create` request (MCP elicitation, SEP-1034).
 *
 * Three modes, because "the client got a form" has three honest answers:
 *
 * - **defaults** — accept with the schema's declared `default` values. For headless runs.
 * - **decline** — refuse. For a host with nobody to ask.
 * - **prompt** — show the form and read the answers. The interesting one, and the only one
 *   where the values come from a person.
 *
 * Only *declared* defaults are ever filled in. A field with no default is omitted rather
 * than guessed, in every mode.
 */

export type ElicitationMode = "defaults" | "decline" | "prompt";

/** The subset of the request this module needs; the SDK's params are wider. */
export interface ElicitationRequest {
  message?: string;
  mode?: string;
  requestedSchema?: unknown;
  /** URL-mode elicitation: the page the person is asked to open. */
  url?: string;
  elicitationId?: string;
}

export type ElicitResult =
  { action: "accept"; content?: Record<string, unknown> } | { action: "decline" };

/** Asks a question and returns the raw answer; injected so this is testable without a TTY. */
export type ElicitationAsk = (question: string) => Promise<string>;

/**
 * Server-supplied labels are text, not prompt structure.
 *
 * A field name, title, description, option label or default comes from the server's schema; a
 * newline in one of them opened a line of its own in the form, the question or the review — a
 * forged `[elicitation] submit?` or a phantom field the person thinks they are answering.
 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

interface FieldSchema {
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  enumNames?: string[];
  oneOf?: { const?: unknown; title?: string }[];
  /** For `object` fields. */
  properties?: Record<string, FieldSchema>;
  required?: string[];
  /** For `array` fields. */
  items?: FieldSchema;
}

/** Pre-fill from declared defaults only. */
export function schemaDefaults(schema: unknown): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  const properties = (schema as { properties?: Record<string, FieldSchema> } | undefined)
    ?.properties;
  if (!properties) return content;
  for (const [name, field] of Object.entries(properties)) {
    if (field && typeof field === "object" && "default" in field) content[name] = field.default;
  }
  return content;
}

function properties(schema: unknown): Record<string, FieldSchema> {
  const raw = (schema as { properties?: unknown } | undefined)?.properties;
  // A JSON Schema property is an object. A malformed or hostile schema (`{"a": null}`,
  // `{"a": "text"}`, `properties: ["a"]`) made `field.type`/`"default" in field` throw a raw
  // TypeError, so one bad entry took down the whole form instead of being skipped like a field
  // that has no answer. There is no type to render, so the entry is omitted; the server still
  // validates whatever it receives.
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const fields: Record<string, FieldSchema> = {};
  for (const [name, field] of Object.entries(raw)) {
    if (field !== null && typeof field === "object" && !Array.isArray(field)) {
      fields[name] = field as FieldSchema;
    }
  }
  return fields;
}

function choices(field: FieldSchema): { value: unknown; label: string }[] {
  if (Array.isArray(field.oneOf)) {
    return field.oneOf
      .filter((entry) => entry && typeof entry === "object" && "const" in entry)
      .map((entry, index) => ({
        value: entry.const,
        label: entry.title ?? field.enumNames?.[index] ?? String(entry.const),
      }));
  }
  // `enum` is an array in a valid schema; a string there used to reach `.map` and throw.
  const values = Array.isArray(field.enum) ? field.enum : [];
  return values.map((value, index) => ({
    value,
    label: field.enumNames?.[index] ?? String(value),
  }));
}

/** The lines shown to the person before the answers are read. */
export function renderForm(request: ElicitationRequest): string {
  const lines = [`[elicitation] ${oneLine(request.message ?? "The server is asking for input.")}`];
  const fields = properties(request.requestedSchema);
  const names = Object.keys(fields);
  if (names.length === 0) return lines.join("\n");
  for (const name of names) {
    const field = fields[name] as FieldSchema;
    const type = field.type ?? "string";
    const options = choices(field);
    const shownType = oneLine(type);
    const parts = [
      `  ${oneLine(name)} (${type === "object" || type === "array" ? `${shownType}, JSON` : shownType})`,
    ];
    if (field.title) parts.push(`${oneLine(field.title)}.`);
    if (field.description) parts.push(oneLine(field.description));
    if (options.length > 0)
      parts.push(`one of: ${options.map((o) => oneLine(o.label)).join(", ")}`);
    if (type === "object" && Array.isArray(field.required) && field.required.length) {
      parts.push(`required keys: ${field.required.map(oneLine).join(", ")}`);
    }
    if (type === "array" && field.items?.type) parts.push(`items: ${oneLine(field.items.type)}`);
    if ("default" in field) parts.push(`default: ${oneLine(String(field.default))}`);
    lines.push(parts.join(" "));
  }
  return lines.join("\n");
}

/**
 * Coerce one answer against the field's schema. Returns `undefined` when the answer is
 * empty and the field has no default (the field is omitted), and throws on a value the
 * schema cannot accept, so the prompt can ask again.
 */
export function coerceAnswer(field: FieldSchema, answer: string): unknown {
  const text = answer.trim();
  if (text === "") {
    if ("default" in field) return field.default;
    return undefined;
  }
  const options = choices(field);
  if (options.length > 0) {
    const match =
      options.find((option) => String(option.value) === text) ??
      options.find((option) => option.label.toLowerCase() === text.toLowerCase());
    if (!match)
      throw new Error(`expected one of ${options.map((o) => oneLine(o.label)).join(", ")}`);
    return match.value;
  }
  switch (field.type) {
    case "boolean": {
      const lowered = text.toLowerCase();
      if (["y", "yes", "true", "1"].includes(lowered)) return true;
      if (["n", "no", "false", "0"].includes(lowered)) return false;
      throw new Error("expected yes or no");
    }
    case "integer": {
      const value = Number(text);
      if (!Number.isInteger(value)) throw new Error("expected an integer");
      return value;
    }
    case "number": {
      const value = Number(text);
      if (!Number.isFinite(value)) throw new Error("expected a number");
      return value;
    }
    case "object":
    case "array": {
      // A nested value is edited as JSON: one line per field does not scale to a tree, and
      // a rejected document gets the same second chance a typed answer does.
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`expected JSON ${field.type === "array" ? "array" : "object"}`);
      }
      validateValue(field, parsed);
      return parsed;
    }
    default:
      return answer;
  }
}

/**
 * Check a parsed JSON value against the field's shape.
 *
 * Deliberately shallow-and-honest: it enforces what the form asked for (array is an array,
 * object has its required keys, nested declared fields match their primitive type) and does
 * not pretend to be a JSON Schema validator. The server remains the authority.
 */
export function validateValue(field: FieldSchema, value: unknown): void {
  if (field.type === "array") {
    if (!Array.isArray(value)) throw new Error("expected a JSON array");
    if (field.items) for (const item of value) validateValue(field.items, item);
    return;
  }
  if (field.type === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("expected a JSON object");
    }
    const record = value as Record<string, unknown>;
    for (const key of field.required ?? []) {
      if (!(key in record)) throw new Error(`missing required key "${key}"`);
    }
    for (const [key, nested] of Object.entries(field.properties ?? {})) {
      if (key in record) validateValue(nested, record[key]);
    }
    return;
  }
  if (value === null) return;
  switch (field.type) {
    case "integer":
      if (!Number.isInteger(value)) throw new Error("expected an integer");
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value))
        throw new Error("expected a number");
      return;
    case "boolean":
      if (typeof value !== "boolean") throw new Error("expected a boolean");
      return;
    case "string":
      if (typeof value !== "string") throw new Error("expected a string");
      return;
    default:
      return;
  }
}

/**
 * Walk the form one field at a time. A blank answer takes the default (or omits the field);
 * an answer the schema rejects is asked again once, then declines rather than sending
 * something the server would reject.
 */
/** One pass over the fields. Returns `null` when an answer is rejected twice. */
async function collect(
  fields: Record<string, FieldSchema>,
  ask: ElicitationAsk,
  notify: (message: string) => void,
): Promise<Record<string, unknown> | null> {
  const content: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(fields)) {
    const label = oneLine(name);
    const suffix = "default" in field ? ` [${oneLine(String(field.default))}]` : "";
    let answered = false;
    for (let attempt = 0; attempt < 2 && !answered; attempt += 1) {
      const retry = attempt === 0 ? "" : " (again)";
      const answer = await ask(`  ${label}${suffix}${retry}: `);
      try {
        const value = coerceAnswer(field, answer);
        if (value !== undefined) content[name] = value;
        answered = true;
      } catch (error) {
        if (attempt === 1) return null;
        // Reported out of band: the answer queue is for answers, not diagnostics.
        notify(`  ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return content;
}

/**
 * Tracks `notifications/elicitation/complete` for URL-mode requests.
 *
 * A completion can arrive before the person confirms (the server saw it first) or after
 * (while the client waits), so both orders are honoured: a completed id is remembered, and a
 * waiter that finds nothing waits until it is marked or the bound expires. The wait never
 * exceeds `timeoutMs`, and a timeout is not a failure — it means the server did not
 * corroborate a confirmation the person gave.
 */
export class CompletionTracker {
  /** Upper bound on completions remembered for a waiter that never arrives. */
  private static readonly MAX_REMEMBERED = 1000;
  private readonly completed = new Set<string>();
  private readonly waiters = new Map<string, ((confirmed: boolean) => void)[]>();

  /** Record a completion notification. Safe to call with an id nobody is waiting for. */
  markComplete(elicitationId: string): void {
    const waiting = this.waiters.get(elicitationId) ?? [];
    for (const resolve of waiting) resolve(true);
    this.waiters.delete(elicitationId);
    // A completion delivered to a waiter is consumed by that request. Remembering it would let
    // a later request that reuses the id look corroborated before anything confirmed it — the
    // mark is only for a completion that arrived *before* anyone was waiting (which `waitFor`
    // consumes on its next call).
    if (waiting.length > 0) return;
    this.completed.add(elicitationId);
    // An id nobody waits for still has to be remembered — the person may confirm next — but
    // not forever: a server that marks completions nobody asked for must not grow this set.
    while (this.completed.size > CompletionTracker.MAX_REMEMBERED) {
      const oldest = this.completed.values().next().value;
      if (oldest === undefined) break;
      this.completed.delete(oldest);
    }
  }

  /** Bounded wait for one id; resolves `true` when the server confirmed it. */
  waitFor(elicitationId: string, timeoutMs: number): Promise<boolean> {
    // Consume the mark: a completion describes one request. Leaving it in place made a *new*
    // request that reused the id look corroborated before anything confirmed it.
    if (this.completed.delete(elicitationId)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const list = this.waiters.get(elicitationId) ?? [];
      list.push(resolve);
      this.waiters.set(elicitationId, list);
      const timer = setTimeout(
        () => {
          const pending = (this.waiters.get(elicitationId) ?? []).filter(
            (entry) => entry !== resolve,
          );
          if (pending.length > 0) this.waiters.set(elicitationId, pending);
          else this.waiters.delete(elicitationId);
          resolve(false);
        },
        Math.max(1, timeoutMs),
      );
      // Do not hold a process open for a confirmation nobody needs.
      timer.unref?.();
    });
  }
}

/** Only an absolute http(s) URL is worth showing a person as "open this". */
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * URL-mode elicitation: the server asks the person to complete a flow out of band.
 *
 * The client cannot complete it and must not pretend to. In prompt mode it shows the URL,
 * asks whether the flow was completed, and accepts only on a yes; anything else declines.
 * A non-http(s) URL is refused without being shown — handing a `file:` or `javascript:`
 * link to a terminal as "open this" is how a prompt becomes an exploit.
 */
export async function readUrlRequest(
  request: ElicitationRequest,
  ask: ElicitationAsk,
  notify: (message: string) => void = () => {},
  options: {
    waitForCompletion?: (id: string, timeoutMs: number) => Promise<boolean>;
    timeoutMs?: number;
  } = {},
): Promise<ElicitResult> {
  const url = request.url ?? "";
  if (!isHttpUrl(url)) {
    notify("[elicitation] refusing a non-http(s) URL request");
    return { action: "decline" };
  }
  // Display the normalised URL: a newline that the URL parser strips is still in the raw text.
  notify(
    `[elicitation] ${oneLine(request.message ?? "The server needs you to open a URL.")}\n  ${new URL(url).href}`,
  );
  const answer = (await ask("  completed the flow there? [y/N]: ")).trim().toLowerCase();
  if (answer !== "y" && answer !== "yes") return { action: "decline" };

  // The person's word is enough to accept, but the server usually knows too: wait briefly
  // for its completion notification so the two do not silently disagree.
  if (options.waitForCompletion && request.elicitationId) {
    const confirmed = await options.waitForCompletion(
      request.elicitationId,
      options.timeoutMs ?? 2000,
    );
    notify(
      confirmed
        ? "[elicitation] completion confirmed by the server"
        : "[elicitation] server did not confirm completion in time; using your answer",
    );
  }
  return { action: "accept" };
}

/** The review block: every field with what will be sent (or that it is omitted). */
export function renderReview(
  request: ElicitationRequest,
  content: Record<string, unknown>,
): string {
  const fields = properties(request.requestedSchema);
  const lines = ["[elicitation] review"];
  for (const name of Object.keys(fields)) {
    const value = name in content ? JSON.stringify(content[name]) : "(omitted)";
    lines.push(`  ${oneLine(name)}: ${value}`);
  }
  return lines.join("\n");
}

/**
 * Walk the form one field at a time, then show what will be sent and ask before sending.
 *
 * The review step exists because elicitation is consent to hand a server specific values: a
 * person who mistyped a field should see it before it leaves the machine, not discover it in
 * the server's response. A rejected document is asked once more; a rejected *review* gives
 * the whole form one more pass, and a second refusal declines rather than submitting.
 *
 * A single-field form skips the review: there is nothing to review that the prompt did not
 * already show.
 */
export async function readForm(
  request: ElicitationRequest,
  ask: ElicitationAsk,
  notify: (message: string) => void = () => {},
): Promise<ElicitResult> {
  const fields = properties(request.requestedSchema);
  notify(renderForm(request));

  let content = await collect(fields, ask, notify);
  if (!content) return { action: "decline" };

  if (Object.keys(fields).length > 1) {
    let passes = 0;
    let nonAnswers = 0;
    let edits = 0;
    while (passes < 2) {
      notify(renderReview(request, content));
      const answer = (await ask("  submit? [Y/n/edit <field>]: ")).trim();
      const lowered = answer.toLowerCase();
      if (lowered === "" || lowered === "y" || lowered === "yes") {
        return { action: "accept", content };
      }
      if (lowered === "n" || lowered === "no") {
        if (passes === 1) return { action: "decline" };
        notify("[elicitation] re-entering the form");
        const retry = await collect(fields, ask, notify);
        if (!retry) return { action: "decline" };
        content = retry;
        passes += 1;
        continue;
      }
      const edit = /^edit\s+(.+)$/i.exec(answer);
      if (edit) {
        const name = edit[1]?.trim() ?? "";
        const field = fields[name];
        if (!field) {
          notify(`[elicitation] no field named "${name}"`);
          nonAnswers += 1;
          if (nonAnswers >= 3) return { action: "decline" };
          continue;
        }
        // Re-ask one field and keep the rest: a typo should not cost the whole form.
        if (edits >= 5) return { action: "decline" };
        edits += 1;
        notify(`[elicitation] editing ${name}`);
        const single = await collect({ [name]: field }, ask, notify);
        if (!single) return { action: "decline" };
        if (name in single) content[name] = single[name];
        else delete content[name];
        continue;
      }
      // Anything else is not a decision; ask again rather than guessing, but not forever.
      nonAnswers += 1;
      if (nonAnswers >= 3) return { action: "decline" };
    }
  }
  return { action: "accept", content };
}

/**
 * The handler a toolset uses. `ask` is only consulted in `prompt` mode; without one (or
 * without a terminal) the request is declined rather than answered on the person's behalf.
 */
export function createElicitationHandler(
  mode: ElicitationMode,
  ask?: ElicitationAsk,
  notify?: (message: string) => void,
  completion?: {
    waitForCompletion?: (id: string, timeoutMs: number) => Promise<boolean>;
    timeoutMs?: number;
  },
): (request: ElicitationRequest) => Promise<ElicitResult> {
  return async (request) => {
    if (request.mode === "url") {
      // Only a person can do this; a headless host declines rather than claiming otherwise.
      if (mode !== "prompt" || !ask) return { action: "decline" };
      return readUrlRequest(request, ask, notify, completion);
    }
    if (mode === "decline") return { action: "decline" };
    if (mode === "defaults")
      return { action: "accept", content: schemaDefaults(request.requestedSchema) };
    if (!ask) return { action: "decline" };
    return readForm(request, ask, notify);
  };
}

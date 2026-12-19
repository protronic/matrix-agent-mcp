const registeredSecrets = new Map<string, number>();

/**
 * Register a value that must never appear in logs or tool responses.
 * The returned function unregisters this particular registration.
 */
export function registerSecret(value: string | undefined): () => void {
  if (!value) {
    return () => undefined;
  }

  registeredSecrets.set(value, (registeredSecrets.get(value) ?? 0) + 1);
  let registered = true;
  return () => {
    if (!registered) {
      return;
    }
    registered = false;
    const count = registeredSecrets.get(value);
    if (count === 1) {
      registeredSecrets.delete(value);
    } else if (count !== undefined) {
      registeredSecrets.set(value, count - 1);
    }
  };
}

/** Clear registrations, primarily for isolated tests. */
export function clearRegisteredSecrets(): void {
  registeredSecrets.clear();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace every registered secret in text. An optional list is useful for
 * pure callers and tests; registered secrets are always included as well.
 */
export function redact(text: string, additionalSecrets: readonly string[] = []): string {
  const secrets = new Set(
    [...registeredSecrets.keys(), ...additionalSecrets]
      .filter((secret) => secret.length > 0)
      .flatMap((secret) => {
        try {
          const encoded = encodeURIComponent(secret);
          return encoded === secret ? [secret] : [secret, encoded];
        } catch {
          // Lone surrogates cannot be URI-encoded; exact redaction still applies.
          return [secret];
        }
      }),
  );
  if (secrets.size === 0) {
    return text;
  }

  // A single alternation avoids repeatedly processing replacement text and
  // also handles secrets containing regular-expression metacharacters.
  const pattern = [...secrets]
    .sort((left, right) => right.length - left.length)
    .map(escapeRegExp)
    .join("|");
  return text.replace(new RegExp(pattern, "g"), "[redacted]");
}

/** Recursively redact strings in JSON-like tool result data. */
export function redactValue(
  value: unknown,
  additionalSecrets: readonly string[] = [],
): unknown {
  if (typeof value === "string") {
    return redact(value, additionalSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((nested) => redactValue(nested, additionalSecrets));
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      result[redact(key, additionalSecrets)] = redactValue(nested, additionalSecrets);
    }
    return result;
  }
  return value;
}

function writeLog(message: string): void {
  process.stderr.write(message.endsWith("\n") ? message : `${message}\n`);
}

/** Write one diagnostic message to stderr, never to stdout. */
export function log(message: string): void {
  writeLog(redact(message));
}

/**
 * Write exactly one normalized diagnostic line and return the text written.
 * Redact before and after normalization so whitespace cannot expose a secret.
 */
export function logSingleLine(message: string): string {
  const line = redact(redact(message).trim().replace(/\s+/g, " "));
  writeLog(line);
  return line;
}

/** Format an unknown thrown value without inspecting environment values. */
export function errorText(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

/** Write an error diagnostic to stderr with redaction applied. */
export function logError(error: unknown): void {
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
  log(text);
}

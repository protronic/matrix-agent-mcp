export const DEFAULT_MAX_DELIVERED_LENGTH = 4000;

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

/** Cut overlong text without splitting a surrogate pair and add a read hint. */
export function truncateForDelivery(
  text: string,
  maxLength = DEFAULT_MAX_DELIVERED_LENGTH,
): { text: string; truncated: boolean } {
  const limit = Math.max(0, Math.floor(maxLength));
  if (text.length <= limit) {
    return { text, truncated: false };
  }

  let end = limit;
  if (
    end > 0 &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }

  const hint =
    `[Message truncated; original length: ${text.length} characters. ` +
    "Read the full text with matrix_read.]";
  return { text: `${text.slice(0, end)}\n${hint}`, truncated: true };
}

/** Return whether the complete Matrix user ID is explicitly allowed. */
export function isAllowedSender(
  sender: string,
  allowedSenders: readonly string[],
): boolean {
  return allowedSenders.includes(sender);
}

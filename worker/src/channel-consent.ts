// Only the stored boolean for the delivery channel can authorize an external send.
export function hasChannelConsent(
  channel: 'email' | 'whatsapp' | 'internal',
  preferences: Record<string, unknown> | null | undefined
): boolean {
  if (channel === 'internal') return true
  return preferences?.[`${channel}_consent`] === true
}

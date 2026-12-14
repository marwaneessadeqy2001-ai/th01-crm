/**
 * Meta's limits for interactive (buttons / list) messages. Kept in its own
 * module so client components can import it without pulling server-only
 * code (meta-api.ts imports node:async_hooks via the outbound guard).
 */
export const INTERACTIVE_LIMITS = {
  maxButtons: 3,
  buttonTitleMaxLength: 20,
  maxListSections: 10,
  maxListRowsTotal: 10,
  listRowTitleMaxLength: 24,
  listRowDescriptionMaxLength: 72,
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
} as const

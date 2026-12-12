/**
 * Which network address Sentry receives with an error report. The browser's
 * reports go through our own route (app/lib/sentryTunnel.ts), which forwards
 * the report's bytes with a fixed header set; docs/sentry-data-audit.md,
 * "The connection, not the payload", and docs/privacy-inventory.md.
 */
export const SENTRY_ADDRESS_SENTENCE =
    "Error reports from your browser reach Sentry through this server, which forwards only the report itself: Sentry receives no cookie, session or network address of yours from the browser app and sees this server's address instead. The Word add-in sends its reports directly, so Sentry sees that device's address. Reports from the server itself carry this server's address.";

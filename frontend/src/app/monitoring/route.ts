// The browser's Sentry tunnel (src/app/lib/sentryTunnel.ts): forwards an
// error envelope's bytes, and nothing of the visitor's request, to this
// build's Sentry project.
import { configuredBrowserDsn, handleTunnelRequest } from "@/app/lib/sentryTunnel";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function tunnel(request: Request): Promise<Response> {
    return handleTunnelRequest(request, configuredBrowserDsn());
}

// Every method reaches the same check, which answers anything but POST
// with 405 (or 404 when there is no tunnel).
export { tunnel as POST, tunnel as GET, tunnel as PUT, tunnel as PATCH, tunnel as DELETE };

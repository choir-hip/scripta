import { NextResponse, type NextRequest } from "next/server";
import { chatClientEnabled } from "@/app/lib/chat/clientFlag";
import { readPublicSiteConfig, rootDestination } from "@/app/lib/publicSite";

// Acts on `/` (public landing gate) and `/chat*` (chat feature gate, design G.0).
// Next compiles a `/` matcher to also match `/index` and its data variants, so
// anything else passes through untouched.
//
// For `/`: with public pages off (the default), answers 307 to `/assistant`.
// With `PUBLIC_SITE_ENABLED=true`, visitors without a session cookie go on to
// `app/page.tsx`.
//
// For `/chat` and `/chat/*`: when `CHAT_CLIENT_ENABLED` is off, rewrites to
// `/_not-found` with HTTP 404 before `(pages)/layout.tsx` streams its loader,
// so no `/chat` client chunks are emitted and the HTTP status is a true 404.
export function proxy(request: NextRequest) {
    const { pathname } = request.nextUrl;
    if (pathname === "/chat" || pathname.startsWith("/chat/")) {
        if (chatClientEnabled()) return NextResponse.next();
        const notFoundUrl = request.nextUrl.clone();
        notFoundUrl.pathname = "/_not-found";
        notFoundUrl.search = "";
        const response = NextResponse.rewrite(notFoundUrl, { status: 404 });
        response.headers.set("Cache-Control", "no-store");
        return response;
    }

    if (pathname !== "/") return NextResponse.next();
    const config = readPublicSiteConfig();
    const names = request.cookies.getAll().map((cookie) => cookie.name);
    if (rootDestination(config, names) === "landing") return NextResponse.next();
    // Built from the request's own URL: Next requires an absolute URL here,
    // and turns a same-origin one back into a relative Location when it
    // answers, so the container's own address never reaches the visitor.
    const target = request.nextUrl.clone();
    target.pathname = "/assistant";
    target.search = "";
    const response = NextResponse.redirect(target, 307);
    response.headers.set("Cache-Control", "no-store");
    return response;
}

export const config = {
    matcher: ["/", "/chat", "/chat/:path*"],
};

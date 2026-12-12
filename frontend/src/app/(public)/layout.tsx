import type { ReactNode } from "react";
import { PublicShell } from "@/app/components/public/PublicShell";

// The public pages: privacy, terms, contact and account deletion
// (docs/public-pages.md). They render without a session and call no API.
export default function PublicLayout({ children }: { children: ReactNode }) {
    return <PublicShell>{children}</PublicShell>;
}

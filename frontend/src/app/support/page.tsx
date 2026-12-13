import { redirect } from "next/navigation";

// Support lives at /contact, which renders the configured operator contact
// address without requiring a session (docs/public-pages.md).
export default function SupportPage() {
    redirect("/contact");
}

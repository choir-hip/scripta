"use client";

import { AuthProvider } from "@/app/contexts/AuthContext";
import { UserProfileProvider } from "@/app/contexts/UserProfileContext";
import { MfaLoginGate } from "@/app/components/shared/MfaLoginGate";
import { useInputModality } from "@/app/hooks/useInputModality";

export function Providers({ children }: { children: React.ReactNode }) {
    useInputModality();
    return (
        <AuthProvider>
            <UserProfileProvider>
                <MfaLoginGate>{children}</MfaLoginGate>
            </UserProfileProvider>
        </AuthProvider>
    );
}

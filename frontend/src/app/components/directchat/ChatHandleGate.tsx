"use client";

import { useId, useState } from "react";
import { AtSign } from "lucide-react";
import { GlassCardUI } from "@/shared/ui/GlassCardUI";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { FieldLabel, FormTextInput } from "@/app/components/ui/form-field";
import { setMatrixChatHandle } from "@/app/lib/mikeApi";
import { userFacingApiError } from "@/app/lib/userFacingError";

const HANDLE_RE = /^[a-z0-9](?:[a-z0-9._-]{1,30}[a-z0-9])$/;

interface ChatHandleGateProps {
    serverName: string;
    onSaved: (handle: string) => void;
}

/**
 * First-run chat name gate. A handle is the unique server-local searchable
 * alias for the person's immutable Matrix account; it is chosen before the
 * encrypted session starts so people can find them in the directory.
 */
export function ChatHandleGate({ serverName, onSaved }: ChatHandleGateProps) {
    const inputId = useId();
    const helpId = useId();
    const [value, setValue] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);

    async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (saving) return;
        const normalized = value.trim().toLowerCase().replace(/^@/, "");
        if (!HANDLE_RE.test(normalized)) {
            setError(
                "Use 3–32 lowercase letters, numbers, dots, dashes or underscores, starting and ending with a letter or number.",
            );
            return;
        }
        setSaving(true);
        setError(null);
        try {
            const saved = await setMatrixChatHandle(normalized);
            if (!saved.handle) {
                setError("Could not save your chat name. Please try again.");
                return;
            }
            onSaved(saved.handle);
        } catch (err: unknown) {
            setError(
                userFacingApiError(
                    err,
                    "Could not save your chat name. Please try again.",
                ),
            );
        } finally {
            setSaving(false);
        }
    }

    return (
        <div className="flex h-full min-h-0 flex-1 items-center justify-center p-4">
            <div className="w-full max-w-md">
                <GlassCardUI>
                    <form
                        onSubmit={(event) => void handleSubmit(event)}
                        className="flex flex-col gap-4 p-6"
                    >
                        <div className="flex items-start gap-3">
                            <span
                                aria-hidden="true"
                                className="mt-0.5 shrink-0 text-gray-700"
                            >
                                <AtSign className="h-5 w-5" />
                            </span>
                            <div className="min-w-0 flex-1 space-y-1.5">
                                <h1 className="font-serif text-xl font-medium text-gray-900">
                                    Choose your chat name
                                </h1>
                                <p className="text-sm text-gray-600">
                                    People on this server can find you by this
                                    name. It becomes your visible name and
                                    cannot be reused by someone else.
                                </p>
                            </div>
                        </div>

                        <div>
                            <FieldLabel htmlFor={inputId}>
                                Chat name
                            </FieldLabel>
                            <div className="flex items-center gap-1.5">
                                <span
                                    aria-hidden="true"
                                    className="text-sm text-gray-500"
                                >
                                    @
                                </span>
                                <div className="min-w-0 flex-1">
                                    <FormTextInput
                                        id={inputId}
                                        value={value}
                                        onChange={(event) => {
                                            setValue(event.target.value);
                                            setError(null);
                                        }}
                                        placeholder="your.name"
                                        autoComplete="off"
                                        autoCapitalize="none"
                                        spellCheck={false}
                                        aria-describedby={helpId}
                                        disabled={saving}
                                    />
                                </div>
                                <span className="max-w-[45%] truncate text-xs text-gray-500">
                                    :{serverName}
                                </span>
                            </div>
                            <p
                                id={helpId}
                                className="mt-1.5 text-xs text-gray-500"
                            >
                                3–32 lowercase letters, numbers, dots, dashes or
                                underscores. You can still be reached by your
                                full chat address.
                            </p>
                        </div>

                        {error && (
                            <p
                                role="alert"
                                className="rounded-xl bg-red-50 px-3.5 py-2.5 text-xs text-red-700 [overflow-wrap:anywhere]"
                            >
                                {error}
                            </p>
                        )}

                        <div className="flex justify-end">
                            <PillButtonUI
                                type="submit"
                                tone="black"
                                size="sm"
                                disabled={saving || value.trim().length === 0}
                                loading={saving}
                            >
                                Continue to chat
                            </PillButtonUI>
                        </div>
                    </form>
                </GlassCardUI>
            </div>
        </div>
    );
}

"use client";

import { useEffect, useRef } from "react";
import { SkeletonLine } from "@/app/components/shared/TablePrimitive";
import { EMBED_IFRAME_SANDBOX } from "@/app/lib/chat/embeds/originPolicy";
import { cn } from "@/app/lib/utils";

export interface EmbedFrameHostProps {
    readonly url: string;
    readonly title: string;
    readonly isLoading: boolean;
    readonly onLoad: () => void;
    readonly onError: () => void;
}

/**
 * Sandboxed separate-origin iframe host for eligible `content`-class embeds (§E.5).
 * Strictly omits `allow-same-origin`, `allow-top-navigation`, `allow-popups`,
 * and registers no `postMessage` listeners.
 */
export function EmbedFrameHost({
    url,
    title,
    isLoading,
    onLoad,
    onError,
}: EmbedFrameHostProps) {
    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const onErrorRef = useRef(onError);

    useEffect(() => {
        onErrorRef.current = onError;
    }, [onError]);

    useEffect(() => {
        const el = iframeRef.current;
        if (!el) return;
        const handleError = () => onErrorRef.current();
        el.addEventListener("error", handleError);
        return () => el.removeEventListener("error", handleError);
    }, []);

    return (
        <div className="relative h-80 w-full rounded-lg bg-gray-100/70">
            {isLoading && (
                <div
                    role="status"
                    aria-label="Loading preview"
                    className="absolute inset-0 z-10 flex flex-col justify-center gap-3 rounded-lg bg-gray-50 p-4"
                >
                    <SkeletonLine className="h-3 w-2/3" />
                    <SkeletonLine className="h-3 w-5/6" />
                    <SkeletonLine className="h-3 w-1/2" />
                    <SkeletonLine className="h-24 w-full" />
                </div>
            )}
            <iframe
                ref={iframeRef}
                src={url}
                title={title}
                sandbox={EMBED_IFRAME_SANDBOX}
                referrerPolicy="no-referrer"
                loading="lazy"
                allow=""
                onLoad={onLoad}
                className={cn(
                    "h-full w-full rounded-lg border-0 bg-white",
                    isLoading && "opacity-0",
                )}
            />
        </div>
    );
}

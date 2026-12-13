"use client";

import { SkeletonLine } from "@/app/components/shared/TablePrimitive";
import { EMBED_MAX_IMAGE_DIMENSION } from "@/app/lib/chat/embeds/originPolicy";
import { cn } from "@/app/lib/utils";

export interface EmbedMediaHostProps {
    readonly mediaType: "image" | "video" | "audio";
    readonly url: string;
    readonly title: string;
    readonly isLoading: boolean;
    readonly onLoad: () => void;
    readonly onError: () => void;
}

const NO_REFERRER_MEDIA_ATTR = {
    referrerPolicy: "no-referrer",
} as Record<string, string>;

/**
 * Click-to-load native media host (`<img>`, `<video controls>`, `<audio controls>`).
 * Sends no referrer and no credentials (`crossOrigin` omitted per §E.4).
 */
export function EmbedMediaHost({
    mediaType,
    url,
    title,
    isLoading,
    onLoad,
    onError,
}: EmbedMediaHostProps) {
    if (mediaType === "image") {
        return (
            <div className="relative w-full rounded-lg bg-gray-100/70">
                {isLoading && (
                    <div
                        role="status"
                        aria-label="Loading image"
                        className="flex h-48 w-full flex-col justify-center gap-2 rounded-lg bg-gray-50 p-4"
                    >
                        <SkeletonLine className="h-full w-full rounded-md" />
                    </div>
                )}
                {/* eslint-disable-next-line @next/next/no-img-element -- untrusted click-to-load third-party HTTPS embed (§E.4) */}
                <img
                    src={url}
                    alt={title}
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    decoding="async"
                    onLoad={(event) => {
                        const img = event.currentTarget;
                        if (
                            img.naturalWidth > EMBED_MAX_IMAGE_DIMENSION ||
                            img.naturalHeight > EMBED_MAX_IMAGE_DIMENSION
                        ) {
                            onError();
                            return;
                        }
                        onLoad();
                    }}
                    onError={onError}
                    className={cn(
                        "max-h-80 w-auto max-w-full rounded-lg object-contain",
                        isLoading && "sr-only",
                    )}
                />
            </div>
        );
    }

    if (mediaType === "video") {
        return (
            <video
                src={url}
                controls
                preload="none"
                aria-label={title}
                onError={onError}
                className="max-h-80 w-full rounded-lg bg-gray-950"
                {...NO_REFERRER_MEDIA_ATTR}
            />
        );
    }

    return (
        <audio
            src={url}
            controls
            preload="none"
            aria-label={title}
            onError={onError}
            className="w-full"
            {...NO_REFERRER_MEDIA_ATTR}
        />
    );
}

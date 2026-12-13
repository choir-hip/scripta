import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../../../lib/db";
import { memoryDb } from "../../../__tests__/helpers/memoryDb";

const state = vi.hoisted(() => ({
    objects: new Map<string, Buffer>(),
}));

vi.mock("../../../lib/storage", () => {
    const toArrayBuffer = (b: Buffer) =>
        b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
    return {
        uploadFile: async (key: string, bytes: ArrayBuffer) => {
            state.objects.set(key, Buffer.from(bytes));
        },
        copyFile: async (from: string, to: string) => {
            const bytes = state.objects.get(from);
            if (!bytes) throw new Error(`no object ${from}`);
            state.objects.set(to, bytes);
        },
        headFile: async (key: string) => {
            const bytes = state.objects.get(key);
            return bytes ? { size: bytes.length, etag: null, contentType: null } : null;
        },
        downloadFile: async (key: string) => {
            const bytes = state.objects.get(key);
            return bytes ? toArrayBuffer(bytes) : null;
        },
        deleteFilesBestEffort: async (keys: string[]) => {
            for (const key of keys) state.objects.delete(key);
        },
    };
});

vi.mock("../../documents/documents.service", () => ({
    ensureDocumentAccess: async (documentId: string) => ({
        ok: true,
        doc: { id: documentId, project_id: "p1" },
        projectRole: "owner",
    }),
}));

vi.mock("../../../lib/audit", () => ({
    recordAudit: async () => undefined,
}));

import {
    createPublication,
    resolveOwnLivePublicationByUrl,
    revokePublication,
    updatePublication,
} from "../publications.service";
import { hashToken } from "../publications.shared";

const SUBDOMAIN_ENV = {
    PUBLISHING: "open",
    PUBLICATION_BASE_URL: "https://pub.example.com",
    PUBLICATION_SECRET: "x".repeat(40),
    FRONTEND_URL: "https://app.example.com",
} as NodeJS.ProcessEnv;

const PATH_ENV = {
    PUBLISHING: "open",
    PUBLICATION_BASE_URL: "https://pub.example.com/p/",
    PUBLICATION_URL_STYLE: "path",
    PUBLICATION_SECRET: "x".repeat(40),
    FRONTEND_URL: "https://app.example.com",
} as NodeJS.ProcessEnv;

let store: ReturnType<typeof memoryDb>;

function addVersion(
    documentId: string,
    versionId: string,
    versionNumber: number,
    filename: string,
    fileType: string,
    bytes: Buffer,
    extra: Record<string, unknown> = {},
) {
    const storagePath = `documents/u1/${documentId}/${versionId}-${filename}`;
    state.objects.set(storagePath, bytes);
    store.rows("document_versions").push({
        id: versionId,
        document_id: documentId,
        storage_path: storagePath,
        pdf_storage_path: null,
        version_number: versionNumber,
        filename,
        source: "upload",
        file_type: fileType,
        size_bytes: bytes.length,
        page_count: null,
        deleted_at: null,
        ...extra,
    });
}

function seedDocument(
    documentId: string,
    filename: string,
    fileType: string,
    bytes: Buffer,
    extra: Record<string, unknown> = {},
) {
    const versionId = `${documentId}-v1`;
    store.rows("documents").push({
        id: documentId,
        user_id: "u1",
        project_id: "p1",
        current_version_id: versionId,
        created_at: "2026-10-24T00:00:00Z",
    });
    addVersion(documentId, versionId, 1, filename, fileType, bytes, extra);
}

beforeEach(() => {
    state.objects.clear();
    store = memoryDb();
    process.env.PUBLICATION_SECRET = "x".repeat(40);
    seedDocument("article", "Field notes.html", "html", Buffer.from("<title>Field notes</title><p>hi</p>"));
    seedDocument("brief", "Brief.pdf", "pdf", Buffer.from("%PDF-1.7"));
    seedDocument("memo", "Memo.docx", "docx", Buffer.from("DOCX"), {
        pdf_storage_path: "documents/u1/memo/Memo.pdf",
    });
    state.objects.set("documents/u1/memo/Memo.pdf", Buffer.from("%PDF-memo"));
});

describe("resolveOwnLivePublicationByUrl", () => {
    it("resolves own live open HTML and PDF publications in subdomain and path styles without leaking tokens", async () => {
        const htmlPub = await createPublication(
            store.db,
            { userId: "u1", documentId: "article", audience: "public", expiresInDays: 30 },
            SUBDOMAIN_ENV,
        );
        if (!htmlPub.ok || !htmlPub.publication.url) throw new Error("expected html publication");

        const resolvedHtml = await resolveOwnLivePublicationByUrl(
            store.db,
            { userId: "u1", url: htmlPub.publication.url },
            SUBDOMAIN_ENV,
        );
        expect(resolvedHtml).toEqual({
            publicationId: htmlPub.publication.id,
            title: "Field notes",
            mimeType: "text/html",
            version: { n: 1, living: true },
            access: "open",
            urlStyle: "subdomain",
        });

        // Sub-path inside the site resolves its media MIME type; raw token and hash are never returned.
        const subImage = await resolveOwnLivePublicationByUrl(
            store.db,
            { userId: "u1", url: `${htmlPub.publication.url}chart.png` },
            SUBDOMAIN_ENV,
        );
        expect(subImage).toMatchObject({
            publicationId: htmlPub.publication.id,
            mimeType: "image/png",
            urlStyle: "subdomain",
        });

        const token = new URL(htmlPub.publication.url).hostname.split(".")[0];
        const serialized = JSON.stringify(resolvedHtml);
        expect(serialized).not.toContain(token);
        expect(serialized).not.toContain(hashToken(token));
        expect(Object.keys(resolvedHtml!).sort()).toEqual([
            "access",
            "mimeType",
            "publicationId",
            "title",
            "urlStyle",
            "version",
        ]);

        const pdfPub = await createPublication(
            store.db,
            { userId: "u1", documentId: "memo", audience: "public", followDocument: false },
            PATH_ENV,
        );
        if (!pdfPub.ok || !pdfPub.publication.url) throw new Error("expected pdf publication");

        const resolvedPdf = await resolveOwnLivePublicationByUrl(
            store.db,
            { userId: "u1", url: pdfPub.publication.url },
            PATH_ENV,
        );
        expect(resolvedPdf).toEqual({
            publicationId: pdfPub.publication.id,
            title: "Memo",
            mimeType: "application/pdf",
            version: { n: 1, living: false },
            access: "open",
            urlStyle: "path",
        });
    });

    it("marks password-protected and sign-in-required links as gated", async () => {
        const pwPub = await createPublication(
            store.db,
            {
                userId: "u1",
                documentId: "article",
                audience: "password",
                password: "maple-river-lamp-stone",
            },
            SUBDOMAIN_ENV,
        );
        if (!pwPub.ok || !pwPub.publication.url) throw new Error("expected pw publication");
        expect(
            await resolveOwnLivePublicationByUrl(
                store.db,
                { userId: "u1", url: pwPub.publication.url },
                SUBDOMAIN_ENV,
            ),
        ).toMatchObject({ access: "gated" });

        const signInPub = await createPublication(
            store.db,
            {
                userId: "u1",
                documentId: "brief",
                audience: "public",
                requireSignIn: true,
            },
            SUBDOMAIN_ENV,
        );
        if (!signInPub.ok || !signInPub.publication.url) throw new Error("expected sign-in publication");
        expect(
            await resolveOwnLivePublicationByUrl(
                store.db,
                { userId: "u1", url: signInPub.publication.url },
                SUBDOMAIN_ENV,
            ),
        ).toEqual({
            publicationId: signInPub.publication.id,
            title: "Brief",
            mimeType: "application/pdf",
            version: { n: 1, living: true },
            access: "gated",
            urlStyle: "subdomain",
        });
    });

    it("tracks the current document version for living links and keeps the frozen version for frozen links", async () => {
        const livingPub = await createPublication(
            store.db,
            { userId: "u1", documentId: "article", audience: "public", followDocument: true },
            SUBDOMAIN_ENV,
        );
        const frozenPub = await createPublication(
            store.db,
            { userId: "u1", documentId: "article", audience: "public", followDocument: false },
            SUBDOMAIN_ENV,
        );
        if (!livingPub.ok || !livingPub.publication.url || !frozenPub.ok || !frozenPub.publication.url) {
            throw new Error("expected publications");
        }

        // Advance document to v2 (a PDF).
        addVersion("article", "article-v2", 2, "Field notes.pdf", "pdf", Buffer.from("%PDF-2"));
        store.rows("documents").find((d) => d.id === "article")!.current_version_id = "article-v2";

        expect(
            await resolveOwnLivePublicationByUrl(
                store.db,
                { userId: "u1", url: livingPub.publication.url },
                SUBDOMAIN_ENV,
            ),
        ).toMatchObject({
            mimeType: "application/pdf",
            version: { n: 2, living: true },
        });

        expect(
            await resolveOwnLivePublicationByUrl(
                store.db,
                { userId: "u1", url: frozenPub.publication.url },
                SUBDOMAIN_ENV,
            ),
        ).toMatchObject({
            mimeType: "text/html",
            version: { n: 1, living: false },
        });

        // Freeze the living publication at v2, then move document to v3: frozen copy stays at v2.
        await updatePublication(
            store.db,
            { userId: "u1", publicationId: livingPub.publication.id, followDocument: false },
            SUBDOMAIN_ENV,
        );
        addVersion("article", "article-v3", 3, "Field notes.html", "html", Buffer.from("<p>v3</p>"));
        store.rows("documents").find((d) => d.id === "article")!.current_version_id = "article-v3";

        expect(
            await resolveOwnLivePublicationByUrl(
                store.db,
                { userId: "u1", url: livingPub.publication.url },
                SUBDOMAIN_ENV,
            ),
        ).toMatchObject({
            mimeType: "application/pdf",
            version: { n: 2, living: false },
        });
    });

    it("refuses another user's publication indistinguishably from unknown, revoked, expired, or non-content-origin URLs", async () => {
        const made = await createPublication(
            store.db,
            { userId: "u1", documentId: "article", audience: "public", expiresInDays: 7 },
            SUBDOMAIN_ENV,
        );
        if (!made.ok || !made.publication.url) throw new Error("expected publication");
        const url = made.publication.url;

        // Another user cannot resolve it (returns null, identical to unknown token).
        const otherUser = await resolveOwnLivePublicationByUrl(
            store.db,
            { userId: "u2", url },
            SUBDOMAIN_ENV,
        );
        const unknown = await resolveOwnLivePublicationByUrl(
            store.db,
            { userId: "u1", url: "https://aaaaaaaaaaaaaaaaaaaaaaaaaa.pub.example.com/" },
            SUBDOMAIN_ENV,
        );
        expect(otherUser).toBeNull();
        expect(unknown).toBeNull();
        expect(otherUser).toEqual(unknown);

        // Non-content-origin, malformed, wrong scheme/port/style, internal routes, traversal, and publishing off are refused.
        for (const badUrl of [
            "https://app.example.com/documents/article",
            "https://evil.example.com/",
            url.replace("https://", "http://"),
            url.replace(".pub.example.com", ".pub.example.com:8443"),
            "https://user:pass@" + url.slice("https://".length),
            `https://pub.example.com/${new URL(url).hostname.split(".")[0]}/`,
            `${url}__unlock`,
            `${url}__grant?g=123`,
            `${url}sub/..%2fsecret`,
            `${url}%zz`,
            "not a url",
            "",
        ]) {
            expect(
                await resolveOwnLivePublicationByUrl(store.db, { userId: "u1", url: badUrl }, SUBDOMAIN_ENV),
            ).toBeNull();
        }
        expect(
            await resolveOwnLivePublicationByUrl(
                store.db,
                { userId: "u1", url },
                { ...SUBDOMAIN_ENV, PUBLISHING: "off" },
            ),
        ).toBeNull();

        // Expired link is refused.
        const expiresAt = Date.parse(made.publication.expires_at!);
        expect(
            await resolveOwnLivePublicationByUrl(store.db, { userId: "u1", url }, SUBDOMAIN_ENV, expiresAt),
        ).toBeNull();

        // Revoked link is refused.
        await revokePublication(store.db, "u1", undefined, made.publication.id, SUBDOMAIN_ENV);
        expect(
            await resolveOwnLivePublicationByUrl(store.db, { userId: "u1", url }, SUBDOMAIN_ENV),
        ).toBeNull();
    });

    it("fails closed if the database returns an error", async () => {
        const made = await createPublication(
            store.db,
            { userId: "u1", documentId: "article", audience: "public" },
            SUBDOMAIN_ENV,
        );
        if (!made.ok || !made.publication.url) throw new Error("expected publication");

        const brokenDb = {
            from: () => ({
                select: () => ({
                    eq: () => ({
                        eq: () => ({
                            maybeSingle: async () => ({ data: null, error: { message: "db down" } }),
                        }),
                    }),
                }),
            }),
        } as unknown as Db;

        expect(
            await resolveOwnLivePublicationByUrl(brokenDb, { userId: "u1", url: made.publication.url }, SUBDOMAIN_ENV),
        ).toBeNull();
    });
});

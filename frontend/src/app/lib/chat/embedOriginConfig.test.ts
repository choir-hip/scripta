import { describe, expect, it } from "vitest";
import { readEmbedOriginConfig } from "./embedOriginConfig";

describe("readEmbedOriginConfig", () => {
    it("returns null config fields when environment variables are unset or invalid", () => {
        expect(readEmbedOriginConfig({})).toEqual({
            contentBaseUrl: null,
            contentUrlStyle: null,
            ownOrigin: null,
        });

        expect(
            readEmbedOriginConfig({
                PUBLICATION_BASE_URL: "http://insecure.example.com",
                PUBLICATION_URL_STYLE: "path",
                FRONTEND_URL: "ftp://app.example.com",
            }),
        ).toEqual({
            contentBaseUrl: null,
            contentUrlStyle: null,
            ownOrigin: null,
        });

        expect(
            readEmbedOriginConfig({
                PUBLICATION_BASE_URL: "https://user:pass@pub.example.com",
                FRONTEND_URL: "not-a-url",
            }),
        ).toEqual({
            contentBaseUrl: null,
            contentUrlStyle: null,
            ownOrigin: null,
        });

        expect(
            readEmbedOriginConfig({
                PUBLICATION_BASE_URL: "not-a-url",
            }),
        ).toEqual({
            contentBaseUrl: null,
            contentUrlStyle: null,
            ownOrigin: null,
        });
    });

    it("parses subdomain and path content origins and app ownOrigin", () => {
        expect(
            readEmbedOriginConfig({
                PUBLICATION_BASE_URL: "  https://pub.example.com/  ",
                FRONTEND_URL: "https://app.example.com/chat",
            }),
        ).toEqual({
            contentBaseUrl: "https://pub.example.com",
            contentUrlStyle: "subdomain",
            ownOrigin: "https://app.example.com",
        });

        expect(
            readEmbedOriginConfig({
                PUBLICATION_BASE_URL: "https://pub.example.com/p/",
                PUBLICATION_URL_STYLE: " PATH ",
                FRONTEND_URL: "http://localhost:3100",
            }),
        ).toEqual({
            contentBaseUrl: "https://pub.example.com/p",
            contentUrlStyle: "path",
            ownOrigin: "http://localhost:3100",
        });
    });
});

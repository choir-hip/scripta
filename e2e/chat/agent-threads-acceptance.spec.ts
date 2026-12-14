import crypto from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
    PNG_1X1_BYTES,
    attachMatrixTokenCapture,
    createAgentWasmCryptoPort,
    drainQueuedAgentDeliveries,
    listAgentInboundSessions,
    loadBackendRuntime,
    matrixClientFetch,
    seedAlicePublication,
} from "./agentHelpers";
import {
    acceptChatTermsIfPrompted,
    assertNoTestDoubleInNextBuild,
    createStockMatrixClient,
    ensureConfirmedUser,
    readMatrixAccount,
    requiredEnv,
    stockSyncOnce,
} from "./helpers";

function conversationsAside(page: Page): Locator {
    return page.getByRole("complementary", { name: "Conversations" });
}

async function waitForChatReady(page: Page): Promise<void> {
    await acceptChatTermsIfPrompted(page);
    await expect(conversationsAside(page).getByRole("button", { name: "New chat" })).toBeVisible({ timeout: 45_000 });
}

async function signInAndOpenChatWithTokenCapture(
    browser: Parameters<typeof test>[0] extends never ? never : import("@playwright/test").Browser,
    baseURL: string,
    email: string,
    password: string,
    matrixBaseUrl: string,
): Promise<{
    context: import("@playwright/test").BrowserContext;
    page: Page;
    getMatrixToken: () => string;
}> {
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    const getMatrixToken = attachMatrixTokenCapture(page, matrixBaseUrl);
    await page.goto("/login");
    await page.fill("#email", email);
    await page.fill("#password", password);
    await page.click('button[type="submit"]');
    await page.waitForURL(/\/assistant/, { timeout: 30_000 });
    await page.goto("/chat");
    return { context, page, getMatrixToken };
}

async function sendRoomMessage(page: Page, text: string): Promise<void> {
    const composer = page.getByRole("textbox", { name: "Message" });
    const sendBtn = page.getByRole("button", { name: "Send message" });
    await expect(composer).toBeEnabled({ timeout: 20_000 });
    await expect(async () => {
        await composer.fill(text);
        await expect(composer).toHaveValue(text);
        await expect(sendBtn).toBeEnabled();
    }).toPass({ timeout: 20_000 });
    await sendBtn.click();
    await expect(page.getByText(text, { exact: true })).toBeVisible({ timeout: 30_000 });
}

async function addFederatedOrExactUser(page: Page, userId: string): Promise<void> {
    const addressInput = page.getByPlaceholder("@name:their-server");
    await addressInput.fill(userId);
    await page.getByRole("button", { name: "Look up" }).click();

    const removeBtn = page.getByRole("button", { name: `Remove ${userId}` });
    const addAnywayBtn = page.getByRole("button", { name: "Add anyway" });
    await expect(removeBtn.or(addAnywayBtn)).toBeVisible({ timeout: 20_000 });
    if (await addAnywayBtn.isVisible()) {
        await addAnywayBtn.click();
        await expect(removeBtn).toBeVisible({ timeout: 10_000 });
    }
}

async function findJoinedRoomIdByName(
    matrixBaseUrl: string,
    accessToken: string,
    roomName: string,
): Promise<string> {
    const joinedRes = await matrixClientFetch(matrixBaseUrl, accessToken, "/_matrix/client/v3/joined_rooms");
    expect(joinedRes.status).toBe(200);
    const { joined_rooms: roomIds } = (await joinedRes.json()) as { joined_rooms: string[] };
    for (const roomId of roomIds) {
        const stateRes = await matrixClientFetch(
            matrixBaseUrl,
            accessToken,
            `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.name/`,
        );
        if (stateRes.ok) {
            const stateJson = (await stateRes.json()) as { name?: string };
            if (stateJson.name === roomName) return roomId;
        }
    }
    throw new Error(`Could not find joined room named "${roomName}"`);
}

async function apiJsonOnPage<T>(
    page: Page,
    apiPath: string,
    init: { method?: string; body?: unknown },
): Promise<{ status: number; json: T }> {
    return page.evaluate(
        async ({ p, method, body }) => {
            const res = await fetch(p, {
                method: method ?? "GET",
                credentials: "include",
                headers: body !== undefined ? { "content-type": "application/json" } : undefined,
                body: body !== undefined ? JSON.stringify(body) : undefined,
            });
            const json = (await res.json().catch(() => null)) as T;
            return { status: res.status, json };
        },
        { p: apiPath, method: init.method, body: init.body },
    );
}

test.describe("Mission 21 S6 E1 two-home real-crypto agent-threads acceptance", () => {
    test("satisfies all seven S6 §G.1 acceptance invariants across two homes", async ({ browser }) => {
        test.setTimeout(360_000);

        const homeAUrl = requiredEnv("CHAT_E2E_HOME_A_URL");
        const homeBUrl = requiredEnv("CHAT_E2E_HOME_B_URL");
        const matrixAUrl = requiredEnv("CHAT_E2E_MATRIX_A_URL");
        const matrixBUrl = requiredEnv("CHAT_E2E_MATRIX_B_URL");
        const matrixState = requiredEnv("CHAT_E2E_MATRIX_STATE");
        const nextDir = requiredEnv("CHAT_E2E_FRONTEND_NEXT_DIR");
        const pubBaseUrl = requiredEnv("CHAT_E2E_PUBLICATION_BASE_URL");
        const pubHostSuffix = new URL(pubBaseUrl).hostname.toLowerCase();

        // ── Bundle guard: zero test doubles anywhere in production .next/ ────
        const bundleCheck = assertNoTestDoubleInNextBuild(nextDir);
        console.log(`[S6 E1] bundle guard ok (${bundleCheck.fileCount} files scanned)`);

        const runtime = loadBackendRuntime();
        const runTag = crypto.randomBytes(4).toString("hex");
        const password = "E2eChatPass1!";
        const aliceEmail = `alice-s6-${runTag}@mike.local`;
        const bobEmail = `bob-s6-${runTag}@mike.local`;
        const groupName = `Agent Thread ${runTag}`;
        const offboardGroupName = `Offboard Thread ${runTag}`;
        const agentProfileSentinel = `AGENT_PROFILE_DISPLAY_SENTINEL_${runTag}`;

        const aliceAppUserId = await ensureConfirmedUser(aliceEmail, password);
        await ensureConfirmedUser(bobEmail, password);

        const aliceSession = await signInAndOpenChatWithTokenCapture(
            browser,
            homeAUrl,
            aliceEmail,
            password,
            matrixAUrl,
        );
        const bobSession = await signInAndOpenChatWithTokenCapture(
            browser,
            homeBUrl,
            bobEmail,
            password,
            matrixBUrl,
        );
        const alicePage = aliceSession.page;
        const bobPage = bobSession.page;

        let gateway: Awaited<ReturnType<typeof runtime.createAgentGateway>> | null = null;
        let agentPortRef: Awaited<ReturnType<typeof createAgentWasmCryptoPort>> | null = null;

        try {
            await waitForChatReady(alicePage);
            await waitForChatReady(bobPage);

            const aliceAccount = await readMatrixAccount(alicePage);
            const bobAccount = await readMatrixAccount(bobPage);
            expect(aliceAccount.user_id).toMatch(/^@p[a-z2-7]{20}:home-a\.test$/);
            expect(bobAccount.user_id).toMatch(/^@p[a-z2-7]{20}:home-b\.test$/);
            const aliceUserId = aliceAccount.user_id!;
            const bobUserId = bobAccount.user_id!;
            const aliceMatrixToken = aliceSession.getMatrixToken();

            // Give Alice a clean displayname before creating rooms so m.room.member carries "Alice" across homes.
            const profileRes = await matrixClientFetch(
                matrixAUrl,
                aliceMatrixToken,
                `/_matrix/client/v3/profile/${encodeURIComponent(aliceUserId)}/displayname`,
                { method: "PUT", body: JSON.stringify({ displayname: "Alice" }) },
            );
            expect(profileRes.status).toBe(200);

            // Provision Alice's private-agent principal on home A and bootstrap its real WasmCrypto gateway.
            const provisioned = await runtime.provisionAgentPrincipal(runtime.db, {
                ownerUserId: aliceAppUserId,
                runtime: "private-agent",
            });
            expect(provisioned.ok).toBe(true);
            if (!provisioned.ok) throw new Error("Failed to provision agent principal");

            const principalId = provisioned.data.principal.id;
            const agentUserId = provisioned.data.userId;
            expect(agentUserId).toMatch(runtime.agentUserIdRegex);

            // Set an unmistakable sentinel profile displayname on the agent in Synapse to prove UI never renders it.
            const adminProfRes = await fetch(
                `${matrixAUrl}/_synapse/admin/v2/users/${encodeURIComponent(agentUserId)}`,
                {
                    method: "PUT",
                    headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${runtime.homeA.adminAccessToken}`,
                    },
                    body: JSON.stringify({ displayname: agentProfileSentinel }),
                },
            );
            expect(adminProfRes.status).toBe(200);

            const loginMinted = await runtime.mintAgentLoginToken(runtime.db, {
                principalId,
                ownerUserId: aliceAppUserId,
            });
            expect(loginMinted.ok).toBe(true);
            if (!loginMinted.ok) throw new Error("Failed to mint agent login token");

            const agentClient = runtime.createAgentMatrixClient({
                homeserverUrl: matrixAUrl,
                agentUserId,
            });
            agentPortRef = await createAgentWasmCryptoPort(agentClient);
            gateway = runtime.createAgentGateway({
                db: runtime.db,
                principalId,
                agentUserId,
                ownerUserId: aliceAppUserId,
                ownerMatrixUserId: aliceUserId,
                runtime: "private-agent",
                client: agentClient,
                port: agentPortRef.port,
                pool: runtime.pool,
                ownOrigin: homeAUrl,
            });

            const boot = await gateway.bootstrap({
                loginToken: loginMinted.data.loginToken,
                storeName: null,
                passphrase: null,
            });
            expect(boot.ok).toBe(true);
            const agentMachine = agentPortRef.getMachine();
            const agentCurveKey = agentMachine.identityKeys.curve25519.toBase64();

            // Alice creates a federated group room with Bob; Bob accepts.
            await conversationsAside(alicePage).getByRole("button", { name: "New chat" }).click();
            await alicePage.getByRole("button", { name: "Group room" }).click();
            await alicePage.getByPlaceholder("Group name (optional)").fill(groupName);
            await addFederatedOrExactUser(alicePage, bobUserId);
            await alicePage.getByRole("button", { name: "Create group" }).click();
            await expect(alicePage.getByRole("heading", { name: groupName })).toBeVisible({ timeout: 30_000 });

            const bobInvites = bobPage.getByRole("region", { name: "Invites" });
            await expect(bobInvites).toBeVisible({ timeout: 30_000 });
            await bobInvites.getByRole("button", { name: "Accept" }).click();
            await expect(bobPage.getByRole("heading", { name: groupName })).toBeVisible({ timeout: 30_000 });

            const groupRoomId = await findJoinedRoomIdByName(matrixAUrl, aliceMatrixToken, groupName);

            // ── Check 3: @agent and @bot in composer do nothing ─────────────
            const composer = alicePage.getByRole("textbox", { name: "Message" });
            await composer.click();
            await composer.pressSequentially("@agent");
            await expect(alicePage.getByRole("listbox")).toHaveCount(0);
            await expect(alicePage.getByRole("option")).toHaveCount(0);
            await composer.fill("");
            await composer.pressSequentially("@bot");
            await expect(alicePage.getByRole("listbox")).toHaveCount(0);
            await expect(alicePage.getByRole("option")).toHaveCount(0);
            const mentionPlainText = `@agent @bot inert mention check ${runTag}`;
            await sendRoomMessage(alicePage, mentionPlainText);
            await expect(bobPage.getByText(mentionPlainText, { exact: true })).toBeVisible({ timeout: 30_000 });
            console.log("[S6 E1 Check 3] @agent and @bot in composer remain inert plain text");

            // Mint pending grant -> write x.agent.grant -> invite agent -> gateway joins & activates grant.
            const grantRes = await apiJsonOnPage<{ grant: { id: string; state: string } }>(
                alicePage,
                "/api/agent-threads/grants",
                {
                    method: "POST",
                    body: {
                        principalId,
                        roomId: groupRoomId,
                        label: "S6 Acceptance Room",
                        kinds: ["document", "image", "video", "audio", "interactive_code", "external"],
                        standing: true,
                    },
                },
            );
            expect(grantRes.status, JSON.stringify(grantRes.json)).toBe(201);
            const grantId = grantRes.json.grant.id;

            const setGrantRes = await matrixClientFetch(
                matrixAUrl,
                aliceMatrixToken,
                `/_matrix/client/v3/rooms/${encodeURIComponent(groupRoomId)}/state/x.agent.grant/${encodeURIComponent(aliceUserId)}`,
                { method: "PUT", body: JSON.stringify({ v: 1, agents: [agentUserId] }) },
            );
            expect(setGrantRes.status).toBe(200);

            const inviteAgentRes = await matrixClientFetch(
                matrixAUrl,
                aliceMatrixToken,
                `/_matrix/client/v3/rooms/${encodeURIComponent(groupRoomId)}/invite`,
                { method: "POST", body: JSON.stringify({ user_id: agentUserId }) },
            );
            expect(inviteAgentRes.status).toBe(200);

            let activated = false;
            for (let attempt = 0; attempt < 6; attempt += 1) {
                const syncRes = await gateway.sync({ timeoutMs: 200 });
                expect(syncRes.ok).toBe(true);
                if (syncRes.ok && syncRes.summary.activatedRoomIds.includes(groupRoomId)) {
                    activated = true;
                    break;
                }
            }
            expect(activated).toBe(true);

            // Verify Agents section on Alice and Bob shows "Agent of Alice" and never the agent profile sentinel.
            for (const page of [alicePage, bobPage]) {
                await page.getByRole("button", { name: "Members", exact: true }).click();
                const agentsSection = page.getByRole("region", { name: "Agents" });
                await expect(agentsSection.getByText("Agents (1)")).toBeVisible({ timeout: 30_000 });
                await expect(agentsSection.getByText("Agent of Alice")).toBeVisible({ timeout: 20_000 });
                await expect(agentsSection.getByText(agentUserId)).toBeVisible();
                await expect(agentsSection.getByText("Private agent")).toBeVisible();
                await expect(agentsSection.getByText("Not verified")).toBeVisible();
                await expect(agentsSection.getByText(`matrix:roomid/${groupRoomId.slice(1)}`)).toBeVisible();
                await expect(page.getByText(agentProfileSentinel)).toHaveCount(0);
                await page.getByRole("button", { name: "Members", exact: true }).click();
            }

            // Invite unmodified stock client (Check 5 setup).
            const stock = await createStockMatrixClient(matrixAUrl, matrixState, "home-a", `stock_${runTag}`);
            await stockSyncOnce(matrixAUrl, stock, 0);
            const stockInviteRes = await matrixClientFetch(
                matrixAUrl,
                aliceMatrixToken,
                `/_matrix/client/v3/rooms/${encodeURIComponent(groupRoomId)}/invite`,
                { method: "POST", body: JSON.stringify({ user_id: stock.userId }) },
            );
            expect(stockInviteRes.status).toBe(200);

            let stockInvitedRoom: string | null = null;
            for (let i = 0; i < 20; i += 1) {
                const s = await stockSyncOnce(matrixAUrl, stock, 500);
                const inv = (s.rooms as { invite?: Record<string, unknown> } | undefined)?.invite ?? {};
                const ids = Object.keys(inv);
                if (ids.length > 0) {
                    stockInvitedRoom = ids[0]!;
                    break;
                }
            }
            expect(stockInvitedRoom).toBe(groupRoomId);
            const stockJoinRes = await matrixClientFetch(
                matrixAUrl,
                stock.accessToken,
                `/_matrix/client/v3/join/${encodeURIComponent(groupRoomId)}`,
                { method: "POST", body: "{}" },
            );
            expect(stockJoinRes.status).toBe(200);

            await expect(alicePage.getByRole("region", { name: groupName }).getByText("4 members")).toBeVisible({
                timeout: 30_000,
            });
            await expect(bobPage.getByRole("region", { name: groupName }).getByText("4 members")).toBeVisible({
                timeout: 30_000,
            });

            // ── Check 4 (part 1): Multi-message human conversation -> 0 human inbound keys in agent store ──
            const humanMessages = [
                `human-secret-a1-${runTag}`,
                `human-secret-b1-${runTag}`,
                `human-secret-a2-${runTag}`,
                `human-secret-b2-${runTag}`,
            ];
            await sendRoomMessage(alicePage, humanMessages[0]!);
            await expect(bobPage.getByText(humanMessages[0]!, { exact: true })).toBeVisible({ timeout: 30_000 });
            await sendRoomMessage(bobPage, humanMessages[1]!);
            await expect(alicePage.getByText(humanMessages[1]!, { exact: true })).toBeVisible({ timeout: 30_000 });
            await sendRoomMessage(alicePage, humanMessages[2]!);
            await expect(bobPage.getByText(humanMessages[2]!, { exact: true })).toBeVisible({ timeout: 30_000 });
            await sendRoomMessage(bobPage, humanMessages[3]!);
            await expect(alicePage.getByText(humanMessages[3]!, { exact: true })).toBeVisible({ timeout: 30_000 });

            const syncAfterHumans = await gateway.sync({ timeoutMs: 200 });
            expect(syncAfterHumans.ok).toBe(true);

            const preDeliveryKeyCounts = await agentMachine.roomKeyCounts();
            expect(preDeliveryKeyCounts.total).toBe(0);
            expect(preDeliveryKeyCounts.backedUp).toBe(0);
            expect(await listAgentInboundSessions(agentMachine)).toEqual([]);

            // Fetch every human encrypted event from Synapse and confirm agentPort cannot decrypt any of them.
            const msgsRes = await matrixClientFetch(
                matrixAUrl,
                aliceMatrixToken,
                `/_matrix/client/v3/rooms/${encodeURIComponent(groupRoomId)}/messages?dir=b&limit=50`,
            );
            expect(msgsRes.status).toBe(200);
            const msgsJson = (await msgsRes.json()) as {
                chunk?: Array<{
                    event_id: string;
                    sender: string;
                    type: string;
                    origin_server_ts: number;
                    content: Record<string, unknown>;
                }>;
            };
            const humanEncryptedEvents = (msgsJson.chunk ?? []).filter(
                (ev) => ev.type === "m.room.encrypted" && ev.sender !== agentUserId,
            );
            expect(humanEncryptedEvents.length).toBeGreaterThanOrEqual(4);
            for (const ev of humanEncryptedEvents) {
                const dec = await agentPortRef.port.decryptRoomEvent({
                    roomId: groupRoomId,
                    event: {
                        event_id: ev.event_id,
                        sender: ev.sender,
                        origin_server_ts: ev.origin_server_ts,
                        room_id: groupRoomId,
                        type: ev.type,
                        content: ev.content,
                    },
                });
                expect(dec).toEqual({
                    ok: true,
                    value: {
                        kind: "undecryptable",
                        eventId: ev.event_id,
                        reason: "missing-key",
                        withheldCode: null,
                    },
                });
            }
            console.log(
                `[S6 E1 Check 4] Agent store has 0 room keys after ${humanEncryptedEvents.length} human encrypted messages`,
            );

            // ── Check 2a: Delivery API & AgentMatrixClient refuse prose ───────
            const credRes = await apiJsonOnPage<{ credential: { id: string }; token: string }>(
                alicePage,
                `/api/agent-threads/principals/${encodeURIComponent(principalId)}/credentials`,
                { method: "POST", body: { label: "E2E runtime" } },
            );
            expect(credRes.status, JSON.stringify(credRes.json)).toBe(201);
            const deliveryToken = credRes.json.token;
            expect(deliveryToken.startsWith("atc_")).toBe(true);

            for (const badPayload of [
                { type: "m.room.message", msgtype: "m.text", body: "Prose must fail" },
                {
                    grantId,
                    txnId: `bad_extra_${runTag}`,
                    kind: "external",
                    url: "https://external.chat-e2e.test/ok",
                    title: "Ok",
                    body: "Sneaky prose field",
                },
                {
                    grantId,
                    txnId: `bad_http_${runTag}`,
                    kind: "external",
                    url: "http://localhost/private",
                    title: "Bad URL",
                },
            ]) {
                const badRes = await fetch(`${homeAUrl}/api/agent-threads/deliver`, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${deliveryToken}`,
                    },
                    body: JSON.stringify(badPayload),
                });
                expect(badRes.status).toBe(400);
            }
            for (const forbiddenMethod of [
                "sendMessage",
                "sendText",
                "sendPlaintext",
                "sendEvent",
                "getMessages",
                "readMessages",
                "uploadMedia",
                "previewUrl",
            ]) {
                expect(forbiddenMethod in agentClient).toBe(false);
            }
            console.log("[S6 E1 Check 2a] Delivery API and AgentMatrixClient refused non-DeliverEmbed / prose payloads");

            // ── Check 1 & Check 7: Deliver all 6 embed kinds, 0 arrival requests, click-to-load ──
            const interactivePub = await seedAlicePublication(runtime, {
                ownerUserId: aliceAppUserId,
                filename: "interactive-brief.html",
                fileType: "html",
                versionNumber: 3,
            });
            const documentPub = await seedAlicePublication(runtime, {
                ownerUserId: aliceAppUserId,
                filename: "security-memo.pdf",
                fileType: "pdf",
                versionNumber: 2,
            });

            const aliceEmbedRequests: Array<{ url: string; headers: Record<string, string> }> = [];
            const bobEmbedRequests: Array<{ url: string; headers: Record<string, string> }> = [];

            const attachEmbedRequestCapture = async (
                page: Page,
                sink: Array<{ url: string; headers: Record<string, string> }>,
                allowedFrameOrigin: string,
            ) => {
                page.on("request", (req) => {
                    const url = req.url();
                    if (!url.startsWith("https://")) return;
                    const host = new URL(url).hostname.toLowerCase();
                    if (
                        host === pubHostSuffix ||
                        host.endsWith(`.${pubHostSuffix}`) ||
                        host.endsWith(".chat-e2e.test")
                    ) {
                        sink.push({ url, headers: req.headers() });
                    }
                });
                await page.route(`https://*.${pubHostSuffix}/**`, async (route) => {
                    await route.fulfill({
                        status: 200,
                        contentType: "text/html",
                        headers: {
                            "Content-Security-Policy": `default-src 'self' https: data: blob:; script-src 'self' 'unsafe-inline' https:; object-src 'none'; frame-ancestors ${allowedFrameOrigin}`,
                        },
                        body: "<!doctype html><html><body><h1>Interactive Publication Content</h1></body></html>",
                    });
                });
                await page.route("https://media.chat-e2e.test/**", async (route) => {
                    await route.fulfill({
                        status: 200,
                        contentType: "image/png",
                        body: PNG_1X1_BYTES,
                    });
                });
                await page.route("https://external.chat-e2e.test/**", async (route) => {
                    await route.fulfill({
                        status: 200,
                        contentType: "text/plain",
                        body: "ok",
                    });
                });
            };

            await attachEmbedRequestCapture(alicePage, aliceEmbedRequests, homeAUrl);
            await attachEmbedRequestCapture(bobPage, bobEmbedRequests, homeBUrl);

            const embedDeliveries = [
                {
                    kind: "document" as const,
                    url: documentPub.url,
                    expectedTitle: documentPub.title,
                    expectedHost: new URL(documentPub.url).hostname.toLowerCase(),
                },
                {
                    kind: "interactive_code" as const,
                    url: interactivePub.url,
                    expectedTitle: interactivePub.title,
                    expectedHost: new URL(interactivePub.url).hostname.toLowerCase(),
                },
                {
                    kind: "image" as const,
                    url: `https://media.chat-e2e.test/diagram-${runTag}.png`,
                    title: `Architecture Diagram ${runTag}`,
                    mimeType: "image/png",
                    sizeBytes: 1234,
                    expectedTitle: `Architecture Diagram ${runTag}`,
                    expectedHost: "media.chat-e2e.test",
                },
                {
                    kind: "video" as const,
                    url: `https://media.chat-e2e.test/walkthrough-${runTag}.mp4`,
                    title: `System Walkthrough ${runTag}`,
                    mimeType: "video/mp4",
                    sizeBytes: 45678,
                    expectedTitle: `System Walkthrough ${runTag}`,
                    expectedHost: "media.chat-e2e.test",
                },
                {
                    kind: "audio" as const,
                    url: `https://media.chat-e2e.test/briefing-${runTag}.mp3`,
                    title: `Audio Briefing ${runTag}`,
                    mimeType: "audio/mpeg",
                    sizeBytes: 23456,
                    expectedTitle: `Audio Briefing ${runTag}`,
                    expectedHost: "media.chat-e2e.test",
                },
                {
                    kind: "external" as const,
                    url: `https://external.chat-e2e.test/reference-${runTag}`,
                    title: `External Reference ${runTag}`,
                    sizeBytes: 512,
                    expectedTitle: `External Reference ${runTag}`,
                    expectedHost: "external.chat-e2e.test",
                },
            ];

            for (let idx = 0; idx < embedDeliveries.length; idx += 1) {
                const item = embedDeliveries[idx]!;
                const deliverRes = await fetch(`${homeAUrl}/api/agent-threads/deliver`, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${deliveryToken}`,
                    },
                    body: JSON.stringify({
                        grantId,
                        txnId: `e2e_embed_${idx}_${runTag}`,
                        kind: item.kind,
                        url: item.url,
                        ...(item.title ? { title: item.title } : {}),
                        ...(item.mimeType ? { mimeType: item.mimeType } : {}),
                        ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
                    }),
                });
                expect(deliverRes.status, await deliverRes.clone().text()).toBe(202);
            }

            const drained = await drainQueuedAgentDeliveries(runtime, gateway);
            expect(drained).toHaveLength(6);
            for (const outcome of drained) {
                expect(outcome.outcome).toBe("sent");
            }

            for (const [label, page] of [
                ["Alice", alicePage],
                ["Bob", bobPage],
            ] as const) {
                for (const item of embedDeliveries) {
                    const card = page.locator(`[data-sender-kind="agent"][data-artifact-kind="${item.kind}"]`);
                    await expect(card, `${label} missing ${item.kind} card`).toBeVisible({ timeout: 30_000 });
                    await expect(card.getByText("Agent of Alice")).toBeVisible();
                    await expect(card.getByText(item.expectedTitle)).toBeVisible();
                    await expect(card.getByText(item.expectedHost, { exact: true })).toBeVisible();
                    await expect(card.locator("img, video, audio, iframe")).toHaveCount(0);
                }
                await expect(page.getByText(agentProfileSentinel)).toHaveCount(0);
                await expect(page.locator(`[aria-label^="Message from ${agentUserId}"]`)).toHaveCount(0);
            }

            // Check 7 part 1: zero HTTP requests to any embed host on arrival.
            expect(aliceEmbedRequests).toEqual([]);
            expect(bobEmbedRequests).toEqual([]);
            console.log("[S6 E1 Check 1 & Check 7a] All 6 embed kinds rendered uniformly with 0 arrival requests");

            // Check 7 part 2: click "Load" on image and interactive_code on Alice's page.
            const imageCard = alicePage.locator('[data-sender-kind="agent"][data-artifact-kind="image"]');
            await imageCard.getByRole("button", { name: "Load image" }).click();
            const loadedImg = imageCard.locator("img");
            await expect(loadedImg).toBeVisible({ timeout: 20_000 });
            expect(await loadedImg.getAttribute("referrerpolicy")).toBe("no-referrer");
            expect(await loadedImg.getAttribute("crossorigin")).toBeNull();
            expect(aliceEmbedRequests.some((r) => r.url.includes(`diagram-${runTag}.png`) && !r.headers.referer)).toBe(
                true,
            );

            const interactiveCard = alicePage.locator('[data-sender-kind="agent"][data-artifact-kind="interactive_code"]');
            await interactiveCard.getByRole("button", { name: "Load interactive content" }).click();
            const loadedFrame = interactiveCard.locator("iframe");
            await expect(loadedFrame).toBeAttached({ timeout: 20_000 });
            await loadedFrame.scrollIntoViewIfNeeded();
            const sandboxAttr = (await loadedFrame.getAttribute("sandbox")) ?? "";
            expect(sandboxAttr).toContain("allow-scripts");
            expect(sandboxAttr).not.toContain("allow-same-origin");
            expect(await loadedFrame.getAttribute("referrerpolicy")).toBe("no-referrer");
            expect(await loadedFrame.getAttribute("allow")).toBe("");
            await expect
                .poll(
                    () =>
                        aliceEmbedRequests.some(
                            (r) => r.url === interactivePub.url && r.headers.referer === undefined,
                        ),
                    { timeout: 20_000 },
                )
                .toBe(true);
            console.log(
                "[S6 E1 Check 7b] Click-to-load image & sandboxed iframe sent no-referrer requests without allow-same-origin",
            );

            // ── Check 4 (part 2): Post-delivery agent store holds zero human inbound sessions ──
            const postDeliverySessions = await listAgentInboundSessions(agentMachine);
            for (const sess of postDeliverySessions) {
                expect(sess.senderKey).toBe(agentCurveKey);
            }

            // ── Check 5: Unmodified stock Matrix client shut out ────────────
            let stockEncryptedCount = 0;
            for (let i = 0; i < 30; i += 1) {
                await stockSyncOnce(matrixAUrl, stock, 500);
                const stockMsgsRes = await matrixClientFetch(
                    matrixAUrl,
                    stock.accessToken,
                    `/_matrix/client/v3/rooms/${encodeURIComponent(groupRoomId)}/messages?dir=b&limit=50`,
                );
                const stockMsgsJson = (await stockMsgsRes.json()) as {
                    chunk?: Array<{ type?: string; content?: { algorithm?: string } }>;
                };
                const encrypted = (stockMsgsJson.chunk ?? []).filter((e) => e.type === "m.room.encrypted");
                stockEncryptedCount = encrypted.length;
                if (stockEncryptedCount >= 10) {
                    const serialized = JSON.stringify(stockMsgsJson);
                    for (const ev of encrypted) {
                        expect(ev.content?.algorithm).toBe("x.megolm.v1.aes-sha2.olm-mlkem768");
                    }
                    for (const secret of [
                        ...humanMessages,
                        ...embedDeliveries.map((d) => d.expectedTitle),
                        ...embedDeliveries.map((d) => d.url),
                    ]) {
                        expect(serialized).not.toContain(secret);
                    }
                    break;
                }
            }
            expect(stockEncryptedCount).toBeGreaterThanOrEqual(10);
            expect(
                stock.toDeviceEvents.filter((e) => e.type === "m.room_key" || e.type === "m.forwarded_room_key"),
            ).toEqual([]);
            for (const rawSync of stock.rawSyncs) {
                for (const secret of [
                    ...humanMessages,
                    ...embedDeliveries.map((d) => d.expectedTitle),
                    ...embedDeliveries.map((d) => d.url),
                ]) {
                    expect(rawSync).not.toContain(secret);
                }
            }

            const stockStateRes = await matrixClientFetch(
                matrixAUrl,
                stock.accessToken,
                `/_matrix/client/v3/rooms/${encodeURIComponent(groupRoomId)}/state`,
            );
            expect(stockStateRes.status).toBe(200);
            const stockStateEvents = (await stockStateRes.json()) as Array<{
                type: string;
                state_key: string;
                content: Record<string, unknown>;
            }>;
            expect(
                stockStateEvents.find((ev) => ev.type === "x.agent.grant" && ev.state_key === aliceUserId)?.content,
            ).toEqual({ v: 1, agents: [agentUserId] });
            expect(
                stockStateEvents.find((ev) => ev.type === "x.agent.principal" && ev.state_key === agentUserId)
                    ?.content,
            ).toEqual({ v: 1, owner: aliceUserId, runtime: "private-agent" });
            console.log("[S6 E1 Check 5] Stock client holds 0 keys and sees only grant/principal state + ciphertext");

            // ── Check 2b: Test-only rogue agent encrypts prose & disallowed types -> refused line only ──
            const rogueSentinels = {
                text: `ROGUE_TEXT_${runTag}`,
                notice: `ROGUE_NOTICE_${runTag}`,
                emote: `ROGUE_EMOTE_${runTag}`,
                reaction: `ROGUE_REACTION_${runTag}`,
                redaction: `ROGUE_REDACT_${runTag}`,
                edit: `ROGUE_EDIT_${runTag}`,
                mentions: `ROGUE_MENTIONS_${runTag}`,
                custom: `ROGUE_CUSTOM_${runTag}`,
            };
            const targetEventId = String(drained[0]!.eventId);
            const rogueEvents: Array<{ type: string; content: Record<string, unknown> }> = [
                { type: "m.room.message", content: { msgtype: "m.text", body: rogueSentinels.text } },
                { type: "m.room.message", content: { msgtype: "m.notice", body: rogueSentinels.notice } },
                { type: "m.room.message", content: { msgtype: "m.emote", body: rogueSentinels.emote } },
                {
                    type: "m.reaction",
                    content: {
                        "m.relates_to": {
                            rel_type: "m.annotation",
                            event_id: targetEventId,
                            key: rogueSentinels.reaction,
                        },
                    },
                },
                {
                    type: "m.room.redaction",
                    content: { redacts: targetEventId, reason: rogueSentinels.redaction },
                },
                {
                    type: "m.room.message",
                    content: {
                        msgtype: "m.text",
                        body: rogueSentinels.edit,
                        "m.new_content": { msgtype: "m.text", body: rogueSentinels.edit },
                        "m.relates_to": { rel_type: "m.replace", event_id: targetEventId },
                    },
                },
                {
                    type: "m.room.message",
                    content: {
                        msgtype: "m.text",
                        body: rogueSentinels.mentions,
                        "m.mentions": { user_ids: [bobUserId] },
                    },
                },
                { type: "x.rogue.custom", content: { prose: rogueSentinels.custom } },
            ];

            for (let i = 0; i < rogueEvents.length; i += 1) {
                const ev = rogueEvents[i]!;
                const enc = await agentPortRef.port.encryptRoomEvent({
                    roomId: groupRoomId,
                    members: [aliceUserId, bobUserId],
                    type: ev.type,
                    content: ev.content,
                });
                expect(enc.ok).toBe(true);
                if (!enc.ok) throw new Error(`Rogue encrypt failed: ${enc.error.code}`);

                let sendRes = await agentClient.sendEncryptedEmbed({
                    roomId: groupRoomId,
                    txnId: `rogue_${i}_${runTag}`,
                    content: enc.value.content,
                });
                for (let retry = 0; !sendRes.ok && sendRes.code === "rate-limited" && retry < 5; retry += 1) {
                    const retryWaitMs = Math.min(Math.max(sendRes.retryAfterMs ?? 2000, 1000), 10_000);
                    await new Promise((r) => setTimeout(r, retryWaitMs));
                    sendRes = await agentClient.sendEncryptedEmbed({
                        roomId: groupRoomId,
                        txnId: `rogue_${i}_${runTag}`,
                        content: enc.value.content,
                    });
                }
                expect(sendRes.ok, `rogue[${i}] (${ev.type}): ${JSON.stringify(sendRes)}`).toBe(true);
            }

            for (const [label, page] of [
                ["Alice", alicePage],
                ["Bob", bobPage],
            ] as const) {
                await expect(
                    page.getByText("An agent sent something this app doesn't show.", { exact: true }),
                ).toHaveCount(rogueEvents.length, { timeout: 30_000 });
                const bodyText = await page.locator("body").innerText();
                for (const [kindKey, sentinel] of Object.entries(rogueSentinels)) {
                    expect(bodyText, `${label} leaked rogue ${kindKey}`).not.toContain(sentinel);
                }
            }
            console.log(
                `[S6 E1 Check 2b] All ${rogueEvents.length} rogue agent event types refused cleanly with 0 leaked prose`,
            );

            // ── Check 6: Revocation (owner leaves) & Offboarding ────────────
            await alicePage.getByRole("button", { name: "Room options" }).click();
            await alicePage.getByRole("menuitem", { name: "Leave room" }).click();
            await alicePage.getByRole("button", { name: "Leave room" }).last().click();

            let ownerLeftRevoked = false;
            for (let i = 0; i < 6; i += 1) {
                const s = await gateway.sync({ timeoutMs: 200 });
                expect(s.ok).toBe(true);
                if (
                    s.ok &&
                    s.summary.revokedRooms.some(
                        (r) => r.roomId === groupRoomId && r.reason === "owner-left",
                    )
                ) {
                    ownerLeftRevoked = true;
                    break;
                }
            }
            expect(ownerLeftRevoked).toBe(true);

            const { rows: grantRowsAfterLeave } = await runtime.pool.query<{
                state: string;
                revoke_reason: string | null;
            }>(`select state, revoke_reason from public.agent_thread_grants where id = $1`, [grantId]);
            expect(grantRowsAfterLeave[0]).toEqual({ state: "revoked", revoke_reason: "owner-left" });

            const refusedDeliverAfterLeave = await fetch(`${homeAUrl}/api/agent-threads/deliver`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${deliveryToken}`,
                },
                body: JSON.stringify({
                    grantId,
                    txnId: `after_leave_${runTag}`,
                    kind: "external",
                    url: `https://external.chat-e2e.test/after-leave-${runTag}`,
                    title: "Should refuse",
                }),
            });
            expect(refusedDeliverAfterLeave.status).toBe(403);

            const refusedOwnerDeliverAfterLeave = await apiJsonOnPage<{ code: string }>(
                alicePage,
                `/api/agent-threads/grants/${encodeURIComponent(grantId)}/deliver`,
                {
                    method: "POST",
                    body: {
                        txnId: `owner_after_leave_${runTag}`,
                        kind: "external",
                        url: `https://external.chat-e2e.test/owner-after-leave-${runTag}`,
                        title: "Should refuse",
                    },
                },
            );
            expect(refusedOwnerDeliverAfterLeave.status).toBe(403);

            // Part B: Offboarding via revokeGrantsForOwner revokes active grants & deactivates principal.
            await conversationsAside(alicePage).getByRole("button", { name: "New chat" }).click();
            await alicePage.getByRole("button", { name: "Group room" }).click();
            await alicePage.getByPlaceholder("Group name (optional)").fill(offboardGroupName);
            await addFederatedOrExactUser(alicePage, bobUserId);
            await alicePage.getByRole("button", { name: "Create group" }).click();
            await expect(alicePage.getByRole("heading", { name: offboardGroupName })).toBeVisible({
                timeout: 30_000,
            });
            await expect(bobInvites).toBeVisible({ timeout: 30_000 });
            await bobInvites.getByRole("button", { name: "Accept" }).click();
            await expect(bobPage.getByRole("heading", { name: offboardGroupName })).toBeVisible({
                timeout: 30_000,
            });

            const offboardRoomId = await findJoinedRoomIdByName(matrixAUrl, aliceMatrixToken, offboardGroupName);
            const grant2Res = await apiJsonOnPage<{ grant: { id: string } }>(
                alicePage,
                "/api/agent-threads/grants",
                {
                    method: "POST",
                    body: {
                        principalId,
                        roomId: offboardRoomId,
                        label: "Offboarding Grant",
                        kinds: ["external"],
                        standing: true,
                    },
                },
            );
            expect(grant2Res.status, JSON.stringify(grant2Res.json)).toBe(201);
            const grant2Id = grant2Res.json.grant.id;

            const setGrant2Res = await matrixClientFetch(
                matrixAUrl,
                aliceMatrixToken,
                `/_matrix/client/v3/rooms/${encodeURIComponent(offboardRoomId)}/state/x.agent.grant/${encodeURIComponent(aliceUserId)}`,
                { method: "PUT", body: JSON.stringify({ v: 1, agents: [agentUserId] }) },
            );
            expect(setGrant2Res.status, await setGrant2Res.text()).toBe(200);
            const invite2Res = await matrixClientFetch(
                matrixAUrl,
                aliceMatrixToken,
                `/_matrix/client/v3/rooms/${encodeURIComponent(offboardRoomId)}/invite`,
                { method: "POST", body: JSON.stringify({ user_id: agentUserId }) },
            );
            expect(invite2Res.status, await invite2Res.text()).toBe(200);

            let grant2Activated = false;
            const syncTrace: Array<{ i: number; dbState: string | undefined; summary: unknown }> = [];
            for (let i = 0; i < 25; i += 1) {
                const s = await gateway.sync({ timeoutMs: 200 });
                expect(s.ok).toBe(true);
                const { rows: grant2StateRows } = await runtime.pool.query<{
                    state: string;
                    revoke_reason: string | null;
                }>(
                    `select state, revoke_reason from public.agent_thread_grants where id = $1`,
                    [grant2Id],
                );
                const dbRow = grant2StateRows[0];
                if (
                    s.ok &&
                    (s.summary.declinedInvites.length > 0 ||
                        s.summary.joinedRoomIds.length > 0 ||
                        s.summary.activatedRoomIds.length > 0 ||
                        s.summary.revokedRooms.length > 0 ||
                        s.summary.rejectedRooms.length > 0)
                ) {
                    syncTrace.push({ i, dbState: dbRow?.state, summary: s.summary });
                }
                if ((s.ok && s.summary.activatedRoomIds.includes(offboardRoomId)) || dbRow?.state === "active") {
                    grant2Activated = true;
                    break;
                }
                if (dbRow?.state === "revoked") {
                    syncTrace.push({ i, dbState: `${dbRow.state}:${dbRow.revoke_reason}`, summary: s.ok ? s.summary : s });
                    break;
                }
                await new Promise((r) => setTimeout(r, 2000));
            }
            expect(grant2Activated, `grant2 not activated; trace=${JSON.stringify(syncTrace)}`).toBe(true);

            const offboardRes = await runtime.revokeGrantsForOwner(runtime.db, {
                ownerUserId: aliceAppUserId,
                orgId: "org-e2e",
                reason: "offboarding",
            });
            expect(offboardRes).toEqual({
                ok: true,
                data: { revokedGrants: 1, deactivatedPrincipals: 1 },
            });

            const { rows: grant2Rows } = await runtime.pool.query<{
                state: string;
                revoke_reason: string | null;
            }>(`select state, revoke_reason from public.agent_thread_grants where id = $1`, [grant2Id]);
            expect(grant2Rows[0]).toEqual({ state: "revoked", revoke_reason: "offboarding" });

            const refusedCredAfterOffboard = await fetch(`${homeAUrl}/api/agent-threads/deliver`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${deliveryToken}`,
                },
                body: JSON.stringify({
                    grantId: grant2Id,
                    txnId: `after_offboard_${runTag}`,
                    kind: "external",
                    url: `https://external.chat-e2e.test/after-offboard-${runTag}`,
                    title: "Should refuse",
                }),
            });
            expect(refusedCredAfterOffboard.status).toBe(401);

            const refusedOwnerAfterOffboard = await apiJsonOnPage<{ code: string }>(
                alicePage,
                `/api/agent-threads/grants/${encodeURIComponent(grant2Id)}/deliver`,
                {
                    method: "POST",
                    body: {
                        txnId: `owner_after_offboard_${runTag}`,
                        kind: "external",
                        url: `https://external.chat-e2e.test/owner-after-offboard-${runTag}`,
                        title: "Should refuse",
                    },
                },
            );
            expect(refusedOwnerAfterOffboard.status).toBe(403);

            const tokenAfterOffboard = await runtime.mintAgentLoginToken(runtime.db, { principalId });
            expect(tokenAfterOffboard.ok).toBe(false);
            console.log("[S6 E1 Check 6] Owner-leave revocation and offboarding revokeGrantsForOwner passed");
        } finally {
            await gateway?.close().catch(() => undefined);
            await aliceSession.context.close().catch(() => undefined);
            await bobSession.context.close().catch(() => undefined);
        }
    });
});

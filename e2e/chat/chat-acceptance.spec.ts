import crypto from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
    assertNoTestDoubleInNextBuild,
    createStockMatrixClient,
    ensureConfirmedUser,
    matrixCompose,
    matrixPsql,
    readMatrixAccount,
    replaceCrossSigningIdentityOnHomeB,
    requiredEnv,
    signInAndOpenChat,
    stockSyncOnce,
} from "./helpers";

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

    // Wait for either direct profile match or the privacy-preserving fallback.
    await expect(removeBtn.or(addAnywayBtn)).toBeVisible({ timeout: 20_000 });
    if (await addAnywayBtn.isVisible()) {
        await addAnywayBtn.click();
        await expect(removeBtn).toBeVisible({ timeout: 10_000 });
    }
}

async function readVerificationEmojis(page: Page): Promise<string[]> {
    const list = page.getByRole("list", { name: "Verification emoji" });
    const items = list.locator("li");
    await expect(items).toHaveCount(7, { timeout: 30_000 });
    return items.allInnerTexts();
}

function conversationsAside(page: Page): Locator {
    return page.getByRole("complementary", { name: "Sidebar" });
}

test.describe("Mission 21 S5 C7b two-home real-crypto acceptance", () => {
    test("satisfies all six S5 §F acceptance invariants across two homes", async ({
        browser,
    }, testInfo) => {
        test.setTimeout(360_000);

        const homeAUrl = requiredEnv("CHAT_E2E_HOME_A_URL");
        const homeBUrl = requiredEnv("CHAT_E2E_HOME_B_URL");
        const matrixAUrl = requiredEnv("CHAT_E2E_MATRIX_A_URL");
        const matrixBUrl = requiredEnv("CHAT_E2E_MATRIX_B_URL");
        const matrixState = requiredEnv("CHAT_E2E_MATRIX_STATE");
        const workDir = requiredEnv("CHAT_E2E_WORK_DIR");
        const nextDir = requiredEnv("CHAT_E2E_FRONTEND_NEXT_DIR");

        // ── Bundle guard: zero test doubles anywhere in production .next/ ────
        const bundleCheck = assertNoTestDoubleInNextBuild(nextDir);
        console.log(
            `[C7b bundle guard] scanned ${bundleCheck.fileCount} files in .next/: 0 occurrences of chat_crypto_test_double`,
        );

        const runTag = crypto.randomBytes(4).toString("hex");
        const password = "E2eChatPass1!";
        const aliceEmail = `alice-chat-${runTag}@mike.local`;
        const bobEmail = `bob-chat-${runTag}@mike.local`;
        const groupName = `Acceptance Room ${runTag}`;

        const aliceAppUserId = await ensureConfirmedUser(aliceEmail, password);
        const bobAppUserId = await ensureConfirmedUser(bobEmail, password);
        void aliceAppUserId;

        // Unique plaintext sentinels verified absent from both servers' Postgres DBs.
        const DM_ALICE_1 = `dm-alice-1-${runTag}`;
        const DM_BOB_1 = `dm-bob-1-${runTag}`;
        const GRP_ALICE_1 = `grp-alice-1-${runTag}`;
        const GRP_BOB_1 = `grp-bob-1-${runTag}`;
        const GRP_OFFLINE_1 = `grp-offline-1-${runTag}`;
        const GRP_OFFLINE_2 = `grp-offline-2-${runTag}`;
        const GRP_OFFLINE_3 = `grp-offline-3-${runTag}`;
        const GRP_AFTER_RESTART = `grp-after-restart-${runTag}`;
        const GRP_ALICE_WITH_STOCK = `grp-alice-stock-${runTag}`;
        const GRP_BOB_WITH_STOCK = `grp-bob-stock-${runTag}`;
        const STOCK_PLAINTEXT_SENTINEL = `stock-unencrypted-injection-${runTag}`;
        const GRP_AFTER_STOCK_PLAIN = `grp-after-stock-plain-${runTag}`;
        const GRP_ALICE2_UNLOCKED = `grp-alice2-unlocked-${runTag}`;
        const GRP_BOB_TO_ALICE2 = `grp-bob-to-alice2-${runTag}`;
        const GRP_ALICE_AFTER_ID_ACK = `grp-alice-after-id-ack-${runTag}`;

        const allEncryptedSentinels = [
            DM_ALICE_1,
            DM_BOB_1,
            GRP_ALICE_1,
            GRP_BOB_1,
            GRP_OFFLINE_1,
            GRP_OFFLINE_2,
            GRP_OFFLINE_3,
            GRP_AFTER_RESTART,
            GRP_ALICE_WITH_STOCK,
            GRP_BOB_WITH_STOCK,
            GRP_AFTER_STOCK_PLAIN,
            GRP_ALICE2_UNLOCKED,
            GRP_BOB_TO_ALICE2,
            GRP_ALICE_AFTER_ID_ACK,
        ];

        // ── Item 1: Two browser contexts across two homes (bridge token login + real WasmCrypto worker) ──
        const alice1Session = await signInAndOpenChat(browser, homeAUrl, aliceEmail, password);
        const bobSession = await signInAndOpenChat(browser, homeBUrl, bobEmail, password);
        const alice1 = alice1Session.page;
        const bobPage = bobSession.page;
        let alice2Context: Awaited<ReturnType<typeof browser.newContext>> | null = null;

        try {
            await expect(conversationsAside(alice1).getByRole("button", { name: "New chat" })).toBeVisible({
                timeout: 45_000,
            });
            await expect(conversationsAside(bobPage).getByRole("button", { name: "New chat" })).toBeVisible({
                timeout: 45_000,
            });

            const aliceAccount = await readMatrixAccount(alice1);
            const bobAccount = await readMatrixAccount(bobPage);
            expect(aliceAccount.enabled).toBe(true);
            expect(bobAccount.enabled).toBe(true);
            expect(aliceAccount.user_id).toMatch(/^@p[a-z2-7]{20}:home-a\.test$/);
            expect(bobAccount.user_id).toMatch(/^@p[a-z2-7]{20}:home-b\.test$/);
            const aliceUserId = aliceAccount.user_id!;
            const bobUserId = bobAccount.user_id!;
            console.log(
                `[C7b Item 1] Browser=${testInfo.project.name} Alice=${aliceUserId} Bob=${bobUserId}`,
            );

            // ── Item 2: 1:1 DM & group room + invite consent + home B restart ordering ──
            // 2a. 1:1 DM
            await conversationsAside(alice1).getByRole("button", { name: "New chat" }).click();
            await addFederatedOrExactUser(alice1, bobUserId);
            await alice1.getByRole("button", { name: "Start chat" }).click();
            await expect(alice1.getByText("Messages in this room are end-to-end encrypted.")).toBeVisible({
                timeout: 30_000,
            });

            // Bob sees DM invite consent UI and cannot send/read before accepting
            const bobInvites = bobPage.getByRole("region", { name: "Invites" });
            await expect(bobInvites).toBeVisible({ timeout: 30_000 });
            await expect(bobInvites.getByText("Direct message invite")).toBeVisible();
            await expect(bobInvites.getByText(aliceUserId)).toBeVisible();
            await expect(bobInvites.getByText("Server: home-a.test")).toBeVisible();
            await expect(bobPage.getByRole("textbox", { name: "Message" })).toHaveCount(0);

            await bobInvites.getByRole("button", { name: "Accept" }).click();
            await expect(bobPage.getByText("Messages in this room are end-to-end encrypted.")).toBeVisible({
                timeout: 30_000,
            });

            // Exchange DM messages both ways
            await sendRoomMessage(alice1, DM_ALICE_1);
            await expect(bobPage.getByText(DM_ALICE_1, { exact: true })).toBeVisible({ timeout: 30_000 });
            await sendRoomMessage(bobPage, DM_BOB_1);
            await expect(alice1.getByText(DM_BOB_1, { exact: true })).toBeVisible({ timeout: 30_000 });

            // 2b. Group room
            await conversationsAside(alice1).getByRole("button", { name: "New chat" }).click();
            await alice1.getByRole("button", { name: "Group room" }).click();
            await alice1.getByPlaceholder("Group name (optional)").fill(groupName);
            await addFederatedOrExactUser(alice1, bobUserId);
            await alice1.getByRole("button", { name: "Create group" }).click();
            await expect(alice1.getByRole("heading", { name: groupName })).toBeVisible({ timeout: 30_000 });

            // Group invite consent: group room name & messages must NOT show before Bob accepts
            await expect(bobInvites).toBeVisible({ timeout: 30_000 });
            await expect(bobInvites.getByText("Group invite")).toBeVisible();
            await expect(bobPage.getByText(groupName)).toHaveCount(0);
            await expect(bobPage.getByText(GRP_ALICE_1)).toHaveCount(0);

            await bobInvites.getByRole("button", { name: "Accept" }).click();
            await expect(bobPage.getByRole("heading", { name: groupName })).toBeVisible({ timeout: 30_000 });

            // Exchange group messages both ways
            await sendRoomMessage(alice1, GRP_ALICE_1);
            await expect(bobPage.getByText(GRP_ALICE_1, { exact: true })).toBeVisible({ timeout: 30_000 });
            await sendRoomMessage(bobPage, GRP_BOB_1);
            await expect(alice1.getByText(GRP_BOB_1, { exact: true })).toBeVisible({ timeout: 30_000 });

            // 2c. Stop home B, send 3 messages from Alice, restart home B, verify order preserved
            matrixCompose("stop", "--timeout", "10", "home-b");
            await sendRoomMessage(alice1, GRP_OFFLINE_1);
            await alice1.waitForTimeout(200);
            await sendRoomMessage(alice1, GRP_OFFLINE_2);
            await alice1.waitForTimeout(200);
            await sendRoomMessage(alice1, GRP_OFFLINE_3);

            matrixCompose("up", "--detach", "--wait", "--wait-timeout", "120", "home-b");
            await expect(bobPage.getByText(GRP_OFFLINE_1, { exact: true })).toBeVisible({ timeout: 90_000 });
            await expect(bobPage.getByText(GRP_OFFLINE_2, { exact: true })).toBeVisible({ timeout: 30_000 });
            await expect(bobPage.getByText(GRP_OFFLINE_3, { exact: true })).toBeVisible({ timeout: 30_000 });

            await sendRoomMessage(bobPage, GRP_AFTER_RESTART);
            await expect(alice1.getByText(GRP_AFTER_RESTART, { exact: true })).toBeVisible({ timeout: 30_000 });

            const expectedOrder = [
                GRP_ALICE_1,
                GRP_BOB_1,
                GRP_OFFLINE_1,
                GRP_OFFLINE_2,
                GRP_OFFLINE_3,
                GRP_AFTER_RESTART,
            ];
            for (const [label, page] of [
                ["Alice", alice1],
                ["Bob", bobPage],
            ] as const) {
                const bodyText = await page.locator("section").last().innerText();
                let lastIdx = -1;
                for (const sentinel of expectedOrder) {
                    const idx = bodyText.indexOf(sentinel);
                    expect(idx, `${label} timeline missing ${sentinel}`).toBeGreaterThan(lastIdx);
                    lastIdx = idx;
                }
            }
            console.log(`[C7b Item 2] DM + Group + consent + home-b restart ordering passed`);

            // ── Item 3: Ciphertext only on both servers (initial check; final check also runs at end) ──
            for (const db of ["db-a", "db-b"] as const) {
                const plainRows = matrixPsql(
                    db,
                    "select count(*) from events where type = 'm.room.message'",
                );
                expect(Number(plainRows[0]?.[0] ?? -1)).toBe(0);

                const encRows = matrixPsql(
                    db,
                    "select count(*) from events e join event_json j using (event_id) where e.type = 'm.room.encrypted' and j.json::jsonb #>> '{content,algorithm}' = 'x.megolm.v1.aes-sha2.olm-mlkem768'",
                );
                expect(Number(encRows[0]?.[0] ?? 0)).toBeGreaterThanOrEqual(8);

                for (const sentinel of expectedOrder.concat([DM_ALICE_1, DM_BOB_1])) {
                    const hits = matrixPsql(
                        db,
                        `select count(*) from event_json where json like '%${sentinel}%'`,
                    );
                    expect(Number(hits[0]?.[0] ?? -1), `${db} leaked ${sentinel}`).toBe(0);
                }
            }
            console.log(`[C7b Item 3] Ciphertext-only verified on db-a and db-b (0 plaintext matches)`);

            // ── Item 4: Unmodified stock Matrix client shut out ──
            const stock = await createStockMatrixClient(matrixAUrl, matrixState, "home-a", `stock_${runTag}`);
            await stockSyncOnce(matrixAUrl, stock, 0);

            await alice1.getByRole("button", { name: "Room options" }).click();
            await alice1.getByRole("menuitem", { name: "Invite member" }).click();
            await addFederatedOrExactUser(alice1, stock.userId);
            await alice1.getByRole("button", { name: "Invite", exact: true }).click();
            await expect(alice1.getByRole("button", { name: "Invite", exact: true })).toHaveCount(0, {
                timeout: 20_000,
            });

            // Stock client receives invite and joins the encrypted group room.
            let invitedGroupRoomId: string | null = null;
            for (let i = 0; i < 30; i += 1) {
                const syncRes = await stockSyncOnce(matrixAUrl, stock, 1000);
                const inviteMap = (syncRes.rooms as { invite?: Record<string, unknown> } | undefined)?.invite ?? {};
                const ids = Object.keys(inviteMap);
                if (ids.length > 0) {
                    invitedGroupRoomId = ids[0]!;
                    break;
                }
            }
            expect(invitedGroupRoomId).toBeTruthy();
            const groupRoomId = invitedGroupRoomId!;

            const stockJoinRes = await fetch(
                `${matrixAUrl}/_matrix/client/v3/join/${encodeURIComponent(groupRoomId)}`,
                {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${stock.accessToken}`,
                    },
                    body: "{}",
                },
            );
            expect(stockJoinRes.status).toBe(200);

            // Wait until Alice's client sees 3 members in the group room so Alice's Megolm session rotation includes/evaluates the new joiner.
            await expect(alice1.getByRole("region", { name: groupName }).getByText("3 members")).toBeVisible({
                timeout: 30_000,
            });
            await expect(bobPage.getByRole("region", { name: groupName }).getByText("3 members")).toBeVisible({
                timeout: 30_000,
            });

            await sendRoomMessage(alice1, GRP_ALICE_WITH_STOCK);
            await expect(bobPage.getByText(GRP_ALICE_WITH_STOCK, { exact: true })).toBeVisible({
                timeout: 30_000,
            });
            await sendRoomMessage(bobPage, GRP_BOB_WITH_STOCK);
            await expect(alice1.getByText(GRP_BOB_WITH_STOCK, { exact: true })).toBeVisible({
                timeout: 30_000,
            });

            // Stock client syncs until it sees the 2 newly-sent encrypted events, and verifies zero room keys & zero plaintext.
            let seenEncryptedCount = 0;
            for (let i = 0; i < 30; i += 1) {
                await stockSyncOnce(matrixAUrl, stock, 1000);
                const msgRes = await fetch(
                    `${matrixAUrl}/_matrix/client/v3/rooms/${encodeURIComponent(groupRoomId)}/messages?dir=b&limit=50`,
                    { headers: { authorization: `Bearer ${stock.accessToken}` } },
                );
                const msgJson = (await msgRes.json()) as {
                    chunk?: Array<{ type?: string; content?: { algorithm?: string } }>;
                };
                const encrypted = (msgJson.chunk ?? []).filter((e) => e.type === "m.room.encrypted");
                seenEncryptedCount = encrypted.length;
                if (seenEncryptedCount >= 2) {
                    for (const ev of encrypted) {
                        expect(ev.content?.algorithm).toBe("x.megolm.v1.aes-sha2.olm-mlkem768");
                    }
                    const chunkText = JSON.stringify(msgJson);
                    for (const s of [
                        GRP_ALICE_1,
                        GRP_BOB_1,
                        GRP_ALICE_WITH_STOCK,
                        GRP_BOB_WITH_STOCK,
                    ]) {
                        expect(chunkText).not.toContain(s);
                    }
                    break;
                }
            }
            expect(seenEncryptedCount).toBeGreaterThanOrEqual(2);

            const roomKeysToStock = stock.toDeviceEvents.filter(
                (e) => e.type === "m.room_key" || e.type === "m.forwarded_room_key",
            );
            expect(roomKeysToStock).toEqual([]);
            for (const rawSync of stock.rawSyncs) {
                for (const s of allEncryptedSentinels) {
                    expect(rawSync).not.toContain(s);
                }
            }

            // Stock client attempts to inject a plaintext m.room.message into the encrypted group room.
            const injectRes = await fetch(
                `${matrixAUrl}/_matrix/client/v3/rooms/${encodeURIComponent(groupRoomId)}/send/m.room.message/stockplain_${runTag}`,
                {
                    method: "PUT",
                    headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${stock.accessToken}`,
                    },
                    body: JSON.stringify({ msgtype: "m.text", body: STOCK_PLAINTEXT_SENTINEL }),
                },
            );
            expect(injectRes.status).toBe(200);

            // Send a follow-up encrypted message so we prove both web clients synced past the injected event.
            await sendRoomMessage(alice1, GRP_AFTER_STOCK_PLAIN);
            await expect(bobPage.getByText(GRP_AFTER_STOCK_PLAIN, { exact: true })).toBeVisible({
                timeout: 30_000,
            });
            await expect(alice1.getByText(STOCK_PLAINTEXT_SENTINEL)).toHaveCount(0);
            await expect(bobPage.getByText(STOCK_PLAINTEXT_SENTINEL)).toHaveCount(0);
            console.log(
                `[C7b Item 4] Stock client shut out: 0 room keys, ${seenEncryptedCount} hybrid ciphertext events, plaintext injection blocked`,
            );

            // ── Item 5: Second browser emoji verification (S4b §5) ──
            const alice2Session = await signInAndOpenChat(browser, homeAUrl, aliceEmail, password);
            alice2Context = alice2Session.context;
            const alice2 = alice2Session.page;

            await expect(
                alice2.getByRole("heading", { name: "Approve this browser from another device of yours" }),
            ).toBeVisible({ timeout: 45_000 });
            await expect(alice2.getByRole("textbox", { name: "Message" })).toHaveCount(0);
            await expect(alice2.getByText(groupName)).toHaveCount(0);
            await expect(alice2.getByText(GRP_ALICE_1)).toHaveCount(0);

            // Alice's 1st browser receives incoming device verification request
            const alice1VerifyDialog = alice1.getByRole("dialog");
            await expect(alice1VerifyDialog.getByText("Verify device")).toBeVisible({ timeout: 30_000 });
            await alice1VerifyDialog.getByRole("button", { name: "Accept" }).click();
            await expect(
                alice1VerifyDialog.getByText("Waiting for the other device to start the emoji comparison…"),
            ).toBeVisible({ timeout: 20_000 });

            // Initiating device (alice2, weStarted=true) starts the SAS comparison
            await expect(
                alice2.getByRole("button", { name: "Compare verification emoji" }),
            ).toBeVisible({ timeout: 30_000 });
            await alice2.getByRole("button", { name: "Compare verification emoji" }).click();
            const alice2VerifyDialog = alice2.getByRole("dialog");
            await expect(alice2VerifyDialog.getByRole("button", { name: "Compare emoji" })).toBeVisible({
                timeout: 15_000,
            });
            await alice2VerifyDialog.getByRole("button", { name: "Compare emoji" }).click();

            const [emojis1, emojis2] = await Promise.all([
                readVerificationEmojis(alice1),
                readVerificationEmojis(alice2),
            ]);
            expect(emojis1).toHaveLength(7);
            expect(emojis2).toEqual(emojis1);

            await alice1VerifyDialog.getByRole("button", { name: "They match" }).click();
            await alice2.getByRole("dialog").getByRole("button", { name: "They match" }).click();

            await expect(alice1VerifyDialog.getByText("Verification complete")).toBeVisible({ timeout: 30_000 });
            await alice1VerifyDialog.getByRole("button", { name: "Done" }).click();
            await expect(alice2VerifyDialog.getByText("Verification complete")).toBeVisible({ timeout: 30_000 });
            await alice2VerifyDialog.getByRole("button", { name: "Done" }).click();

            // Alice's 2nd browser unlocks and can exchange encrypted messages
            const alice2GroupBtn = conversationsAside(alice2).getByRole("button", {
                name: new RegExp(groupName),
            });
            await expect(alice2GroupBtn).toBeVisible({ timeout: 45_000 });
            await alice2GroupBtn.click();
            await expect(alice2.getByText("Messages in this room are end-to-end encrypted.")).toBeVisible({
                timeout: 30_000,
            });

            await sendRoomMessage(alice2, GRP_ALICE2_UNLOCKED);
            await expect(bobPage.getByText(GRP_ALICE2_UNLOCKED, { exact: true })).toBeVisible({
                timeout: 30_000,
            });
            await sendRoomMessage(bobPage, GRP_BOB_TO_ALICE2);
            await expect(alice2.getByText(GRP_BOB_TO_ALICE2, { exact: true })).toBeVisible({
                timeout: 30_000,
            });
            console.log(`[C7b Item 5] 2nd-browser SAS emoji verification unlocked and exchanged messages`);

            // ── Item 6: Identity change blocking ──
            const { newMasterKey } = await replaceCrossSigningIdentityOnHomeB({
                bobAppUserId,
                bobMatrixUserId: bobUserId,
                workDir,
                matrixBUrl,
            });
            console.log(`[C7b Item 6] Replaced Bob cross-signing identity (new masterKey=${newMasterKey.slice(0, 12)}…)`);

            await expect(
                alice1.getByText(`${bobUserId}'s identity changed. Messages in this room are paused until you accept the change.`),
            ).toBeVisible({ timeout: 60_000 });
            await expect(
                alice1.getByText("Sending is paused until you accept the identity change above."),
            ).toBeVisible({ timeout: 20_000 });
            await expect(alice1.getByRole("textbox", { name: "Message" })).toBeDisabled();

            // Open Details modal, inspect safety codes, and acknowledge the change
            await alice1.getByRole("button", { name: "Details", exact: true }).click();
            await expect(alice1.getByRole("dialog").getByText("Security key changed", { exact: true })).toBeVisible({
                timeout: 10_000,
            });
            await expect(alice1.getByText("Previous safety code")).toBeVisible();
            await expect(alice1.getByText("New safety code")).toBeVisible();
            await alice1.getByRole("dialog").getByRole("button", { name: "Accept" }).click();

            await expect(alice1.getByRole("dialog")).toHaveCount(0, { timeout: 20_000 });
            await expect(alice1.getByRole("textbox", { name: "Message" })).toBeEnabled({
                timeout: 20_000,
            });

            const encCountBeforeAckSend = Number(
                matrixPsql(
                    "db-a",
                    `select count(*) from events where room_id = '${groupRoomId}' and type = 'm.room.encrypted'`,
                )[0]?.[0] ?? 0,
            );
            await sendRoomMessage(alice1, GRP_ALICE_AFTER_ID_ACK);
            await expect
                .poll(
                    () =>
                        Number(
                            matrixPsql(
                                "db-a",
                                `select count(*) from events where room_id = '${groupRoomId}' and type = 'm.room.encrypted'`,
                            )[0]?.[0] ?? 0,
                        ),
                    { timeout: 20_000 },
                )
                .toBeGreaterThan(encCountBeforeAckSend);

            // Final ciphertext-only sweep across BOTH Postgres DBs after all messages
            for (const db of ["db-a", "db-b"] as const) {
                for (const sentinel of allEncryptedSentinels) {
                    const hits = matrixPsql(
                        db,
                        `select count(*) from event_json where json like '%${sentinel}%'`,
                    );
                    expect(Number(hits[0]?.[0] ?? -1), `${db} leaked ${sentinel}`).toBe(0);
                }
            }
            console.log(
                `[C7b Item 6] Identity change blocked sending, Details modal acknowledged, sending resumed; final DB ciphertext-only sweep 0 plaintext hits`,
            );
        } finally {
            await alice2Context?.close().catch(() => undefined);
            await alice1Session.context.close().catch(() => undefined);
            await bobSession.context.close().catch(() => undefined);
        }
    });
});

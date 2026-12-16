// Sign-in and trust-boundary proof for the identity bridge (Mission 21, S4b
// WP1), run by proof.mjs after the federation proof. Each Synapse home is
// checked in full; a Tuwunel home B gets the checks its implementation
// supports, and the rest print SKIP with the reason. Every assertion prints
// PASS or FAIL with its evidence. FINDING lines record behaviour the identity
// bridge has to live with; proof.mjs repeats them at the end.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { audienceFor, b64url, issuerFor, loginClaims, loginPrivateKey, mintLoginToken, signEdDsa } from "./login-token.mjs";

const JWT = "org.matrix.login.jwt";
const DEVICE_ALGS = ["x.olm-mlkem768.v3", "x.megolm.v1.aes-sha2.olm-mlkem768"];

export async function signinProof(ctx) {
    const { A, B } = ctx;
    for (const [home, other] of [[A, B], [B, A]]) {
        if (home.kind === "synapse") await synapseSignin(ctx, home, other);
    }
    if (B.kind === "tuwunel") await tuwunelSignin(ctx, B, A);
}

// ---- shared helpers ----------------------------------------------------------
function helpers(ctx, home) {
    const { api, must, enc, STATE, unpadded, signedJson } = ctx;
    const now = () => Math.floor(Date.now() / 1000);
    const key = loginPrivateKey(STATE, home.id);
    const jwtLogin = (token, extra = {}) => api(home, "POST", "/_matrix/client/v3/login", undefined, { type: JWT, token, ...extra });
    const mint = (localpart, options) => mintLoginToken(STATE, home.id, localpart, options);
    const whoami = (token) => api(home, "GET", "/_matrix/client/v3/account/whoami", token);
    const devices = async (token) => ((await api(home, "GET", "/_matrix/client/v3/devices", token)).json.devices ?? []).map((d) => d.device_id);
    async function signIn(localpart, extra) {
        const r = await jwtLogin(mint(localpart), extra);
        if (r.status !== 200) throw new Error(`${home.label} JWT login for ${localpart} -> ${r.status} ${JSON.stringify(r.json)}`);
        return { token: r.json.access_token, deviceId: r.json.device_id, refreshToken: r.json.refresh_token, userId: r.json.user_id, login: r.json };
    }
    function deviceKeys(userId, deviceId) {
        const pair = crypto.generateKeyPairSync("ed25519");
        const ed = unpadded(Buffer.from(pair.publicKey.export({ format: "jwk" }).x, "base64url"));
        const curve = unpadded(Buffer.from(crypto.generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x, "base64url"));
        const keys = signedJson({ user_id: userId, device_id: deviceId, algorithms: DEVICE_ALGS, keys: { [`ed25519:${deviceId}`]: ed, [`curve25519:${deviceId}`]: curve } }, userId, deviceId, pair.privateKey);
        return { keys, ed };
    }
    // A fresh master key, and self-signing and user-signing keys it signs.
    function crossSigning(userId) {
        const gen = () => {
            const pair = crypto.generateKeyPairSync("ed25519");
            return { pub: unpadded(Buffer.from(pair.publicKey.export({ format: "jwk" }).x, "base64url")), priv: pair.privateKey };
        };
        const m = gen(), s = gen(), u = gen();
        const sub = (usage, k) => signedJson({ user_id: userId, usage: [usage], keys: { [`ed25519:${k.pub}`]: k.pub } }, userId, m.pub, m.priv);
        return { masterPub: m.pub, body: { master_key: { user_id: userId, usage: ["master"], keys: { [`ed25519:${m.pub}`]: m.pub } }, self_signing_key: sub("self_signing", s), user_signing_key: sub("user_signing", u) } };
    }
    const uploadCrossSigning = (token, body, auth) => api(home, "POST", "/_matrix/client/v3/keys/device_signing/upload", token, auth ? { ...body, auth } : body);
    async function masterKey(token, userId) {
        const q = await api(home, "POST", "/_matrix/client/v3/keys/query", token, { device_keys: { [userId]: [] } });
        return Object.values(q.json.master_keys?.[userId]?.keys ?? {})[0] ?? null;
    }
    const passwordAuth = (userId, password, session) => ({ type: "m.login.password", identifier: { type: "m.id.user", user: userId }, password, session });
    const flowsOf = (r) => JSON.stringify((r.json.flows ?? []).map((f) => f.stages));
    const err = (r) => `${r.status} ${r.json.errcode ?? ""} ${r.json.error ?? ""}`.trim();
    return { now, key, jwtLogin, mint, whoami, devices, signIn, deviceKeys, crossSigning, uploadCrossSigning, masterKey, passwordAuth, flowsOf, err, enc, must };
}

// Hand-built tokens for the refusal checks.
const unsigned = (header, claims) => `${b64url(header)}.${b64url(claims)}.`;
const hs256 = (claims, secret) => {
    const input = `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(claims)}`;
    return `${input}.${crypto.createHmac("sha256", secret).update(input).digest("base64url")}`;
};

// ---- Synapse -----------------------------------------------------------------
async function synapseSignin(ctx, H, O) {
    const { check, step, finding, api, short, enc, register, TAG, STATE } = ctx;
    const h = helpers(ctx, H);
    const L = H.label;

    step(`${L}: sign-in settings`);
    const flows = await api(H, "GET", "/_matrix/client/v3/login");
    const types = (flows.json.flows ?? []).map((f) => f.type);
    check(`${L}: /login offers JWT login and not password login`, types.includes(JWT) && !types.includes("m.login.password"), `flows=${short(types)}`);
    const admin = await register(H, `admin${TAG}`, { admin: true });
    const user = await register(H, `pjwt${TAG}`);
    const localpart = `pjwt${TAG}`;
    const out = await api(H, "POST", "/_matrix/client/v3/logout", user.token, {});
    const gone = await h.whoami(user.token);
    check(`${L}: shared-secret registration still works with passwords for re-authentication only, and its device can be logged out`,
        user.userId === `@${localpart}:${H.name}` && out.status === 200 && gone.status === 401,
        `${user.userId} registered with device ${user.deviceId}; logout ${out.status}; that token afterwards: ${gone.status}`);
    const pw = await api(H, "POST", "/_matrix/client/v3/login", undefined, { type: "m.login.password", identifier: { type: "m.id.user", user: localpart }, password: user.password });
    check(`${L}: the registration password cannot sign in`, pw.status >= 400 && pw.status < 500 && !pw.json.access_token, h.err(pw));

    step(`${L}: JWT login end to end`);
    const r1 = await h.jwtLogin(h.mint(localpart), { refresh_token: true, initial_device_display_name: "Web browser" });
    const d1 = { token: r1.json.access_token, deviceId: r1.json.device_id, refreshToken: r1.json.refresh_token };
    check(`${L}: a minted EdDSA token (60 s) signs in with a new device, access token and refresh token`,
        r1.status === 200 && r1.json.user_id === user.userId && /^[A-Z]{10}$/.test(d1.deviceId ?? "") && Boolean(d1.token && d1.refreshToken) && r1.json.expires_in_ms <= 15 * 60 * 1000,
        `${r1.status} user ${r1.json.user_id} device ${d1.deviceId} expires_in_ms ${r1.json.expires_in_ms} refresh token ${d1.refreshToken ? "present" : "absent"}`);
    const list1 = await h.devices(d1.token);
    check(`${L}: the device appears in the user's own device list`, list1.includes(d1.deviceId), `devices=${short(list1)}`);
    const dk = h.deviceKeys(user.userId, d1.deviceId);
    const up1 = await api(H, "POST", "/_matrix/client/v3/keys/upload", d1.token, { device_keys: dk.keys });
    const q1 = await api(H, "POST", "/_matrix/client/v3/keys/query", d1.token, { device_keys: { [user.userId]: [] } });
    const served1 = q1.json.device_keys?.[user.userId]?.[d1.deviceId];
    check(`${L}: /keys/upload with device keys succeeds on the JWT device, and /keys/query serves them`,
        up1.status === 200 && served1?.keys?.[`ed25519:${d1.deviceId}`] === dk.ed, `upload ${up1.status}; served ed25519 matches: ${served1?.keys?.[`ed25519:${d1.deviceId}`] === dk.ed}`);
    const refreshed = await api(H, "POST", "/_matrix/client/v3/refresh", undefined, { refresh_token: d1.refreshToken });
    const who1 = await h.whoami(refreshed.json.access_token);
    check(`${L}: the refresh token renews the access token for the same device`, refreshed.status === 200 && who1.json.device_id === d1.deviceId,
        `refresh ${refreshed.status}, expires_in_ms ${refreshed.json.expires_in_ms}; whoami device ${who1.json.device_id}`);
    d1.token = refreshed.json.access_token ?? d1.token;
    const again = await h.jwtLogin(h.mint(localpart), { device_id: d1.deviceId });
    const q2 = await api(H, "POST", "/_matrix/client/v3/keys/query", again.json.access_token, { device_keys: { [user.userId]: [] } });
    check(`${L}: signing in again with a fresh token and the same device_id keeps the device and its keys`,
        again.status === 200 && again.json.device_id === d1.deviceId && q2.json.device_keys?.[user.userId]?.[d1.deviceId]?.keys?.[`ed25519:${d1.deviceId}`] === dk.ed,
        `${again.status} device ${again.json.device_id}; keys still served: ${Boolean(q2.json.device_keys?.[user.userId]?.[d1.deviceId])}`);
    d1.token = again.json.access_token ?? d1.token;
    // Contrast: the admin "login as user" token.
    const puppet = await api(H, "POST", `/_synapse/admin/v1/users/${enc(user.userId)}/login`, admin.token, {});
    const pw1 = await h.whoami(puppet.json.access_token);
    const pup = await api(H, "POST", "/_matrix/client/v3/keys/upload", puppet.json.access_token, { device_keys: h.deviceKeys(user.userId, "PUPPET").keys });
    const list2 = await h.devices(d1.token);
    check(`${L}: contrast: an admin "login as user" token acts as the user but has no device, cannot upload keys, and is not in the device list`,
        puppet.status === 200 && pw1.json.user_id === user.userId && !pw1.json.device_id && pup.status === 400 && list2.length === 1,
        `login-as ${puppet.status}; whoami ${pw1.json.user_id} device ${pw1.json.device_id ?? "none"}; /keys/upload ${h.err(pup)}; user's devices=${short(list2)}`);

    step(`${L}: token hygiene`);
    const now = h.now();
    const base = () => loginClaims(H.id, localpart);
    const otherKey = loginPrivateKey(STATE, O.id);
    const pem = fs.readFileSync(path.join(H.state, "login-jwt.pub.pem"), "utf8");
    const refused = async (name, token) => {
        const r = await h.jwtLogin(token);
        return check(`${L}: refused: ${name}`, r.status === 403 && !r.json.access_token, h.err(r));
    };
    const without = (claim) => { const c = base(); delete c[claim]; return c; };
    await refused("an expired token (exp 300 s ago)", signEdDsa({ alg: "EdDSA" }, { ...base(), iat: now - 360, exp: now - 300 }, h.key));
    await refused(`a token for another audience (${O.name})`, signEdDsa({ alg: "EdDSA" }, { ...base(), aud: O.name }, h.key));
    await refused("a token with no audience", signEdDsa({ alg: "EdDSA" }, without("aud"), h.key));
    await refused(`a token from another issuer (${issuerFor(O.id)})`, signEdDsa({ alg: "EdDSA" }, { ...base(), iss: issuerFor(O.id) }, h.key));
    await refused("a token with no issuer", signEdDsa({ alg: "EdDSA" }, without("iss"), h.key));
    await refused("a token with no subject", signEdDsa({ alg: "EdDSA" }, without("sub"), h.key));
    await refused("a token not valid before ten minutes from now (nbf)", signEdDsa({ alg: "EdDSA" }, { ...base(), nbf: now + 600 }, h.key));
    await refused("a token issued ten minutes in the future (iat)", signEdDsa({ alg: "EdDSA" }, { ...base(), iat: now + 600, exp: now + 660 }, h.key));
    await refused(`this home's claims signed with ${O.label}'s login key`, signEdDsa({ alg: "EdDSA" }, base(), otherKey));
    await refused(`a token minted for ${O.label} (its key, issuer and audience)`, signEdDsa({ alg: "EdDSA" }, { ...loginClaims(O.id, localpart) }, otherKey));
    const good = h.mint(localpart).split(".");
    await refused(`a valid token whose claims were changed after signing (sub -> admin${TAG})`, `${good[0]}.${b64url({ ...JSON.parse(Buffer.from(good[1], "base64url")), sub: `admin${TAG}` })}.${good[2]}`);
    await refused('an unsigned token (alg "none")', unsigned({ alg: "none", typ: "JWT" }, base()));
    await refused('an unsigned token (alg "none") with an empty signature and the EdDSA claims', unsigned({ alg: "none" }, base()));
    await refused("an HS256 token keyed with this home's public key PEM (algorithm confusion)", hs256(base(), pem));
    await refused("an HS256 token keyed with the public key PEM without its final newline", hs256(base(), pem.trimEnd()));
    // Behaviour the bridge has to live with, recorded rather than hidden.
    const skew = await h.jwtLogin(signEdDsa({ alg: "EdDSA" }, { ...base(), iat: now - 90, exp: now - 30 }, h.key));
    check(`${L}: records: a token 30 s past exp is still accepted (Synapse allows 120 s of clock skew)`, skew.status === 200, h.err(skew));
    const noExp = await h.jwtLogin(signEdDsa({ alg: "EdDSA" }, without("exp"), h.key));
    check(`${L}: records: a token with no exp claim is accepted`, noExp.status === 200, `${h.err(noExp)} device ${noExp.json.device_id}`);
    finding(`${L}: Synapse's jwt_config cannot require exp: a token minted without one never expires. The minter must always set exp; only the private key's secrecy bounds the damage.`);
    const replay = h.mint(localpart);
    const rp1 = await h.jwtLogin(replay);
    const rp2 = await h.jwtLogin(replay);
    check(`${L}: records: the same token used twice within its lifetime signs in twice, as two devices`,
        rp1.status === 200 && rp2.status === 200 && rp1.json.device_id !== rp2.json.device_id, `first ${rp1.status} device ${rp1.json.device_id}; second ${rp2.status} device ${rp2.json.device_id}`);
    finding(`${L}: Synapse does not track jti: a token copied in transit signs in again, each time as a new, unverified device, until exp plus 120 s of skew (3 minutes for a 60 s token).`);
    const ghost = `ghost${TAG}`;
    const before = await api(H, "GET", `/_synapse/admin/v2/users/${enc(`@${ghost}:${H.name}`)}`, admin.token);
    const g = await h.jwtLogin(h.mint(ghost));
    const after = await api(H, "GET", `/_synapse/admin/v2/users/${enc(`@${ghost}:${H.name}`)}`, admin.token);
    check(`${L}: records: a token for a localpart with no account creates the account (with enable_registration: false)`,
        before.status === 404 && g.status === 200 && after.status === 200, `admin lookup before: ${before.status}; JWT login ${g.status} as ${g.json.user_id}; admin lookup after: ${after.status}`);
    finding(`${L}: Synapse 1.167's JWT login always creates an account for an unknown subject (create_non_existent_users=True is hard-coded; no setting turns it off). The bridge provisions accounts first anyway; the consequence is that the login-key holder can also create accounts for any free localpart.`);
    const asAdmin = await h.jwtLogin(h.mint(`admin${TAG}`));
    const adminList = await api(H, "GET", "/_synapse/admin/v2/users?limit=1", asAdmin.json.access_token);
    check(`${L}: records: a token whose subject is a server admin's localpart signs in as that admin, with admin API access`,
        asAdmin.status === 200 && adminList.status === 200, `login ${asAdmin.status} as ${asAdmin.json.user_id}; admin API with that token: ${adminList.status}`);
    finding(`${L}: JWT login cannot exclude accounts: whoever holds the login signing key can sign in as any local account, including a server admin account, and then holds that admin's powers.`);

    step(`${L}: cross-signing: first upload, then replacement`);
    const cs1 = h.crossSigning(user.userId);
    const first = await h.uploadCrossSigning(d1.token, cs1.body);
    check(`${L}: the first cross-signing upload from the JWT device needs no extra authentication`,
        first.status === 200 && (await h.masterKey(d1.token, user.userId)) === cs1.masterPub, `${first.status} ${short(first.json)}; master key published`);
    const cs2 = h.crossSigning(user.userId);
    const ask = await h.uploadCrossSigning(d1.token, cs2.body);
    const session = ask.json.session;
    check(`${L}: replacing the master key asks for interactive auth with the password stage only`,
        ask.status === 401 && h.flowsOf(ask) === JSON.stringify([["m.login.password"]]) && Boolean(session), `${ask.status} flows=${h.flowsOf(ask)}`);
    const unchanged = async () => (await h.masterKey(d1.token, user.userId)) === cs1.masterPub;
    const viaJwt = await h.uploadCrossSigning(d1.token, cs2.body, { type: JWT, token: h.mint(localpart), session });
    check(`${L}: a fresh login token is not accepted as the interactive-auth stage`, viaJwt.status >= 400 && (await unchanged()), `${h.err(viaJwt)}; master key unchanged`);
    const viaPuppet = await h.uploadCrossSigning(puppet.json.access_token, cs2.body);
    const viaPuppetDummy = await h.uploadCrossSigning(puppet.json.access_token, cs2.body, { type: "m.login.dummy", session: viaPuppet.json.session });
    check(`${L}: an admin "login as user" token gets the same password prompt and cannot skip it`,
        viaPuppet.status === 401 && h.flowsOf(viaPuppet) === JSON.stringify([["m.login.password"]]) && viaPuppetDummy.status >= 400 && (await unchanged()),
        `${viaPuppet.status} flows=${h.flowsOf(viaPuppet)}; with m.login.dummy: ${h.err(viaPuppetDummy)}; master key unchanged`);
    const taken = crypto.randomBytes(16).toString("hex");
    const reset = await api(H, "POST", `/_synapse/admin/v1/reset_password/${enc(user.userId)}`, admin.token, { new_password: taken, logout_devices: false });
    check(`${L}: the admin API cannot reset the user's password (reset_password)`, reset.status === 403, h.err(reset));
    const put = await api(H, "PUT", `/_synapse/admin/v2/users/${enc(user.userId)}`, admin.token, { password: taken, logout_devices: false });
    check(`${L}: the admin API cannot set the user's password (PUT /v2/users)`, put.status === 403, h.err(put));
    const own = await api(H, "POST", "/_matrix/client/v3/account/password", d1.token, { new_password: taken, logout_devices: false });
    const ownAuthed = await api(H, "POST", "/_matrix/client/v3/account/password", d1.token, { new_password: taken, logout_devices: false, auth: h.passwordAuth(user.userId, user.password, own.json.session) });
    check(`${L}: the user cannot change the password either, even after re-authenticating`, ownAuthed.status === 403, `without auth ${h.err(own)}; with the right password ${h.err(ownAuthed)}`);
    const withTaken = await h.uploadCrossSigning(d1.token, cs2.body, h.passwordAuth(user.userId, taken, session));
    check(`${L}: the password the admin tried to set does not pass interactive auth`, withTaken.status === 401 && (await unchanged()), `${h.err(withTaken)}; master key unchanged`);
    const allow = await api(H, "POST", `/_synapse/admin/v1/users/${enc(user.userId)}/_allow_cross_signing_replacement_without_uia`, admin.token, {});
    const afterAllow = await h.uploadCrossSigning(d1.token, cs2.body);
    check(`${L}: the admin "allow replacement without interactive auth" route answers, but without the authentication service it changes nothing`,
        allow.status === 200 && afterAllow.status === 401 && (await unchanged()), `allow: ${allow.status} ${short(allow.json)}; replacement afterwards: ${afterAllow.status} flows=${h.flowsOf(afterAllow)}; master key unchanged`);
    const fresh = await h.uploadCrossSigning(d1.token, cs2.body);
    const viaPassword = await h.uploadCrossSigning(d1.token, cs2.body, h.passwordAuth(user.userId, user.password, fresh.json.session));
    check(`${L}: the holder of the re-authentication password can replace the master key`,
        viaPassword.status === 200 && (await h.masterKey(d1.token, user.userId)) === cs2.masterPub, `${viaPassword.status}; new master key published: ${(await h.masterKey(d1.token, user.userId)) === cs2.masterPub}`);
    const cs3 = h.crossSigning(user.userId);
    const viaPuppetPassword = await h.uploadCrossSigning(puppet.json.access_token, cs3.body);
    const pupPw = await h.uploadCrossSigning(puppet.json.access_token, cs3.body, h.passwordAuth(user.userId, user.password, viaPuppetPassword.json.session));
    check(`${L}: records: an admin "login as user" token together with that password can also replace it`,
        pupPw.status === 200 && (await h.masterKey(d1.token, user.userId)) === cs3.masterPub, `${pupPw.status}`);
    finding(`${L}: the re-authentication password is the only key to identity replacement here. Whoever holds it (under reset option R1, the backend) can replace the identity with any token of the user, an admin "login as user" token included. Replacement is loud to contacts, not impossible.`);
    const ghostToken = g.json.access_token;
    const gcs = h.crossSigning(g.json.user_id);
    const gFirst = await h.uploadCrossSigning(ghostToken, gcs.body);
    const gAsk = await h.uploadCrossSigning(ghostToken, h.crossSigning(g.json.user_id).body);
    check(`${L}: records: an account created by JWT login has no password, so after its first identity no stage can authorise a replacement`,
        gFirst.status === 200 && gAsk.status === 401 && h.flowsOf(gAsk) === "[]", `first ${gFirst.status}; replacement ${gAsk.status} flows=${h.flowsOf(gAsk)}`);

    step(`${L}: logout`);
    const e1 = await h.signIn(localpart);
    const e2 = await h.signIn(localpart);
    const o1 = await api(H, "POST", "/_matrix/client/v3/logout", e1.token, {});
    const w1 = await h.whoami(e1.token);
    const left = await h.devices(e2.token);
    check(`${L}: logging out one JWT device deletes that device`, o1.status === 200 && w1.status === 401 && !left.includes(e1.deviceId), `logout ${o1.status}; its token ${w1.status}; devices=${short(left)}`);
    const all = await api(H, "POST", "/_matrix/client/v3/logout/all", e2.token, {});
    const adminDevices = await api(H, "GET", `/_synapse/admin/v2/users/${enc(user.userId)}/devices`, admin.token);
    const tokensAfter = await Promise.all([e2.token, d1.token].map(async (t) => (await h.whoami(t)).status));
    check(`${L}: the user's own "log out all devices" removes every JWT-created device`,
        all.status === 200 && adminDevices.json.total === 0 && tokensAfter.every((s) => s === 401), `logout/all ${all.status}; devices left (admin view): ${adminDevices.json.total}; earlier tokens: ${tokensAfter}`);
    const pAfter = await h.whoami(puppet.json.access_token);
    check(`${L}: records: an admin "login as user" token survives the user's "log out all devices"`, pAfter.status === 200 && pAfter.json.user_id === user.userId,
        `${pAfter.status} ${short(pAfter.json)}`);
    finding(`${L}: an admin "login as user" token is invisible in the user's device list and survives their "log out all"; the bridge must never use one for a person.`);
    const f1 = await h.signIn(localpart);
    const del = await api(H, "POST", `/_synapse/admin/v2/users/${enc(user.userId)}/delete_devices`, admin.token, { devices: [f1.deviceId] });
    const wf1 = await h.whoami(f1.token);
    check(`${L}: the admin delete_devices route removes a JWT device and its token`, del.status === 200 && wf1.status === 401, `delete_devices ${del.status}; its token ${wf1.status}`);

    step(`${L}: account deactivation with erase`);
    const k1 = await h.signIn(localpart);
    const masterBefore = await h.masterKey(k1.token, user.userId);
    const deact = await api(H, "POST", `/_synapse/admin/v1/deactivate/${enc(user.userId)}`, admin.token, { erase: true });
    const ownSession = (await h.whoami(k1.token)).status;
    check(`${L}: admin deactivation with erase ends the user's own sessions`, deact.status === 200 && ownSession === 401, `deactivate ${deact.status} ${short(deact.json)}; the JWT device's token afterwards: ${ownSession}`);
    const pupWho = await h.whoami(puppet.json.access_token);
    const pupRoom = await api(H, "POST", "/_matrix/client/v3/createRoom", puppet.json.access_token, { preset: "private_chat" });
    const pupName = await api(H, "PUT", `/_matrix/client/v3/profile/${enc(user.userId)}/displayname`, puppet.json.access_token, { displayname: "after erase" });
    check(`${L}: records: an admin "login as user" token made before the deactivation survives it, and still acts as the erased user`,
        pupWho.status === 200 && pupRoom.status === 200, `whoami ${pupWho.status} ${pupWho.json.user_id}; createRoom ${pupRoom.status}; set display name ${pupName.status}`);
    finding(`${L}: deactivation with erase does NOT end an admin "login as user" token: Synapse stores it as the admin's token (user_id = the admin, puppets_user_id = the user), so deleting the user's tokens misses it. It kept working as the erased user (createRoom ${pupRoom.status}, set display name ${pupName.status}). The design's "deletes all devices and tokens, puppet ones included" is wrong; such a token ends only with the admin's own tokens or its valid_until_ms.`);
    const deadLogin = await h.jwtLogin(h.mint(localpart));
    check(`${L}: JWT login for the deactivated localpart is refused`, deadLogin.status === 403 && deadLogin.json.errcode === "M_USER_DEACTIVATED", h.err(deadLogin));
    let rereg;
    try { await register(H, localpart); rereg = "registered"; } catch (error) { rereg = String(error.message); }
    check(`${L}: the localpart cannot be registered again`, /M_USER_IN_USE/.test(rereg), short(rereg, 300));
    // What an operator with the admin API can still do afterwards. On a fresh
    // database Synapse builds the profiles.full_user_id unique index in a
    // background update, and reactivation's profile upsert fails with a 500
    // until it exists, so wait for that background update first.
    const waited = Date.now();
    let pending = ctx.psql(H, "select update_name from background_updates where update_name = 'profiles_full_user_id_key_idx'");
    while (pending.length > 0 && Date.now() - waited < 120_000) {
        await ctx.sleep(500);
        pending = ctx.psql(H, "select update_name from background_updates where update_name = 'profiles_full_user_id_key_idx'");
    }
    if (pending.length > 0 || Date.now() - waited > 1000) {
        console.log(`NOTE  ${L}: waited ${((Date.now() - waited) / 1000).toFixed(1)}s for Synapse's profiles_full_user_id_key_idx background update before reactivating (still pending: ${short(pending.map((r) => r[0]))})`);
    }
    const react = await api(H, "PUT", `/_synapse/admin/v2/users/${enc(user.userId)}`, admin.token, { deactivated: false });
    const back = await h.jwtLogin(h.mint(localpart));
    const masterAfter = back.status === 200 ? await h.masterKey(back.json.access_token, user.userId) : null;
    check(`${L}: records: the admin API can reactivate an erased account, and JWT login then works for it again`,
        react.status === 200 && react.json.deactivated === false && back.status === 200, `reactivate ${react.status} deactivated=${react.json.deactivated} erased=${react.json.erased}; JWT login ${h.err(back)} device ${back.json.device_id}`);
    const replaceAfter = back.status === 200 ? await h.uploadCrossSigning(back.json.access_token, h.crossSigning(user.userId).body) : { status: 0, json: {} };
    check(`${L}: records: the old cross-signing identity is still published after reactivation, and with the password cleared nothing can replace it`,
        masterAfter === masterBefore && masterBefore !== null && replaceAfter.status === 401 && h.flowsOf(replaceAfter) === "[]",
        `master key before deactivation = after reactivation: ${masterAfter === masterBefore}; replacement ${replaceAfter.status} flows=${h.flowsOf(replaceAfter)}`);
    finding(`${L}: deactivation with erase is not final against the operator: the admin API reactivates the account (PUT /_synapse/admin/v2/users {deactivated:false}), and the login-key holder can then sign in as it. Deactivation does not remove the cross-signing keys, and the password it clears cannot be set again, so the reactivated account keeps an identity nobody holds and can never replace; its new devices stay unverified.`);
}

// ---- Tuwunel (optional home B) ----------------------------------------------
async function tuwunelSignin(ctx, H, O) {
    const { check, step, finding, api, short, register, TAG, STATE } = ctx;
    const h = helpers(ctx, H);
    const L = `${H.label} (Tuwunel)`;

    step(`${L}: sign-in settings`);
    const flows = await api(H, "GET", "/_matrix/client/v3/login");
    const types = (flows.json.flows ?? []).map((f) => f.type);
    check(`${L}: /login offers JWT login and not password login`, types.includes(JWT) && !types.includes("m.login.password"), `flows=${short(types)}`);
    const localpart = `pjwt${TAG}`;
    const user = await register(H, localpart);
    const pw = await api(H, "POST", "/_matrix/client/v3/login", undefined, { type: "m.login.password", identifier: { type: "m.id.user", user: localpart }, password: user.password });
    check(`${L}: shared-secret registration works, and its password cannot sign in`, Boolean(user.token) && pw.status >= 400 && !pw.json.access_token, `${user.userId}; password login ${h.err(pw)}`);

    step(`${L}: JWT login end to end`);
    const r1 = await h.jwtLogin(h.mint(localpart), { initial_device_display_name: "Web browser" });
    const d1 = { token: r1.json.access_token, deviceId: r1.json.device_id };
    const list = d1.token ? await h.devices(d1.token) : [];
    const dk = h.deviceKeys(user.userId, d1.deviceId ?? "NONE");
    const up = await api(H, "POST", "/_matrix/client/v3/keys/upload", d1.token, { device_keys: dk.keys });
    check(`${L}: a minted EdDSA token signs in with a device that is listed and can upload keys`,
        r1.status === 200 && Boolean(d1.deviceId) && list.includes(d1.deviceId) && up.status === 200, `${r1.status} device ${d1.deviceId}; listed ${list.includes(d1.deviceId)}; /keys/upload ${up.status}`);

    step(`${L}: token hygiene`);
    const now = h.now();
    const base = () => loginClaims(H.id, localpart);
    const pem = fs.readFileSync(path.join(H.state, "login-jwt.pub.pem"), "utf8");
    const refused = async (name, token) => {
        const r = await h.jwtLogin(token);
        return check(`${L}: refused: ${name}`, r.status >= 400 && r.status < 500 && !r.json.access_token, h.err(r));
    };
    const without = (claim) => { const c = base(); delete c[claim]; return c; };
    await refused("an expired token (exp 300 s ago)", signEdDsa({ alg: "EdDSA" }, { ...base(), iat: now - 360, exp: now - 300 }, h.key));
    await refused("a token with no exp claim (require_exp)", signEdDsa({ alg: "EdDSA" }, without("exp"), h.key));
    await refused(`a token for another audience (${O.name})`, signEdDsa({ alg: "EdDSA" }, { ...base(), aud: O.name }, h.key));
    await refused(`a token from another issuer (${issuerFor(O.id)})`, signEdDsa({ alg: "EdDSA" }, { ...base(), iss: issuerFor(O.id) }, h.key));
    await refused(`this home's claims signed with ${O.label}'s login key`, signEdDsa({ alg: "EdDSA" }, base(), loginPrivateKey(STATE, O.id)));
    await refused('an unsigned token (alg "none")', unsigned({ alg: "none", typ: "JWT" }, base()));
    await refused("an HS256 token keyed with this home's public key PEM (algorithm confusion)", hs256(base(), pem));
    await refused("a token for a localpart with no account (register_user = false)", h.mint(`ghost${TAG}`));
    const replay = h.mint(localpart);
    const rp1 = await h.jwtLogin(replay);
    const rp2 = await h.jwtLogin(replay);
    console.log(`NOTE  ${L}: the same token used twice: first ${rp1.status} device ${rp1.json.device_id}, second ${rp2.status} device ${rp2.json.device_id}${rp2.status === 200 ? " (no jti tracking here either)" : ""}.`);

    step(`${L}: cross-signing: first upload, then replacement`);
    const cs1 = h.crossSigning(user.userId);
    const first = await h.uploadCrossSigning(d1.token, cs1.body);
    check(`${L}: the first cross-signing upload needs no extra authentication`, first.status === 200 && (await h.masterKey(d1.token, user.userId)) === cs1.masterPub, `${first.status} ${short(first.json)}`);
    const cs2 = h.crossSigning(user.userId);
    const ask = await h.uploadCrossSigning(d1.token, cs2.body);
    check(`${L}: replacing the master key asks for interactive auth`, ask.status === 401 && Boolean(ask.json.session), `${ask.status} flows=${h.flowsOf(ask)}`);
    const viaJwt = await h.uploadCrossSigning(d1.token, cs2.body, { type: JWT, token: h.mint(localpart), session: ask.json.session });
    const replaced = (await h.masterKey(d1.token, user.userId)) === cs2.masterPub;
    check(`${L}: a fresh login token as the interactive-auth stage gives a consistent result`, (viaJwt.status === 200) === replaced,
        `${h.err(viaJwt)}; master key replaced: ${replaced}`);
    if (replaced) {
        finding(`${L}: Tuwunel 2.1.0 accepts a freshly minted login token as the interactive-auth stage that replaces a cross-signing identity (flows offered: ${h.flowsOf(ask)}). On Tuwunel the login signing key alone can replace anyone's identity; any home we run is therefore Synapse.`);
    } else {
        finding(`${L}: Tuwunel 2.1.0 did NOT accept a login token as the interactive-auth stage for replacing a cross-signing identity (${h.err(viaJwt)}; flows offered: ${h.flowsOf(ask)}). The design's reading of the binary is not confirmed.`);
    }
    console.log(`SKIP  ${L}: logout, admin "login as user", password reset, deactivation and the allow-replacement route are checked on Synapse homes only; the identity bridge runs its homes on Synapse (D-S4-TUWUNEL).`);
}

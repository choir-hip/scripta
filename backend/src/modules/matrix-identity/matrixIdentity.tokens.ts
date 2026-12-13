// Login tokens for the homeserver's JWT login (`org.matrix.login.jwt`): a
// compact JWS signed ES256 with node:crypto, no dependency.
//
// What a token is worth, and why it is minted the way it is (see
// docs/matrix-identity.md):
// - Synapse signs in whoever `sub` names, and creates the account if it does
//   not exist; it would do so for an admin account too. So a token is minted
//   only for a localpart this module has itself recorded as an active person
//   account for the signed-in caller. The minter refuses anything that is not
//   a person localpart; callers never pass client input here.
// - Synapse cannot require `exp` and does not track `jti`: a copied token
//   signs in again, each time as a new unverified device, until `exp` plus
//   Synapse's 120 s clock skew. So `exp` is always set, always 60 s after
//   `iat`; the token travels only in a no-store response over the caller's
//   own authenticated session, and is never logged.
import crypto from "node:crypto";
import { isAgentLocalpart, isPersonLocalpart } from "./matrixIdentity.shared";

export const LOGIN_TOKEN_TTL_SECONDS = 60;

export interface LoginTokenClaims {
  sub: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
  jti: string;
}

const b64url = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

function signLoginJwt(args: {
  localpart: string;
  serverName: string;
  issuer: string;
  signingKey: crypto.KeyObject;
  now?: number;
}): { token: string; claims: LoginTokenClaims } {
  if (!args.serverName || !args.issuer) throw new Error("login token needs an audience and an issuer");
  const iat = args.now ?? Math.floor(Date.now() / 1000);
  const claims: LoginTokenClaims = {
    sub: args.localpart,
    iss: args.issuer,
    aud: args.serverName,
    iat,
    exp: iat + LOGIN_TOKEN_TTL_SECONDS,
    jti: crypto.randomBytes(16).toString("hex"),
  };
  const input = `${b64url({ alg: "ES256", typ: "JWT" })}.${b64url(claims)}`;
  // JWS wants the raw r||s signature (IEEE P1363), not DER.
  const signature = crypto.sign("sha256", Buffer.from(input), {
    key: args.signingKey,
    dsaEncoding: "ieee-p1363",
  });
  return { token: `${input}.${signature.toString("base64url")}`, claims };
}

export function mintLoginToken(args: {
  localpart: string;
  serverName: string;
  issuer: string;
  signingKey: crypto.KeyObject;
  /** Seconds since the epoch; tests pin it. */
  now?: number;
}): { token: string; claims: LoginTokenClaims } {
  if (!isPersonLocalpart(args.localpart)) {
    throw new Error("login tokens are minted only for person localparts");
  }
  return signLoginJwt(args);
}

/**
 * Mint an ES256 login token strictly for an agent principal's `a…` localpart.
 * Refuses `p…` person localparts and any non-agent localpart.
 */
export function mintAgentJwtToken(args: {
  localpart: string;
  serverName: string;
  issuer: string;
  signingKey: crypto.KeyObject;
  /** Seconds since the epoch; tests pin it. */
  now?: number;
}): { token: string; claims: LoginTokenClaims } {
  if (!isAgentLocalpart(args.localpart)) {
    throw new Error("agent login tokens are minted only for agent localparts");
  }
  return signLoginJwt(args);
}

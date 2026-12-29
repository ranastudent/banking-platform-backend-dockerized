import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

/*
 * A software passkey for tests: does what a phone or Windows Hello does when
 * the browser calls navigator.credentials, so the server's WebAuthn checks run
 * for real. ES256 key, "none" attestation, user verified.
 */

const b64url = (data: Uint8Array | string) => Buffer.from(data).toString("base64url");
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest();

// Just enough CBOR for an attestation object and a COSE key.
const head = (major: number, n: number): Buffer => {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
};
type Cbor = number | string | Uint8Array | Map<Cbor, Cbor> | { [key: string]: Cbor };
const cbor = (value: Cbor): Buffer => {
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") { const t = Buffer.from(value, "utf8"); return Buffer.concat([head(3, t.length), t]); }
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), Buffer.from(value)]);
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
};

export type SoftPasskey = {
  credentialId: string;
  /** The answer to navigator.credentials.create(). */
  register: (options: { challenge: string; rp: { id?: string }; user: { id: string } }, origin: string) => Record<string, unknown>;
  /** The answer to navigator.credentials.get(). */
  signIn: (options: { challenge: string; rpId?: string }, origin: string, tamper?: boolean) => Record<string, unknown>;
};

export const createSoftPasskey = (): SoftPasskey => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const rawId = randomBytes(32);
  const credentialId = b64url(rawId);
  let counter = 0;
  let userHandle = "";
  let rpId = "";

  const coseKey = cbor(new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]));
  const counterBytes = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };

  return {
    credentialId,
    register(options, origin) {
      rpId = options.rp.id ?? new URL(origin).hostname;
      userHandle = options.user.id;
      const clientDataJSON = JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin, crossOrigin: false });
      const idLength = Buffer.alloc(2); idLength.writeUInt16BE(rawId.length);
      const authData = Buffer.concat([sha256(rpId), Buffer.from([0x45]), counterBytes(0), Buffer.alloc(16), idLength, rawId, coseKey]);
      return {
        id: credentialId, rawId: credentialId, type: "public-key", authenticatorAttachment: "platform", clientExtensionResults: {},
        response: {
          clientDataJSON: b64url(clientDataJSON),
          attestationObject: b64url(cbor({ fmt: "none", attStmt: {}, authData })),
          transports: ["internal"],
        },
      };
    },
    signIn(options, origin, tamper = false) {
      counter += 1;
      const clientDataJSON = JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin, crossOrigin: false });
      const authData = Buffer.concat([sha256(options.rpId ?? rpId), Buffer.from([0x05]), counterBytes(counter)]);
      const signature = sign("sha256", Buffer.concat([authData, sha256(clientDataJSON)]), privateKey as KeyObject);
      if (tamper) signature[signature.length - 1] ^= 0xff;
      return {
        id: credentialId, rawId: credentialId, type: "public-key", authenticatorAttachment: "platform", clientExtensionResults: {},
        response: { clientDataJSON: b64url(clientDataJSON), authenticatorData: b64url(authData), signature: b64url(signature), userHandle },
      };
    },
  };
};

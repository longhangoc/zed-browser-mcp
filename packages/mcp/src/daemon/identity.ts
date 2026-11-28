import { randomUUID, webcrypto } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  PAIRING_KEY_ALGORITHM,
  PAIRING_SIGN_ALGORITHM,
  pairingPayload,
} from "@zed-browser-mcp/protocol";

export interface Identity {
  publicKey: string;
  privateKey: string;
  publicKeyCrypto: webcrypto.CryptoKey;
  privateKeyCrypto: webcrypto.CryptoKey;
}

interface StoredIdentity {
  version: number;
  publicKey: string;
  privateKey: string;
}

const textEncoder = new TextEncoder();

async function importIdentity(publicKey: string, privateKey: string): Promise<Identity> {
  const spkiBytes = Buffer.from(publicKey, "base64");
  const pkcs8Bytes = Buffer.from(privateKey, "base64");

  const [publicKeyCrypto, privateKeyCrypto] = await Promise.all([
    webcrypto.subtle.importKey("spki", spkiBytes, PAIRING_KEY_ALGORITHM, true, ["verify"]),
    webcrypto.subtle.importKey("pkcs8", pkcs8Bytes, PAIRING_KEY_ALGORITHM, true, ["sign"]),
  ]);

  return {
    publicKey,
    privateKey,
    publicKeyCrypto,
    privateKeyCrypto,
  };
}

async function readIdentityFile(identityPath: string): Promise<Identity> {
  const raw = fs.readFileSync(identityPath, "utf8");
  const parsed = JSON.parse(raw) as Partial<StoredIdentity>;
  if (
    typeof parsed.publicKey !== "string" ||
    parsed.publicKey.length === 0 ||
    typeof parsed.privateKey !== "string" ||
    parsed.privateKey.length === 0
  ) {
    throw new Error(`Invalid identity file at ${identityPath}`);
  }
  return importIdentity(parsed.publicKey, parsed.privateKey);
}

export async function loadOrCreateIdentity(homeDir: string): Promise<Identity> {
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const identityPath = path.join(homeDir, "identity.json");

  try {
    return await readIdentityFile(identityPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  const keyPair = await webcrypto.subtle.generateKey(PAIRING_KEY_ALGORITHM, true, [
    "sign",
    "verify",
  ]);
  const [spkiBuf, pkcs8Buf] = await Promise.all([
    webcrypto.subtle.exportKey("spki", keyPair.publicKey),
    webcrypto.subtle.exportKey("pkcs8", keyPair.privateKey),
  ]);

  const publicKey = Buffer.from(spkiBuf).toString("base64");
  const privateKey = Buffer.from(pkcs8Buf).toString("base64");
  const payload: StoredIdentity = {
    version: 1,
    publicKey,
    privateKey,
  };

  const tmpPath = path.join(homeDir, `.identity.json.${process.pid}.${randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    try {
      fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + "\n", "utf8");
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(tmpPath, 0o600);

    try {
      fs.linkSync(tmpPath, identityPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EEXIST") {
        return await readIdentityFile(identityPath);
      }
      throw err;
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors on temp file.
    }
  }

  return {
    publicKey,
    privateKey,
    publicKeyCrypto: keyPair.publicKey,
    privateKeyCrypto: keyPair.privateKey,
  };
}

export async function signPairingPayload(
  identity: Identity,
  challenge: string,
  port: number,
  pairingCommitmentValue: string,
): Promise<string> {
  const payload = pairingPayload(challenge, port, pairingCommitmentValue);
  const signature = await webcrypto.subtle.sign(
    PAIRING_SIGN_ALGORITHM,
    identity.privateKeyCrypto,
    textEncoder.encode(payload),
  );
  return Buffer.from(signature).toString("base64");
}

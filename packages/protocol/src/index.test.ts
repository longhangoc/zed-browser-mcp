import { describe, expect, it } from "vitest";
import { webcrypto } from "node:crypto";
import {
  RELAY_PORTS,
  RELAY_PRODUCT,
  RELAY_PROTOCOL_VERSION,
  SELF_BUILT_EXTENSION_ID,
  RelayCloseCode,
  isValidRelayPort,
  pairingPayload,
  createPairingNonce,
  pairingCommitment,
  pairingCode,
  verifyWelcome,
  pairingRequiredMessage,
} from "./index.js";

describe("protocol", () => {
  it("exposes isolated relay constants and port validation", () => {
    expect(RELAY_PRODUCT).toBe("zed-browser-mcp");
    expect(RELAY_PROTOCOL_VERSION).toBe(1);
    expect(RELAY_PORTS).toEqual([9210, 9211, 9212]);
    expect(SELF_BUILT_EXTENSION_ID).toMatch(/^[a-p]{32}$/);
    expect(RelayCloseCode.PROTOCOL_ERROR).toBeGreaterThanOrEqual(4000);
    expect(RelayCloseCode.PAIRING_REJECTED).toBeGreaterThanOrEqual(4000);

    expect(isValidRelayPort(9210)).toBe(true);
    expect(isValidRelayPort(1024)).toBe(true);
    expect(isValidRelayPort(65535)).toBe(true);
    expect(isValidRelayPort(9008)).toBe(true);
    expect(isValidRelayPort(9013)).toBe(true);

    expect(isValidRelayPort(80)).toBe(false);
    expect(isValidRelayPort(1023)).toBe(false);
    expect(isValidRelayPort(65536)).toBe(false);
    expect(isValidRelayPort(9009)).toBe(false);
    expect(isValidRelayPort(9010)).toBe(false);
    expect(isValidRelayPort(9011)).toBe(false);
    expect(isValidRelayPort(9012)).toBe(false);
    expect(isValidRelayPort(9210.5)).toBe(false);
    expect(isValidRelayPort(Number.NaN)).toBe(false);
    expect(isValidRelayPort(-1)).toBe(false);
  });

  it("derives identical 6-digit pairing codes and rejects cross-port relay welcome", async () => {
    const keyPair = await webcrypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const spki = Buffer.from(
      await webcrypto.subtle.exportKey("spki", keyPair.publicKey),
    ).toString("base64");
    const challenge = createPairingNonce();
    const daemonNonce = createPairingNonce();
    const extNonce = createPairingNonce();
    const commitment = await pairingCommitment(daemonNonce);
    const payload = pairingPayload(challenge, 9210, commitment);
    const sig = Buffer.from(
      await webcrypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        keyPair.privateKey,
        new TextEncoder().encode(payload),
      ),
    ).toString("base64");

    const welcome = {
      type: "welcome" as const,
      protocolVersion: 1,
      publicKey: spki,
      pairingCommitment: commitment,
      signature: sig,
    };

    expect(await verifyWelcome(welcome, challenge, 9210)).toBe(true);
    expect(await verifyWelcome(welcome, challenge, 9211)).toBe(false);
    expect(await verifyWelcome(welcome, "wrong-challenge", 9210)).toBe(false);
    expect(
      await verifyWelcome({ ...welcome, protocolVersion: 2 }, challenge, 9210),
    ).toBe(false);
    expect(
      await verifyWelcome({ ...welcome, publicKey: "not-valid-b64!!!" }, challenge, 9210),
    ).toBe(false);

    const codeA = await pairingCode(spki, extNonce, daemonNonce);
    const codeB = await pairingCode(spki, extNonce, daemonNonce);
    const codeC = await pairingCode(spki, createPairingNonce(), daemonNonce);
    expect(codeA).toMatch(/^\d{3} \d{3}$/);
    expect(codeA).toBe(codeB);
    expect(codeC).not.toBe(codeA);
  });

  it("formats pairing required guidance with optional 6-digit code", () => {
    expect(pairingRequiredMessage("123 456")).toContain("123 456");
    expect(pairingRequiredMessage("123 456")).toContain("Allow");
    expect(pairingRequiredMessage()).toContain("Allow");
  });
});

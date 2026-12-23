import { ecb } from "@noble/ciphers/aes";
import { scrypt } from "scrypt-js";
import nacl from "tweetnacl";
import { CryptSettings, FilenameEncryptionMode, normalizePath } from "../types";

/** RClone Crypt default 16-byte salt when password2 is omitted */
const DEFAULT_SALT = new Uint8Array([
  0xa8, 0x0d, 0xf4, 0x3a, 0x8f, 0xbd, 0x03, 0x08,
  0xa7, 0xca, 0xb8, 0x3e, 0x58, 0x1f, 0x86, 0xb1,
]);

/** RClone Crypt file magic header: "RCLONE\x00\x00" */
const FILE_MAGIC = new Uint8Array([
  0x52, 0x43, 0x4c, 0x4f, 0x4e, 0x45, 0x00, 0x00,
]);

const NONCE_SIZE = 24;
const HEADER_SIZE = FILE_MAGIC.length + NONCE_SIZE; // 32 bytes
const BLOCK_DATA_SIZE = 64 * 1024; // 65536 bytes plaintext per chunk
const BLOCK_HEADER_SIZE = nacl.secretbox.overheadLength; // 16 bytes Poly1305 MAC
const BLOCK_ENC_SIZE = BLOCK_DATA_SIZE + BLOCK_HEADER_SIZE; // 65552 bytes encrypted per chunk
const AES_BLOCK_SIZE = 16;
const EME_MAX_BLOCKS = 128;

/** RFC 4648 base32hex alphabet (lowercase, no padding) used by rclone standard mode */
const BASE32HEX_ALPHABET = "0123456789abcdefghijklmnopqrstuv";
const BASE32HEX_LOOKUP: Record<string, number> = {};
for (let i = 0; i < BASE32HEX_ALPHABET.length; i++) {
  BASE32HEX_LOOKUP[BASE32HEX_ALPHABET[i]] = i;
  BASE32HEX_LOOKUP[BASE32HEX_ALPHABET[i].toUpperCase()] = i;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const arr of arrays) total += arr.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function incrementNonce(nonce: Uint8Array): void {
  for (let i = 0; i < nonce.length; i++) {
    const next = nonce[i] + 1;
    nonce[i] = next & 0xff;
    if (next <= 0xff) {
      break;
    }
  }
}

function base32hexEncode(data: Uint8Array): string {
  if (data.length === 0) return "";
  let bits = 0;
  let value = 0;
  let out = "";

  for (let i = 0; i < data.length; i++) {
    value = (value << 8) | data[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32HEX_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32HEX_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function base32hexDecode(encoded: string): Uint8Array {
  if (!encoded) return new Uint8Array(0);
  let bits = 0;
  let value = 0;
  const out: number[] = [];

  for (let i = 0; i < encoded.length; i++) {
    const ch = encoded[i];
    if (ch === "=") break;
    const idx = BASE32HEX_LOOKUP[ch];
    if (idx === undefined) {
      throw new Error(`Invalid base32hex character: "${ch}"`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function pkcs7Pad(data: Uint8Array, blockSize: number): Uint8Array {
  const padLen = blockSize - (data.length % blockSize);
  const out = new Uint8Array(data.length + padLen);
  out.set(data);
  out.fill(padLen, data.length);
  return out;
}

function pkcs7Unpad(data: Uint8Array, blockSize: number): Uint8Array {
  if (data.length === 0 || data.length % blockSize !== 0) {
    throw new Error("Invalid PKCS#7 padded data length");
  }
  const padLen = data[data.length - 1];
  if (padLen === 0 || padLen > blockSize || padLen > data.length) {
    throw new Error("Invalid PKCS#7 padding byte");
  }
  for (let i = data.length - padLen; i < data.length; i++) {
    if (data[i] !== padLen) {
      throw new Error("Invalid PKCS#7 padding sequence");
    }
  }
  return data.slice(0, data.length - padLen);
}

/**
 * GF(2^128) multiply by 2 (little-endian convention as used in github.com/rfjakob/eme).
 */
function multBy2(inp: Uint8Array): Uint8Array {
  const out = new Uint8Array(AES_BLOCK_SIZE);
  out[0] = (inp[0] << 1) & 0xff;
  if ((inp[15] & 0x80) !== 0) {
    out[0] ^= 0x87;
  }
  for (let j = 1; j < AES_BLOCK_SIZE; j++) {
    out[j] = ((inp[j] << 1) | (inp[j - 1] >>> 7)) & 0xff;
  }
  return out;
}

function xorBlocks(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(AES_BLOCK_SIZE);
  for (let i = 0; i < AES_BLOCK_SIZE; i++) {
    out[i] = a[i] ^ b[i];
  }
  return out;
}

interface DerivedCryptMaterial {
  dataKey: Uint8Array;
  nameKey: Uint8Array;
  nameTweak: Uint8Array;
  nameKeySum: number;
  l0: Uint8Array;
}

const DERIVED_KEY_CACHE = new Map<string, Promise<DerivedCryptMaterial>>();

/**
 * EME (ECB-Mix-ECB) wide-block cipher mode compatible with github.com/rfjakob/eme / rclone.
 * Uses batched ECB calls (3 cipher instances per segment instead of 2m+1) to respect
 * @noble/ciphers single-use cipher guards while minimizing AES key-schedule overhead.
 */
function emeTransform(
  nameKey: Uint8Array,
  l0: Uint8Array,
  tweak: Uint8Array,
  input: Uint8Array,
  encrypt: boolean
): Uint8Array {
  if (tweak.length !== AES_BLOCK_SIZE) {
    throw new Error(`EME tweak must be ${AES_BLOCK_SIZE} bytes`);
  }
  if (input.length === 0 || input.length % AES_BLOCK_SIZE !== 0) {
    throw new Error("EME input length must be a positive multiple of 16 bytes");
  }
  const m = input.length / AES_BLOCK_SIZE;
  if (m > EME_MAX_BLOCKS) {
    throw new Error(`EME supports at most ${EME_MAX_BLOCKS} blocks (2048 bytes)`);
  }

  // Build LTable using cached LTable[0] = 2 * AES_Enc(0^16)
  const LTable: Uint8Array[] = [l0];
  let Li = l0;
  for (let i = 1; i < m; i++) {
    Li = multBy2(Li);
    LTable.push(Li);
  }

  // Step 1: PPP = AES(P XOR L) in a single batched ECB pass
  const ppBuf = new Uint8Array(input.length);
  for (let j = 0; j < m; j++) {
    const off = j * AES_BLOCK_SIZE;
    const Lj = LTable[j];
    for (let k = 0; k < AES_BLOCK_SIZE; k++) {
      ppBuf[off + k] = input[off + k] ^ Lj[k];
    }
  }
  const c1 = ecb(nameKey, { disablePadding: true });
  const pppBuf = encrypt ? c1.encrypt(ppBuf) : c1.decrypt(ppBuf);

  // Step 2: MP = (XOR_{j=0..m-1} PPP[j]) XOR T
  const MP = new Uint8Array(tweak);
  for (let j = 0; j < m; j++) {
    const off = j * AES_BLOCK_SIZE;
    for (let k = 0; k < AES_BLOCK_SIZE; k++) {
      MP[k] ^= pppBuf[off + k];
    }
  }

  // Step 3: MC = AES(MP)
  const c2 = ecb(nameKey, { disablePadding: true });
  const MC = encrypt ? c2.encrypt(MP) : c2.decrypt(MP);

  // Step 4: M = MP XOR MC
  let M = xorBlocks(MP, MC);

  // Step 5: CCC[j] = PPP[j] XOR (2^j * M) for j = 1..m-1
  const cccBuf = new Uint8Array(input.length);
  for (let j = 1; j < m; j++) {
    M = multBy2(M);
    const off = j * AES_BLOCK_SIZE;
    for (let k = 0; k < AES_BLOCK_SIZE; k++) {
      cccBuf[off + k] = pppBuf[off + k] ^ M[k];
    }
  }

  // Step 6: CCC[0] = (XOR_{j=1..m-1} CCC[j]) XOR MC XOR T
  const CCC0 = xorBlocks(MC, tweak);
  for (let j = 1; j < m; j++) {
    const off = j * AES_BLOCK_SIZE;
    for (let k = 0; k < AES_BLOCK_SIZE; k++) {
      CCC0[k] ^= cccBuf[off + k];
    }
  }
  cccBuf.set(CCC0, 0);

  // Step 7: C = AES(CCC) XOR L in a single batched ECB pass
  const c3 = ecb(nameKey, { disablePadding: true });
  const ccBuf = encrypt ? c3.encrypt(cccBuf) : c3.decrypt(cccBuf);
  const output = new Uint8Array(input.length);
  for (let j = 0; j < m; j++) {
    const off = j * AES_BLOCK_SIZE;
    const Lj = LTable[j];
    for (let k = 0; k < AES_BLOCK_SIZE; k++) {
      output[off + k] = ccBuf[off + k] ^ Lj[k];
    }
  }
  return output;
}

function positiveMod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

function rotateCodePoint(codePoint: number, shift: number): number {
  if (codePoint >= 0x30 && codePoint <= 0x39) {
    // '0'..'9'
    return 0x30 + positiveMod(codePoint - 0x30 + shift, 10);
  }
  if (codePoint >= 0x41 && codePoint <= 0x5a) {
    // 'A'..'Z'
    return 0x41 + positiveMod(codePoint - 0x41 + shift, 26);
  }
  if (codePoint >= 0x61 && codePoint <= 0x7a) {
    // 'a'..'z'
    return 0x61 + positiveMod(codePoint - 0x61 + shift, 26);
  }
  if (codePoint >= 0xa0 && codePoint <= 0xff) {
    // Latin-1 Supplement
    return 0xa0 + positiveMod(codePoint - 0xa0 + shift, 0xff - 0xa0 + 1);
  }
  if (codePoint >= 0x100 && codePoint <= 0x17f) {
    // Latin Extended-A
    return 0x100 + positiveMod(codePoint - 0x100 + shift, 0x17f - 0x100 + 1);
  }
  if (codePoint >= 0x180 && codePoint <= 0x24f) {
    // Latin Extended-B
    return 0x180 + positiveMod(codePoint - 0x180 + shift, 0x24f - 0x180 + 1);
  }
  return codePoint;
}

export class RCloneCrypt {
  private readonly password: string;
  private readonly password2: string;
  private readonly filenameEncryption: FilenameEncryptionMode;

  private dataKey: Uint8Array | null = null;
  private nameKey: Uint8Array | null = null;
  private nameTweak: Uint8Array | null = null;
  private l0: Uint8Array | null = null;
  private nameKeySum = 0;

  private initPromise: Promise<void> | null = null;

  constructor(settings: CryptSettings) {
    this.password = settings.password;
    this.password2 = settings.password2;
    this.filenameEncryption = settings.filenameEncryption;
  }

  public async init(): Promise<void> {
    if (this.dataKey && this.nameKey && this.nameTweak && this.l0) {
      return;
    }
    if (!this.password) {
      throw new Error("RClone Crypt password is required when encryption is enabled.");
    }
    if (!this.initPromise) {
      this.initPromise = this.deriveKeys();
    }
    return this.initPromise;
  }

  private async deriveKeys(): Promise<void> {
    const cacheKey = `${this.password}\u0000${this.password2}`;
    let cachedPromise = DERIVED_KEY_CACHE.get(cacheKey);
    if (!cachedPromise) {
      cachedPromise = (async (): Promise<DerivedCryptMaterial> => {
        const passBytes = textEncoder.encode(this.password);
        const saltBytes = this.password2
          ? textEncoder.encode(this.password2)
          : DEFAULT_SALT;

        // Official RClone Crypt scrypt parameters: N=16384, r=8, p=1, dkLen=80
        const derived = await scrypt(passBytes, saltBytes, 16384, 8, 1, 80);

        const dataKey = derived.slice(0, 32);
        const nameKey = derived.slice(32, 64);
        const nameTweak = derived.slice(64, 80);
        const l0Cipher = ecb(nameKey, { disablePadding: true });
        const l0 = multBy2(l0Cipher.encrypt(new Uint8Array(AES_BLOCK_SIZE)));

        let nameKeySum = 0;
        for (let i = 0; i < nameKey.length; i++) {
          nameKeySum += nameKey[i];
        }

        return { dataKey, nameKey, nameTweak, nameKeySum, l0 };
      })();
      DERIVED_KEY_CACHE.set(cacheKey, cachedPromise);
    }

    const material = await cachedPromise;
    this.dataKey = material.dataKey;
    this.nameKey = material.nameKey;
    this.nameTweak = material.nameTweak;
    this.nameKeySum = material.nameKeySum;
    this.l0 = material.l0;
  }

  /**
   * Encrypts file bytes in official RClone Crypt format (RCLONE\x00\x00 + 24B nonce + 64KB XSalsa20-Poly1305 chunks).
   */
  public async encryptData(plaintext: ArrayBuffer): Promise<ArrayBuffer> {
    await this.init();
    const key = this.dataKey!;

    const plainBytes = new Uint8Array(plaintext);
    const initialNonce = new Uint8Array(NONCE_SIZE);
    window.crypto.getRandomValues(initialNonce);

    const nonce = new Uint8Array(initialNonce);
    const chunks: Uint8Array[] = [FILE_MAGIC, initialNonce];

    let offset = 0;
    while (offset < plainBytes.length) {
      const end = Math.min(offset + BLOCK_DATA_SIZE, plainBytes.length);
      const chunk = plainBytes.subarray(offset, end);
      const sealed = nacl.secretbox(chunk, nonce, key);
      chunks.push(sealed);
      incrementNonce(nonce);
      offset = end;
    }

    const result = concatBytes(...chunks);
    return result.buffer.slice(result.byteOffset, result.byteOffset + result.byteLength) as ArrayBuffer;
  }

  /**
   * Decrypts file bytes in official RClone Crypt format.
   */
  public async decryptData(encrypted: ArrayBuffer): Promise<ArrayBuffer> {
    await this.init();
    const key = this.dataKey!;

    const encBytes = new Uint8Array(encrypted);
    if (encBytes.length < HEADER_SIZE) {
      throw new Error("Encrypted file is too short to contain RClone Crypt header.");
    }

    const magic = encBytes.subarray(0, FILE_MAGIC.length);
    if (!bytesEqual(magic, FILE_MAGIC)) {
      throw new Error("Invalid RClone Crypt magic header (file may not be encrypted).");
    }

    const nonce = new Uint8Array(encBytes.subarray(FILE_MAGIC.length, HEADER_SIZE));
    const chunks: Uint8Array[] = [];

    let offset = HEADER_SIZE;
    while (offset < encBytes.length) {
      const end = Math.min(offset + BLOCK_ENC_SIZE, encBytes.length);
      const encChunk = encBytes.subarray(offset, end);
      if (encChunk.length < BLOCK_HEADER_SIZE) {
        throw new Error("Corrupted RClone Crypt block (shorter than MAC tag).");
      }
      const opened = nacl.secretbox.open(encChunk, nonce, key);
      if (!opened) {
        throw new Error("Failed to decrypt RClone Crypt block (wrong password or corrupted data).");
      }
      chunks.push(opened);
      incrementNonce(nonce);
      offset = end;
    }

    const result = concatBytes(...chunks);
    return result.buffer.slice(result.byteOffset, result.byteOffset + result.byteLength) as ArrayBuffer;
  }

  /**
   * Encrypts a relative file or directory path segment-by-segment.
   */
  public async encryptPath(plainPath: string): Promise<string> {
    const norm = normalizePath(plainPath);
    if (!norm || this.filenameEncryption === "off") {
      return norm;
    }
    await this.init();
    const segments = norm.split("/");
    return segments.map((seg) => this.encryptSegment(seg)).join("/");
  }

  /**
   * Decrypts a relative encrypted file or directory path segment-by-segment.
   */
  public async decryptPath(encryptedPath: string): Promise<string> {
    const norm = normalizePath(encryptedPath);
    if (!norm || this.filenameEncryption === "off") {
      return norm;
    }
    await this.init();
    const segments = norm.split("/");
    return segments.map((seg) => this.decryptSegment(seg)).join("/");
  }

  private encryptSegment(segment: string): string {
    if (!segment || segment === "." || segment === "..") {
      return segment;
    }
    if (this.filenameEncryption === "off") {
      return segment;
    }
    if (this.filenameEncryption === "obfuscate") {
      return this.obfuscateSegment(segment);
    }
    // standard: PKCS#7 pad -> AES-256-EME -> base32hex (lowercase, unpadded)
    const raw = textEncoder.encode(segment);
    const padded = pkcs7Pad(raw, AES_BLOCK_SIZE);
    const encrypted = emeTransform(this.nameKey!, this.l0!, this.nameTweak!, padded, true);
    return base32hexEncode(encrypted);
  }

  private decryptSegment(segment: string): string {
    if (!segment || segment === "." || segment === "..") {
      return segment;
    }
    if (this.filenameEncryption === "off") {
      return segment;
    }
    if (this.filenameEncryption === "obfuscate") {
      return this.deobfuscateSegment(segment);
    }
    // standard: base32hex decode -> AES-256-EME decrypt -> PKCS#7 unpad -> UTF-8
    const encrypted = base32hexDecode(segment);
    if (encrypted.length === 0 || encrypted.length % AES_BLOCK_SIZE !== 0) {
      throw new Error(`Encrypted filename segment has invalid length: "${segment}"`);
    }
    const padded = emeTransform(this.nameKey!, this.l0!, this.nameTweak!, encrypted, false);
    const raw = pkcs7Unpad(padded, AES_BLOCK_SIZE);
    return textDecoder.decode(raw);
  }

  private obfuscateSegment(plaintext: string): string {
    let dir = 0;
    for (const ch of plaintext) {
      dir += ch.codePointAt(0) ?? 0;
    }
    dir = dir % 256;
    const shift = dir + this.nameKeySum;

    let out = `${dir}.`;
    for (const ch of plaintext) {
      if (ch === "!") {
        out += "!!";
        continue;
      }
      const cp = ch.codePointAt(0) ?? 0;
      const rotated = rotateCodePoint(cp, shift);
      out += String.fromCodePoint(rotated);
    }
    return out;
  }

  private deobfuscateSegment(ciphertext: string): string {
    const dotIdx = ciphertext.indexOf(".");
    if (dotIdx <= 0) {
      throw new Error(`Invalid obfuscated filename segment: "${ciphertext}"`);
    }
    const dirStr = ciphertext.slice(0, dotIdx);
    if (!/^\d+$/.test(dirStr)) {
      throw new Error(`Invalid obfuscated filename prefix: "${ciphertext}"`);
    }
    const dir = parseInt(dirStr, 10);
    const shift = -(dir + this.nameKeySum);
    const body = ciphertext.slice(dotIdx + 1);

    const chars = Array.from(body);
    let out = "";
    for (let i = 0; i < chars.length; i++) {
      if (chars[i] === "!" && i + 1 < chars.length && chars[i + 1] === "!") {
        out += "!";
        i++;
        continue;
      }
      const cp = chars[i].codePointAt(0) ?? 0;
      const rotated = rotateCodePoint(cp, shift);
      out += String.fromCodePoint(rotated);
    }
    return out;
  }
}

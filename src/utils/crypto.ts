/**
 * The little bit of cryptography two Chinese services require.
 *
 * 金山词霸 and CNKI both sign their web requests with a **constant** baked into
 * their own front-end JavaScript - there is no user account and no API key. To
 * talk to them the same way their page does, three primitives are needed:
 * MD5 (available as `Zotero.Utilities.Internal.md5`), AES in ECB mode, and
 * base64 / base64url.
 *
 * WebCrypto deliberately does not offer ECB (it is not semantically secure), so
 * this module emulates it the way zotero-pdf-translate does: AES-CBC with an
 * all-zero IV, one 16-byte block at a time. One block of CBC with a zero IV *is*
 * ECB for that block, so the ciphertext is byte-for-byte ECB's.
 */

export function pkcs7Pad(bytes: Uint8Array): Uint8Array {
  const padding = 16 - (bytes.length % 16);
  const padded = new Uint8Array(bytes.length + padding);
  padded.set(bytes);
  padded.fill(padding, bytes.length);
  return padded;
}

export function pkcs7Unpad(bytes: Uint8Array): Uint8Array {
  if (!bytes.length) {
    return bytes;
  }
  const padding = bytes[bytes.length - 1];
  if (padding < 1 || padding > 16 || padding > bytes.length) {
    return bytes;
  }
  return bytes.slice(0, bytes.length - padding);
}

export function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function base64Decode(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** base64 with the URL-safe alphabet, as CNKI wants it. */
export function base64UrlEncode(bytes: Uint8Array): string {
  return base64Encode(bytes).replace(/\//g, "_").replace(/\+/g, "-");
}

export function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  // A subarray view would carry its offset into subtle.encrypt; copy it out.
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * The WebCrypto surface this module uses.
 *
 * Typed by hand because the project's TypeScript also sees Node's
 * \`crypto.webcrypto\` types, whose \`CryptoKey\` is not the DOM one the Zotero
 * sandbox actually provides; naming the shape here keeps the two from clashing
 * while still checking every call.
 */
interface SubtleLike {
  importKey(
    format: string,
    keyData: ArrayBuffer,
    algorithm: { name: string },
    extractable: boolean,
    usages: string[],
  ): Promise<unknown>;
  encrypt(
    algorithm: { name: string; iv: Uint8Array },
    key: unknown,
    data: ArrayBuffer,
  ): Promise<ArrayBuffer>;
  decrypt(
    algorithm: { name: string; iv: Uint8Array },
    key: unknown,
    data: ArrayBuffer,
  ): Promise<ArrayBuffer>;
}

function subtle(): SubtleLike {
  return (globalThis as unknown as { crypto: { subtle: SubtleLike } }).crypto
    .subtle;
}

async function importKey(secret: string): Promise<unknown> {
  return subtle().importKey(
    "raw",
    toArrayBuffer(utf8Bytes(secret)),
    { name: "AES-CBC" },
    false,
    ["encrypt", "decrypt"],
  );
}

/** AES-ECB encryption, emulated with per-block AES-CBC and a zero IV. */
export async function aesEcbEncrypt(
  plaintext: string,
  secret: string,
): Promise<Uint8Array> {
  const key = await importKey(secret);
  const padded = pkcs7Pad(utf8Bytes(plaintext));
  const output = new Uint8Array(padded.length);
  for (let offset = 0; offset < padded.length; offset += 16) {
    const block = padded.subarray(offset, offset + 16);
    const encrypted = await subtle().encrypt(
      { name: "AES-CBC", iv: new Uint8Array(16) },
      key,
      toArrayBuffer(block),
    );
    output.set(new Uint8Array(encrypted).subarray(0, 16), offset);
  }
  return output;
}

/** AES-ECB decryption, the inverse of `aesEcbEncrypt`. */
export async function aesEcbDecrypt(
  ciphertext: Uint8Array,
  secret: string,
): Promise<string> {
  const key = await importKey(secret);
  if (ciphertext.length % 16 !== 0) {
    throw new Error("AES-ECB ciphertext is not a whole number of blocks");
  }
  const output = new Uint8Array(ciphertext.length);
  const zeros = new Uint8Array(16);
  for (let offset = 0; offset < ciphertext.length; offset += 16) {
    const block = ciphertext.subarray(offset, offset + 16);
    /**
     * WebCrypto always strips PKCS#7 padding, and a bare block usually has
     * none - so a synthetic block of pure padding is appended: its IV is
     * `C XOR 16x0x10`, which decrypts (under a zero IV) to exactly that padding
     * block, and WebCrypto removes only it. What is left is this block's
     * plaintext, byte for byte.
     */
    const paddingIv = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      paddingIv[i] = block[i] ^ 0x10;
    }
    const paddingCipher = new Uint8Array(
      await subtle().encrypt(
        { name: "AES-CBC", iv: paddingIv },
        key,
        toArrayBuffer(zeros),
      ),
    ).subarray(0, 16);
    const withPadding = new Uint8Array(32);
    withPadding.set(block, 0);
    withPadding.set(paddingCipher, 16);
    const decrypted = await subtle().decrypt(
      { name: "AES-CBC", iv: zeros },
      key,
      withPadding.buffer,
    );
    output.set(new Uint8Array(decrypted).subarray(0, 16), offset);
  }
  return bytesToUtf8(pkcs7Unpad(output));
}

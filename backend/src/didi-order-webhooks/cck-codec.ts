import { promisify } from 'node:util';
import { gzip, gunzip, inflate, brotliDecompress } from 'node:zlib';
import { encrypt, decrypt } from '../common/crypto.util';

const pack = promisify(gzip);
const unpack = promisify(gunzip);
const inflateResponse = promisify(inflate);
const unpackBrotli = promisify(brotliDecompress);
const decodeLimit = { maxOutputLength: 16 * 1024 * 1024 };

// Compress each body independently before encryption. Never mix two messages
// in the same compression context. Preserve the exact bytes, including binary.
export async function encodeCckBody(bytes: Buffer, key: string): Promise<string> {
  const compressed = await pack(bytes, { level: 1 });
  return encrypt(compressed.toString('base64'), key);
}

export async function decodeCckBody(value: string, key: string): Promise<Buffer> {
  return unpack(Buffer.from(decrypt(value, key), 'base64'), decodeLimit);
}

export async function displayCckBody(value: string, key: string, encoding?: string | null) {
  let bytes = await decodeCckBody(value, key);
  switch (encoding?.toLowerCase().trim()) {
    case 'gzip': bytes = await unpack(bytes, decodeLimit); break;
    case 'br': bytes = await unpackBrotli(bytes, decodeLimit); break;
    case 'deflate': bytes = await inflateResponse(bytes, decodeLimit); break;
    case 'identity': case '': case undefined: break;
    default: throw new Error('Unsupported response encoding');
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

import { setTimeout as delay } from 'node:timers/promises';
import SftpClient = require('ssh2-sftp-client');

type Credentials = { host: string; port: number; username: string; password: string };
const maxAttempts = 3;
const transientCodes = new Set([
  'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  '6', '7', // SSH_FX_NO_CONNECTION, SSH_FX_CONNECTION_LOST
]);

export function isTransientSftpError(error: unknown): boolean {
  const { code, message = '' } = (error ?? {}) as { code?: string | number; message?: string };
  if (/authenticat|permission denied|access denied|host key|no such file/i.test(message)) return false;
  return transientCodes.has(String(code)) ||
    /keepalive timeout|timed out while waiting for handshake|unexpected (?:end|close) event|connection (?:lost|reset)|no sftp connection/i.test(message);
}

// The SSH readyTimeout ends at authentication. Opening the SFTP channel and
// listing the directory can still stall even when SSH keepalives are answered.
async function bounded<T>(operation: Promise<T>, ms: number, stage: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`SFTP timeout: ${stage}`), { code: 'ETIMEDOUT' })), ms);
  });
  return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
}

// Retry only discovery, before creating any file markers or issuing API writes.
export async function connectAndListSftp(
  name: string, options: Credentials, rootPath: string, ensureRunning?: () => Promise<void>,
): Promise<{ client: SftpClient; entries: SftpClient.FileInfo[] }> {
  for (let attempt = 1; ; attempt++) {
    const client = new SftpClient(name);
    try {
      await bounded(client.connect({
        ...options, readyTimeout: 30_000, keepaliveInterval: 10_000, keepaliveCountMax: 3, retries: 0,
      }), 75_000, 'conexión');
      const entries = await bounded(client.list(rootPath), 90_000, 'listado de archivos');
      return { client, entries };
    } catch (error) {
      // v12 end() does nothing before the SFTP channel opens. Also close the
      // underlying SSH socket, without waiting on a stalled close handshake.
      void client.end().catch(() => undefined);
      (client as SftpClient & { client?: { destroy(): void } }).client?.destroy();
      if (attempt >= maxAttempts || !isTransientSftpError(error)) throw error;
      await delay(2_000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 1_000));
      await ensureRunning?.();
    }
  }
}

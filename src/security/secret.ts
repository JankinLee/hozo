import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const cache = new Map<string, string>();
export const KEYCHAIN_SERVICE = 'app.hozo.attention';
export type SecurityRunner = (args: string[], input?: string) => string;
export interface SecretRuntime {
  platform?: NodeJS.Platform;
  runSecurity?: SecurityRunner;
}

function runDpapi(script: string, valueBase64: string): string {
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, HOZO_SECRET: valueBase64 },
  });
  return out.trim();
}

const PROTECT_SCRIPT = [
  "Add-Type -AssemblyName System.Security",
  "$b=[Convert]::FromBase64String($env:HOZO_SECRET)",
  "$p=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Convert]::ToBase64String($p)",
].join("; ");

const UNPROTECT_SCRIPT = [
  "Add-Type -AssemblyName System.Security",
  "$b=[Convert]::FromBase64String($env:HOZO_SECRET)",
  "$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Text.Encoding]::UTF8.GetString($p)",
].join("; ");

function unsupportedPlatformError(platform: NodeJS.Platform = process.platform): Error {
  return new Error('Secret storage is not available on ' + platform + ' (supported: Windows DPAPI and macOS Keychain). Set DEEPSEEK_API_KEY in the environment or the user .env file instead of saving a key in Settings.');
}

function runSecurity(args: string[], input?: string): string {
  try {
    return execFileSync('/usr/bin/security', args, {
      encoding: 'utf8',
      windowsHide: true,
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      throw new Error('macOS Keychain is unavailable: /usr/bin/security was not found. Set DEEPSEEK_API_KEY in the environment or the user .env file instead of saving a key in Settings.');
    }
    throw new Error('macOS Keychain operation failed (security ' + (args[0] ?? 'command') + '). Set DEEPSEEK_API_KEY in the environment or the user .env file instead of saving a key in Settings.');
  }
}

/** Opaque account reference stored in hozo.config.json (never the secret itself). */
export function keychainAccount(plain: string): string {
  return 'api-key-' + createHash('sha256').update(plain, 'utf8').digest('hex').slice(0, 32);
}

/** Quote one word for the `security -i` command parser. */
function keychainCommandWord(word: string): string {
  return '"' + word.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/** Build one complete security -i command; secrets never go into argv. */
export function keychainAddCommand(account: string, plain: string): string {
  if (/[\x00-\x1f\x7f]/.test(plain)) throw new Error('macOS Keychain cannot store a secret that contains control characters');
  assertKeychainAccount(account);
  const words = ['add-generic-password', '-U', '-a', account, '-s', KEYCHAIN_SERVICE, '-w', plain];
  const command = words.map(keychainCommandWord).join(' ') + '\n';
  if (Buffer.byteLength(command, 'utf8') > 4000) throw new Error('macOS Keychain secret is too large for one security command; use DEEPSEEK_API_KEY in the environment or the user .env file instead');
  return command;
}

export function keychainReadArgs(account: string): string[] {
  return ['find-generic-password', '-a', account, '-s', KEYCHAIN_SERVICE, '-w'];
}

function assertKeychainAccount(account: string): void {
  if (!/^api-key-[a-f0-9]{32}$/.test(account)) throw new Error('Invalid macOS Keychain secret reference');
}

export function keychainStore(plain: string, run: SecurityRunner): string {
  if (!plain) throw new Error('Cannot store an empty secret');
  const account = keychainAccount(plain);
  run(['-i'], keychainAddCommand(account, plain));
  if (keychainLoad(account, run) !== plain) throw new Error('macOS Keychain write verification failed');
  return account;
}

export function keychainLoad(account: string, run: SecurityRunner): string {
  assertKeychainAccount(account);
  const out = run(keychainReadArgs(account));
  const secret = out.replace(/\r?\n$/, '');
  if (!secret) throw new Error('macOS Keychain item is empty');
  return secret;
}

export function supportedSecretPrefix(platform: NodeJS.Platform = process.platform): 'dpapi:' | 'keychain:' | undefined {
  if (platform === 'win32') return 'dpapi:';
  if (platform === 'darwin') return 'keychain:';
  return undefined;
}

export function protectedSecretPrefix(platform: NodeJS.Platform = process.platform): 'dpapi:' | 'keychain:' {
  const prefix = supportedSecretPrefix(platform);
  if (!prefix) throw unsupportedPlatformError(platform);
  return prefix;
}

export function protectedSecretPayload(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  for (const prefix of ['dpapi:', 'keychain:']) {
    if (value.startsWith(prefix)) return value.slice(prefix.length);
  }
  return undefined;
}

export function protectSecret(plain: string, runtime?: SecretRuntime): string {
  const platform = runtime?.platform ?? process.platform;
  const cacheable = runtime === undefined;
  const hit = cacheable ? cache.get('p:' + plain) : undefined;
  if (hit) return hit;
  let out: string;
  if (platform === 'win32') {
    out = runDpapi(PROTECT_SCRIPT, Buffer.from(plain, 'utf8').toString('base64'));
  } else if (platform === 'darwin') {
    out = keychainStore(plain, runtime?.runSecurity ?? runSecurity);
  } else {
    throw unsupportedPlatformError(platform);
  }
  if (cacheable) cache.set('p:' + plain, out);
  return out;
}

export function unprotectSecret(cipherBase64: string, runtime?: SecretRuntime): string {
  const platform = runtime?.platform ?? process.platform;
  const cacheable = runtime === undefined;
  const hit = cacheable ? cache.get('u:' + cipherBase64) : undefined;
  if (hit !== undefined) return hit;
  let out: string;
  if (platform === 'win32') {
    out = runDpapi(UNPROTECT_SCRIPT, cipherBase64);
  } else if (platform === 'darwin') {
    out = keychainLoad(cipherBase64, runtime?.runSecurity ?? runSecurity);
  } else {
    throw unsupportedPlatformError(platform);
  }
  if (cacheable) cache.set('u:' + cipherBase64, out);
  return out;
}

export function protectSecretForConfig(plain: string, runtime?: SecretRuntime): string {
  const platform = runtime?.platform ?? process.platform;
  return protectedSecretPrefix(platform) + protectSecret(plain, runtime);
}

export function isDpapiSecret(value: string): boolean { return value.startsWith('dpapi:'); }
export function isProtectedSecret(value: string): boolean { return value.startsWith('dpapi:') || value.startsWith('keychain:'); }

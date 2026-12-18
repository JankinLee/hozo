import { execFileSync } from 'node:child_process';

const cache = new Map<string, string>();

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

export function protectSecret(plain: string): string {
  if (process.platform !== 'win32') throw new Error('DPAPI is Windows-only');
  const hit = cache.get('p:' + plain);
  if (hit) return hit;
  const out = runDpapi(PROTECT_SCRIPT, Buffer.from(plain, 'utf8').toString('base64'));
  cache.set('p:' + plain, out);
  return out;
}

export function unprotectSecret(cipherBase64: string): string {
  if (process.platform !== 'win32') throw new Error('DPAPI is Windows-only');
  const hit = cache.get('u:' + cipherBase64);
  if (hit !== undefined) return hit;
  const out = runDpapi(UNPROTECT_SCRIPT, cipherBase64);
  cache.set('u:' + cipherBase64, out);
  return out;
}

export function isDpapiSecret(value: string): boolean { return value.startsWith('dpapi:'); }

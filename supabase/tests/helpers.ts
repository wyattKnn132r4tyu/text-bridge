import { b64encode } from "../functions/_shared/crypto.ts";

export const key = () => b64encode(crypto.getRandomValues(new Uint8Array(32)));

export function testEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string> = { TB_KEY_VERSION: "1", TB_AES_KEY_1: key(), TB_PEPPER_1: key(), ...extra };
  return (n: string) => env[n];
}

// Reveal a user's password from the stored recovery copy.
//
// Decrypts the AES-GCM `password_recovery` column back to plain text, exactly
// like the admin "Reveal Password" button does (see functions/utils/recovery.js).
// The key is read from .dev.vars (PASSWORD_RECOVERY_KEY) — the same value that is
// set as the production secret, so it decrypts both local and remote rows.
//
// Usage:
//   node scripts/reveal-password.mjs <email>            # local DB (default)
//   node scripts/reveal-password.mjs <email> --remote   # production DB
//   node scripts/reveal-password.mjs --blob "<iv>:<ct>" # decrypt a blob directly
//
// Examples:
//   node scripts/reveal-password.mjs admin@local.test --remote
//   npm run reveal -- admin@local.test --remote

import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { webcrypto } from 'node:crypto';

const DB_NAME = 'rc-lookup-db-prod'; // matches database_name in wrangler.toml
const subtle = webcrypto.subtle;
const fromB64 = (s) => Uint8Array.from(Buffer.from(s, 'base64'));

function loadKey() {
    const devVars = readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8');
    const m = devVars.match(/^PASSWORD_RECOVERY_KEY=(.+)$/m);
    if (!m) throw new Error('PASSWORD_RECOVERY_KEY not found in .dev.vars');
    const raw = fromB64(m[1].trim());
    if (raw.length !== 32) throw new Error('PASSWORD_RECOVERY_KEY must decode to 32 bytes');
    return raw;
}

async function decrypt(blob, rawKey) {
    if (!blob || !blob.includes(':')) throw new Error('blob must look like "<iv_b64>:<ciphertext_b64>"');
    const [ivB64, dataB64] = blob.split(':');
    const key = await subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(ivB64) }, key, fromB64(dataB64));
    return new TextDecoder().decode(pt);
}

function fetchBlob(email, remote) {
    const flag = remote ? '--remote' : '--local';
    // Email is single-quoted in SQL, so the whole --command value is safely
    // wrapped in double quotes for the shell (works on both Windows and POSIX).
    const sql = `SELECT password_recovery FROM users WHERE email = '${email.replace(/'/g, "''")}';`;
    const cmd = `npx wrangler d1 execute ${DB_NAME} ${flag} --json --command "${sql}"`;
    const out = execSync(cmd, { encoding: 'utf8' });
    // --json is clean JSON, but slice from the first '[' in case of any banner.
    const parsed = JSON.parse(out.slice(out.indexOf('[')));
    const rows = parsed?.[0]?.results ?? [];
    if (rows.length === 0) throw new Error(`No user found with email ${email}`);
    return rows[0].password_recovery;
}

async function main() {
    const args = process.argv.slice(2);
    const remote = args.includes('--remote');
    const rawKey = loadKey();

    const blobIdx = args.indexOf('--blob');
    let blob, who;
    if (blobIdx !== -1) {
        blob = args[blobIdx + 1];
        who = 'blob';
    } else {
        const email = args.find((a) => !a.startsWith('--'));
        if (!email) throw new Error('Pass an email, or --blob "<iv>:<ct>"');
        who = `${email} (${remote ? 'production' : 'local'})`;
        blob = fetchBlob(email, remote);
    }

    if (!blob) {
        console.log(`\n${who}: no recovery copy stored (password_recovery is null).`);
        console.log('→ This password predates recovery, or was set without the key. Reset it to make it readable.\n');
        return;
    }

    const password = await decrypt(blob, rawKey);
    console.log(`\n${who}\nPassword: ${password}\n`);
}

main().catch((e) => { console.error('\nError:', e.message, '\n'); process.exit(1); });

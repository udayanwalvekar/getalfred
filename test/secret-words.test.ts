// A chat's answer goes to his phone whole, so what may never leave the Mac is caught here (25 Dec 2026, found by a fresh
// review: "**Password:** `…`" and DB_PASSWORD=… went out, and "the token is refreshed every hour" was held back).
// Every value below is made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { secretProblem } from '../src/lib/secret-words.ts'

const KEEP = [
  '**Password:** `hunter2-Xy9`', '**Password**: hunter2-Xy9', 'Password: `sunshine`', 'DB_PASSWORD=hunter2Xy9', 'export DB_PASSWORD="correcthorse"',
  '| Password | hunter2-Xy9 |', '| Email | Password |\n|---|---|\n| sam@example.com | sunshine |', 'The password for the staging site is hunter2-Xy9, use it once.',
  'Password:\n```\nhunter2-Xy9\n```', '{"user": "sam", "password": "hunter2-Xy9"}', 'postgres://sam:hunter2@example.com:5432/app', 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  `webhook secret: whsec_${'a1B2c3D4'.repeat(3)}`, 'The password is sunshine.', 'The new password is sunshine', 'my password hunter2222', 'user: sam, pass: hunter2Xy', 'hunter2-Xy9 is the new password',
  'Your login code is 482913', 'OTP: 4829', 'the PIN is 4829', 'Username / password: sam / hunter2-Xy9', 'API key: abcd1234efgh', 'api_key=abcdefghijklmnop', 'Authorization: Bearer ab1cd2ef3gh4jk5mn6pq',
  'SECRET_KEY = "k3yk3yk3yk3y"', 'token -> 9f8e7d6c5b4a', '--password hunter2-Xy9', 'The passphrase is "correct-horse-battery"', 'secret is Zx9qLm2PvT',
]
const FINE = [
  'The token is refreshed every hour.', 'A password is required on signup.', 'The password is wrong.', 'The password is asked for twice, then the page locks.', 'Password: required', 'I rotated the API key next to the old one.',
  'The API key is missing, so nothing was sent.', 'The secret is kept in the vault.', 'what is the token budget for this model?', 'The password reset email now goes out.', 'Tests pass: 1211', 'All 56 tests pass: nothing else changed.',
  'The token is 3 hours old.', 'Set API_KEY=<your key> first.', 'Password: $DB_PASSWORD', 'The token = getToken() line was wrong.', 'I use process.env.API_TOKEN for it.', 'The secret is to ask one question at a time.',
  'Passwords are hashed, tokens are not stored.', 'The credentials are in your vault.', 'exit code: 1234', 'Tokens: 12,400 in, 3,100 out', 'see https://example.com:8080/a@b', '| Token | Expires |\n|---|---|\n| login | never |', 'The pin is on the map.',
  'It stays locked until the passcode is entered, then every page opens.', 'Each password is locked with AES-256, the strongest there is.', 'A token in a comment, line 12: https://example.com/a1b2c3d4e5f6/x',
]
for (const t of KEEP) test(`stays on the Mac: ${JSON.stringify(t).slice(0, 70)}`, () => assert.ok(secretProblem(t)))
for (const t of FINE) test(`goes to his phone: ${JSON.stringify(t).slice(0, 70)}`, () => assert.equal(secretProblem(t), null))

// Voice notes -> text, locally (nothing leaves the Mac). whisper.cpp + the
// multilingual large-v3-turbo model, so Hindi/Hinglish/English all come through.

import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { findBin } from './paths.ts'
import { PRODUCT } from './product.ts'

const run = promisify(execFile)

/** The model file setup downloads (or CLAUDE_WA_WHISPER_MODEL, written into the launchd file by setup). */
export const DEFAULT_WHISPER_MODEL = join(homedir(), 'models', 'whisper', 'ggml-large-v3-turbo-q5_0.bin')
const MODELS = [process.env.CLAUDE_WA_WHISPER_MODEL, DEFAULT_WHISPER_MODEL].filter(Boolean) as string[]

function find(bin: string, envVar: string): string | null {
  const p = findBin(bin, envVar)
  return p.includes('/') && existsSync(p) ? p : null
}

/**
 * Are voice notes ready on this Mac? Setup downloads the tools (Homebrew) and the 550 MB model in the background, so
 * the first voice note can come before they are in (FR-7 in the fresh-user stories, 12 Dec 2026). `why`: what is
 * missing, as `<name> voice-setup` noted it in <state>/voice-setup.json ("no-homebrew", "download") or "downloading".
 */
export function voiceReady(stateDir?: string, now = Date.now()): { ready: boolean; why?: 'no-homebrew' | 'download' | 'downloading' | 'not-set-up' } {
  const model = MODELS.find(m => existsSync(m))
  if (model && find('whisper-cli', 'CLAUDE_WA_WHISPER_BIN') && find('ffmpeg', 'CLAUDE_WA_FFMPEG_BIN')) return { ready: true }
  // "still getting ready" only while a voice setup really runs (it notes "running" when it starts); an install from
  // before that note, or a setup that stopped, gets the line with something to do
  let why: 'no-homebrew' | 'download' | 'downloading' | 'not-set-up' = 'not-set-up'
  try {
    const d = stateDir ? JSON.parse(readFileSync(join(stateDir, 'voice-setup.json'), 'utf8')) : null
    if (d?.why === 'no-homebrew' || d?.why === 'download') why = d.why
    else if (d?.why === 'running') why = now - Date.parse(d.at ?? '') < 3 * 3600_000 ? 'downloading' : 'download'
  } catch {}
  return { ready: false, why }
}

/** Her line when a voice note comes before voice notes work (the bridge says it, no model). */
export const VOICE_NOT_READY = (why?: string): string => why === 'no-homebrew'
  ? `I can't listen to voice notes on this Mac yet: they need Homebrew, the usual installer for Mac tools. Type it for now. At your Mac, ask Claude: set up ${PRODUCT.title}'s voice notes.`
  : why === 'download'
    ? `Voice notes aren't working on this Mac yet: their download didn't finish. Type it for now. At your Mac, ask Claude: set up ${PRODUCT.title}'s voice notes.`
    : why === 'downloading'
      ? 'Voice notes are still getting ready on this Mac (a one-time download). Type it for now, please.'
      : `Voice notes aren't set up on this Mac yet. Type it for now. At your Mac, ask Claude: set up ${PRODUCT.title}'s voice notes.`

export const VOICE_READY = 'Voice notes work now. Send one any time.'

export async function transcribe(audioPath: string): Promise<string | null> {
  const model = MODELS.find(m => existsSync(m))
  const whisper = find('whisper-cli', 'CLAUDE_WA_WHISPER_BIN')
  const ffmpeg = find('ffmpeg', 'CLAUDE_WA_FFMPEG_BIN')
  if (!model || !whisper || !ffmpeg) return null
  const wav = audioPath.replace(/\.[^.]+$/, '') + '.16k.wav'
  const outBase = audioPath.replace(/\.[^.]+$/, '') + '.transcript'
  try {
    await run(ffmpeg, ['-y', '-loglevel', 'error', '-i', audioPath, '-ar', '16000', '-ac', '1', wav], { timeout: 60_000 })
    await run(whisper, ['-m', model, '-f', wav, '-l', 'auto', '-nt', '-np', '-otxt', '-of', outBase], { timeout: 180_000 })
    const text = readFileSync(outBase + '.txt', 'utf8').replace(/\s+/g, ' ').trim()
    return text || null
  } finally {
    rmSync(wav, { force: true })
    rmSync(outBase + '.txt', { force: true })
  }
}

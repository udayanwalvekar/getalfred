// Voice notes -> text, locally (nothing leaves the Mac). whisper.cpp + the
// multilingual large-v3-turbo model, so Hindi/Hinglish/English all come through.

import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { findBin } from './paths.ts'

const run = promisify(execFile)

/** The model file setup downloads (or CLAUDE_WA_WHISPER_MODEL, written into the launchd file by setup). */
export const DEFAULT_WHISPER_MODEL = join(homedir(), 'models', 'whisper', 'ggml-large-v3-turbo-q5_0.bin')
const MODELS = [process.env.CLAUDE_WA_WHISPER_MODEL, DEFAULT_WHISPER_MODEL].filter(Boolean) as string[]

function find(bin: string, envVar: string): string | null {
  const p = findBin(bin, envVar)
  return p.includes('/') && existsSync(p) ? p : null
}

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

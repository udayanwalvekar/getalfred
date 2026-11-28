// People notes: the nightly launchd job, in the shape scripts/kit-config.ts writes its other files.
// It runs `node scripts/people.ts refresh` once a night (and on wake, if the Mac slept through the time).
// With the part switched off the script does nothing at all, so the job can stay loaded either way.
//
// Only types are imported from kit-config.ts: kit-config.ts calls peoplePlist() and hands in its own
// serviceEnv(c), so there is no import loop.

import { join } from 'node:path'
import type { KitConfig } from '../../scripts/kit-config.ts'

/** The label is `<LABEL_PREFIX>.people`. 02:30 local time: the first read can take a few hours and should be done by morning. */
export const PEOPLE_JOB = { suffix: 'people', hour: 2, minute: 30, log: 'people.log' } as const

export const peopleLabel = (c: Pick<KitConfig, 'LABEL_PREFIX'>): string => `${c.LABEL_PREFIX}.${PEOPLE_JOB.suffix}`

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** The plist. `env` = kit-config's serviceEnv(c) (the same environment as the bridge and the keeper). */
export function peoplePlist(c: KitConfig, env: Record<string, string>): string {
  const envXml = Object.entries(env).filter(([k]) => k !== 'CLAUDE_WA_SERVICE').map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join('')
  const args = [c.NODE_BIN, 'scripts/people.ts', 'refresh'].map(x => `<string>${xml(x)}</string>`).join('')
  const log = xml(join(c.CLAUDE_WA_STATE, PEOPLE_JOB.log))
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- People notes: once a night, the pages about the people in his chats (does nothing while the part is off). -->
<plist version="1.0"><dict>
  <key>Label</key><string>${peopleLabel(c)}</string>
  <key>ProgramArguments</key><array>${args}</array>
  <key>WorkingDirectory</key><string>${xml(c.KIT_DIR)}</string>
  <key>EnvironmentVariables</key><dict>${envXml}</dict>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>${PEOPLE_JOB.hour}</integer><key>Minute</key><integer>${PEOPLE_JOB.minute}</integer></dict>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
</dict></plist>
`
}

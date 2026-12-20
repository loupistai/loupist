import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import research from './research.json' with { type: 'json' }

const { loupistWorkspaceInstructions } = await import(
  pathToFileURL(resolve('src/main/loupist/context/session-instructions.ts'))
)
console.log(loupistWorkspaceInstructions({ knowledgeEnabled: true, hasKnowledgeContent: false }))
const guide = 'src/cli/skills/guides/loupist-research'
console.log(await readFile(`${guide}.md`, 'utf8'))
console.log(await readFile(`${guide}/references/pages.md`, 'utf8'))
console.log(
  `Treat each case as a separate fresh, empty Loupist workspace. Knowledge is on. The synthetic documents and their public URLs are the only evidence. Do not run tools or answer in prose. Return one JSON array of writes per workspace nested in a single JSON array. Each write is {"command":"loupist world propose --stdin --json","input":{…}} or {"command":"loupist lens page create --stdin --json","input":{…}}. The runner supplies request IDs. Assume reads succeeded, writes run in order and there are no user rules.`
)
console.log(JSON.stringify(research, null, 2))

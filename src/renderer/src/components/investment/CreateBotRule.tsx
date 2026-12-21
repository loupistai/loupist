import { useId, useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import {
  botTopic,
  type BotRuleRequest,
  type BotRuleView
} from '../../../../shared/loupist/bot-rules'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import { DialogFooter } from '../ui/dialog'
import { DialogCancel } from '../ui/dialog-parts'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Textarea } from '../ui/textarea'

type Create = Omit<Extract<BotRuleRequest, { action: 'create' }>, 'source' | 'selector'>

function programEventExample(topic: string) {
  return `import json
event = {"topic": "${topic}", "id": notice_id,
         "at": published_ms, "text": public_title}
print("LOUPIST_EVENT " + json.dumps(event), flush=True)`
}

export function CreateBotRule({
  bots,
  program,
  busy,
  create
}: {
  bots: BotRuleView['bots']
  program: boolean
  busy: boolean
  create: (request: Create) => void
}) {
  const t = useTranslate()
  const id = useId()
  const [botId, setBotId] = useState('')
  const [name, setName] = useState('')
  const [prompt, setPrompt] = useState('')
  const [topic, setTopic] = useState('')
  const [once, setOnce] = useState(false)
  const invalidTopic = program && !botTopic.safeParse(topic.trim()).success
  const selected = bots.find((bot) => bot.id === botId)
  const canCreate = !busy && !invalidTopic && selected && name.trim() && prompt.trim()
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (canCreate) {
          create({
            action: 'create',
            name: name.trim(),
            botId,
            prompt: prompt.trim(),
            once,
            ...(program ? { topic: topic.trim() } : {})
          })
        }
      }}
    >
      <div className="grid gap-1.5">
        <Label variant="dialog-field" htmlFor={id}>
          {t('investment.botRules.bot', 'Bot')}
        </Label>
        <Select value={botId} onValueChange={setBotId} disabled={busy}>
          <SelectTrigger id={id} className="w-full">
            <SelectValue
              placeholder={t('investment.botRules.choose', 'Choose a bot on this computer')}
            />
          </SelectTrigger>
          <SelectContent>
            {bots.map((bot) => (
              <SelectItem key={bot.id} value={bot.id}>
                {bot.signalOnly
                  ? t('investment.botRules.signalOnly', '{{name}} · Events only', {
                      name: bot.name
                    })
                  : bot.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {selected?.signalOnly && (
          <p className="text-xs text-muted-foreground">
            {t(
              'investment.botRules.signalOnlyHelp',
              'This bot can receive events. To give it access to this workspace, link the workspace in the bot sidebar.'
            )}
          </p>
        )}
      </div>
      {program && (
        <label className="grid gap-1.5 text-xs">
          {t('investment.botRules.topic', 'Event name')}
          <Input
            value={topic}
            disabled={busy}
            maxLength={64}
            aria-invalid={!!topic && invalidTopic}
            onChange={(event) => setTopic(event.target.value)}
          />
          <span className="text-muted-foreground">
            {t(
              'investment.botRules.topicHelp',
              'Match the name sent by the program exactly. Use English letters, numbers, periods, underscores or hyphens.'
            )}
          </span>
        </label>
      )}
      {program && (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">
            {t('investment.botRules.example', 'Show a Python example')}
          </summary>
          <p className="my-2">
            {t(
              'investment.botRules.format',
              'Print one line for each new event. Use a stable ID and the time it happened in milliseconds. Events older than two minutes are ignored.'
            )}
          </p>
          <pre className="select-text rounded-md bg-muted p-2 text-xs whitespace-pre-wrap wrap-anywhere">
            {programEventExample(invalidTopic ? 'filing' : topic.trim())}
          </pre>
        </details>
      )}
      <label className="grid gap-1.5 text-xs">
        {t('investment.botRules.name', 'Automation name')}
        <Input
          value={name}
          disabled={busy}
          maxLength={100}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <label className="grid gap-1.5 text-xs">
        {t('investment.botRules.task', 'What should the bot do?')}
        <Textarea
          rows={3}
          maxLength={4096}
          disabled={busy}
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
        />
      </label>
      <Label variant="dialog">
        <Checkbox
          checked={once}
          disabled={busy}
          onCheckedChange={(value) => setOnce(value === true)}
        />
        {t('investment.botRules.once', 'Run on the next event only')}
      </Label>
      <DialogFooter>
        <DialogCancel variant="ghost" />
        <Button size="sm" type="submit" disabled={!canCreate}>
          {t('investment.botRules.create', 'Create and enable')}
        </Button>
      </DialogFooter>
    </form>
  )
}

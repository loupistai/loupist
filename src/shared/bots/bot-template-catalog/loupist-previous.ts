import type { BotTemplate } from '../bot-templates'

// Preserve the original packages and first messages for saved offers and kickoff retries.
export const PREVIOUS_LOUPIST_BOT_TEMPLATES: readonly BotTemplate[] = [
  {
    id: 'thesis-tracker',
    category: 'markets',
    name: 'Thesis tracker',
    line: 'Checks a question you choose when a linked event arrives.',
    firstChat: 'Asks what you want to verify and which evidence to use.',
    watches: 'Events you link in Loupist',
    does: 'Reports what changed, cites the available evidence and identifies what is still unknown. Ask before updating records.',
    reports: 'In this chat when you connect a signal and it fires',
    needsSetup:
      'After creating the bot, choose Assign to bot in Watchlist, Charts, Portfolio, World, Lens or My code. Only the signals you connect will wake it.',
    mascot: 'T1',
    connectors: [],
    schedules: [],
    events: [],
    skills: [],
    example: [
      'The new notice changes the opening date from March to May.',
      'The notice does not say whether the project budget changed.'
    ]
  },
  {
    id: 'watchlist-brief',
    category: 'markets',
    name: 'Watchlist brief',
    line: 'Summarizes saved quotes and links to their charts.',
    firstChat: 'Asks which symbols you want to follow in this workspace.',
    mascot: 'A1',
    watches: 'Your Loupist watchlist',
    does: 'Shows the latest available quotes, their timestamps and links to the matching charts.',
    reports: 'Here on request or when you turn on the weekday brief',
    connectors: [],
    schedules: [
      {
        id: 'weekday-brief',
        when: 'Weekdays at 9 AM',
        what: 'Watchlist update',
        rrule: '0 9 * * 1-5',
        prompt:
          'Read this workspace’s Loupist watchlist. Summarize the symbols my owner selected with quote times and links to their charts. Flag missing or stale quotes. If no symbols were selected, ask which to follow.'
      }
    ],
    events: [],
    skills: [],
    example: [
      'Two of your three symbols have quotes from this morning.',
      'The third has no recent quote. Its chart ends on Friday.'
    ]
  },
  {
    id: 'portfolio-snapshot',
    category: 'markets',
    name: 'Portfolio snapshot',
    line: 'Summarizes a saved portfolio and flags missing values.',
    firstChat: 'Asks which portfolio you want to review.',
    mascot: 'I1',
    watches: 'The Loupist portfolio you choose',
    does: 'Summarizes recorded holdings by currency and flags missing valuations.',
    reports: 'Here on request or when you turn on the weekly snapshot',
    connectors: [],
    schedules: [
      {
        id: 'weekly-snapshot',
        when: 'Fridays at 4 PM',
        what: 'Portfolio summary',
        rrule: '0 16 * * 5',
        prompt:
          'Summarize only the Loupist portfolio my owner chose. Link the book and report the recorded holdings and totals by currency, noting any missing valuations. If the book is unclear or unavailable, say so. Leave all records unchanged.'
      }
    ],
    events: [],
    skills: [],
    example: [
      'The paper portfolio has five holdings in two currencies.',
      'One holding has no valuation, so the total is incomplete.'
    ]
  },
  {
    id: 'research-notes',
    category: 'research',
    name: 'Research notes',
    line: 'Turns source documents into notes with citations.',
    firstChat: 'Asks which question and source you want to start with.',
    mascot: 'E1',
    watches: 'The documents you share for research',
    does: 'Summarizes what the sources say and links each finding to its source.',
    reports: 'Here on request or when you turn on the weekly recap',
    connectors: [],
    schedules: [
      {
        id: 'weekly-recap',
        when: 'Fridays at 3 PM',
        what: 'Research recap',
        rrule: '0 15 * * 5',
        prompt:
          'Recap the sources my owner selected for this week’s research. Use only available source material, cite each finding and list unanswered questions. If nothing is available, say so.'
      }
    ],
    events: [],
    skills: [],
    example: [
      'The annual report lists the opening date on page 14.',
      'Neither document gives a date for the second site.'
    ]
  },
  {
    id: 'open-items',
    category: 'research',
    name: 'Open items',
    line: 'Lists unfinished items and questions waiting for you.',
    firstChat: 'Asks what you would like this bot to track.',
    mascot: 'G1',
    watches: 'This bot’s open items',
    does: 'Lists pending questions and links to the items that need your attention.',
    reports: 'Here on request or when you turn on weekday reminders',
    connectors: [],
    schedules: [
      {
        id: 'weekday-reminder',
        when: 'Weekdays at 4 PM',
        what: 'Open item reminder',
        rrule: '0 16 * * 1-5',
        prompt:
          'List this bot’s open items. Start with unanswered questions and link each title to its item. Leave statuses unchanged. If there are no open items, keep the update brief.'
      }
    ],
    events: [],
    skills: [],
    example: [
      'Two items are open. The source review is waiting for you.',
      'Which edition of the report should I use?'
    ]
  }
]

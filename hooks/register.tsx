import type { Register } from 'claude-code'

const PANE_ID = 'throughline'
const SERVER = 'throughline'

/** How many conversations the list shows. The server caps this at 100. */
const CONVERSATION_LIMIT = 20

type Conversation = {
  id?: number
  subject?: string
  source?: string
  type?: string
  last_message_at?: string
  message_count?: number
  triage_status?: string
  open_action_items_count?: number
}

type ActionItem = {
  ref?: string
  text?: string
  priority?: string
  owner?: string
  status?: string
  stage?: string
  is_blocked?: boolean
  started_by?: string
}

/**
 * The four lanes, in the order the board shows them. `stage` is derived
 * server-side precisely so the board, the PDF and every reader group a goal
 * the same way instead of each re-deriving the precedence — so this reads it
 * rather than inferring lanes from status and timestamps.
 *
 * Blocked is deliberately not a lane there, and is not one here: a blocked
 * goal keeps its lane and wears a badge, so it cannot fall out of Doing.
 */
const LANES = [
  { stage: 'doing', label: 'DOING', gloss: 'being worked on right now', color: 'green' },
  { stage: 'todo', label: 'TO DO', gloss: 'taken on, waiting its turn', color: 'cyan' },
  { stage: 'backlog', label: 'BACKLOG', gloss: 'not chosen yet', color: undefined },
  { stage: 'done', label: 'DONE', gloss: 'closed', color: undefined },
] as const

/**
 * The pane has two states, and they are the reason it reads one conversation
 * at a time. A project-wide action-item list is not a view: ush answers with
 * 528 KB of pending items, past what any consumer can take. A conversation is
 * the unit the work actually arrives in, so the list picks one and the focus
 * reads only that one's items.
 *
 * Both live in `$.store`, never in module variables: a hot reload drops the
 * environment, and a pane that redraws after one would otherwise render an
 * empty queue over a transcript line saying otherwise. Each is keyed by the
 * project slug, because the store is shared across every session on this
 * machine — with a single key, switching project in one directory would
 * redraw that project into another session's pane, under its own header.
 */
const SELECTED_KEY = 'project'
const ERROR_KEY = 'error'
const listKey = (slug: string) => `conversations:${slug}`
const focusKey = (slug: string) => `focus:${slug}`

type List = { slug?: string; conversations: Conversation[]; at: string }
type Focus = { conversation: Conversation; items: ActionItem[]; at: string }
type Failure = { message: string; requested: string | null; at: string }

/** The first text block of an MCP result. */
const textOf = (result: { content: unknown[] }): string | undefined =>
  result.content.find(
    (c): c is { type: string; text: string } =>
      typeof c === 'object' && c !== null && (c as { type?: string }).type === 'text',
  )?.text

/** Local wall-clock HH:MM — slicing the ISO string would read as UTC. */
const clock = (iso: string | undefined) => {
  if (!iso) {
    return ''
  }

  const at = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')

  return `${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/** Calendar day, for a row that may be months old. */
const day = (iso: string | undefined) => (iso ?? '').slice(0, 10)

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'throughline',
      description: 'Show the Throughline conversation queue in a pane',
      argumentHint: '[project|conversation id]',
    })

    return next(e)
  })

  on('command.run', { command: 'throughline' }, async ($, e) => {
    const arg = e.args.trim()

    // A bare number is a conversation to focus; anything else is a project to
    // switch to; nothing at all goes back to the list of whatever is selected.
    const wantsFocus = /^\d+$/.test(arg)
    const stored = (await $.store.get(SELECTED_KEY)) as string | undefined
    const selected = wantsFocus ? stored : arg || stored

    const call = async (tool: string, args: Record<string, unknown>) => {
      const result = await $.mcp.call(SERVER, tool, selected ? { ...args, project: selected } : args)
      const text = textOf(result)

      if (result.isError) {
        // The server's own text names the accessible slugs when the one asked
        // for is not among them — worth far more than a generic failure.
        throw new Error(text ?? 'the server reported the call as failed')
      }

      if (!text) {
        throw new Error('the server answered with no text block')
      }

      // A result too large for the client comes back as prose, not JSON, and
      // says so in its first word rather than through isError.
      if (!text.trimStart().startsWith('{')) {
        throw new Error(text.split('\n')[0] ?? 'the server answered with something that is not JSON')
      }

      return JSON.parse(text) as Record<string, unknown>
    }

    let headline: string
    let failure: string | null = null

    try {
      if (wantsFocus) {
        const id = Number(arg)
        const answer = await call('get-action-items', { conversation_id: id })
        const items = (answer.action_items ?? []) as ActionItem[]
        const slug = (answer.project as { slug?: string } | undefined)?.slug ?? selected

        // The subject is not on the items answer; the list already has it.
        const list = (await $.store.get(listKey(slug ?? ''))) as List | undefined
        const known = list?.conversations.find((c) => c.id === id)

        await $.store.set(focusKey(slug ?? ''), {
          conversation: known ?? { id, subject: (items[0] as { subject?: string })?.subject },
          items,
          at: new Date().toISOString(),
        } satisfies Focus)

        if (slug) {
          await $.store.set(SELECTED_KEY, slug)
        }

        const lane = (name: string) => items.filter((i) => (i.stage ?? 'backlog') === name).length
        headline =
          `Throughline · ${slug ?? '—'} · #${id} · ` +
          `${lane('doing')} doing · ${lane('todo')} to do · ${lane('backlog')} backlog · ${lane('done')} done`
      } else {
        const answer = await call('list-conversations', { limit: CONVERSATION_LIMIT })
        const conversations = (answer.conversations ?? []) as Conversation[]
        const slug = (answer.project as { slug?: string } | undefined)?.slug ?? selected

        await $.store.set(listKey(slug ?? ''), {
          slug,
          conversations,
          at: new Date().toISOString(),
        } satisfies List)

        // Leaving the focus behind is what makes a bare /throughline the way back.
        await $.store.delete(focusKey(slug ?? ''))

        if (slug) {
          await $.store.set(SELECTED_KEY, slug)
        }

        const open = conversations.reduce((n, c) => n + (c.open_action_items_count ?? 0), 0)
        headline = `Throughline · ${slug ?? '—'} · ${conversations.length} conversations · ${open} open`
      }

      await $.store.delete(ERROR_KEY)
    } catch (cause) {
      failure = cause instanceof Error ? cause.message : String(cause)
      await $.store.set(ERROR_KEY, {
        message: failure,
        requested: arg || null,
        at: new Date().toISOString(),
      } satisfies Failure)
      headline = `Throughline: ${failure}`
    }

    await $.ui.open({ id: PANE_ID, title: 'Throughline' })

    return { text: headline }
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE_ID) {
      return next(e)
    }

    const { Box, Text } = await $.ui.resolve(e)
    const failure = (await $.store.get(ERROR_KEY)) as Failure | undefined

    if (failure) {
      return (
        <Box flexDirection="column" padding={1} gap={1}>
          <Text color="red">
            {failure.requested
              ? `Could not read Throughline for "${failure.requested}"`
              : 'Could not read Throughline'}
          </Text>
          <Text dimColor wrap="wrap">{failure.message}</Text>
          <Text dimColor>/throughline [project] to try another</Text>
        </Box>
      )
    }

    const selected = (await $.store.get(SELECTED_KEY)) as string | undefined
    const focus = (await $.store.get(focusKey(selected ?? ''))) as Focus | undefined

    if (focus) {
      const items = focus.items

      return (
        <Box flexDirection="column" padding={1} gap={1}>
          <Box justifyContent="space-between">
            <Text bold>#{String(focus.conversation.id ?? '?')}</Text>
            <Text dimColor>{clock(focus.at)}</Text>
          </Box>
          <Text wrap="truncate-end">{focus.conversation.subject ?? '(no subject)'}</Text>

          {LANES.map((lane) => {
            const inLane = items.filter((i) => (i.stage ?? 'backlog') === lane.stage)

            return (
              <Box key={lane.stage} flexDirection="column">
                <Box gap={1}>
                  <Text bold color={inLane.length > 0 ? lane.color : undefined} dimColor={inLane.length === 0}>
                    {lane.label}
                  </Text>
                  <Text dimColor>{inLane.length}</Text>
                  <Text dimColor wrap="truncate-end">· {lane.gloss}</Text>
                </Box>
                {inLane.length > 0 && (
                  <Box flexWrap="wrap" gap={1}>
                    {inLane.map((i) => (
                      <Text
                        key={i.ref ?? i.text?.slice(0, 12)}
                        color={i.is_blocked ? 'red' : lane.color}
                        dimColor={!i.is_blocked && lane.color === undefined}
                      >
                        {i.ref ?? '—'}{i.is_blocked ? '!' : ''}
                      </Text>
                    ))}
                  </Box>
                )}
              </Box>
            )
          })}

          <Text dimColor>/throughline to go back</Text>
        </Box>
      )
    }

    const list = (await $.store.get(listKey(selected ?? ''))) as List | undefined
    const conversations = list?.conversations ?? []

    return (
      <Box flexDirection="column" padding={1} gap={1}>
        <Box justifyContent="space-between">
          <Text bold>{list?.slug ?? selected ?? '—'}</Text>
          <Text dimColor>{clock(list?.at)}</Text>
        </Box>

        <Box flexDirection="column">
          {conversations.length === 0 && <Text dimColor>no conversations</Text>}
          {conversations.map((c) => {
            const open = c.open_action_items_count ?? 0
            const untriaged = c.triage_status === 'pending'

            return (
              <Box key={String(c.id)} gap={1}>
                <Text color="cyan">#{String(c.id ?? '?')}</Text>
                <Text
                  color={untriaged ? 'yellow' : open > 0 ? undefined : 'green'}
                  dimColor={!untriaged && open === 0}
                >
                  {untriaged ? 'new' : open > 0 ? `${open} open` : 'clear'}
                </Text>
                <Text dimColor>{day(c.last_message_at)}</Text>
                <Text wrap="truncate-end">{c.subject ?? '(no subject)'}</Text>
              </Box>
            )
          })}
        </Box>

        <Text dimColor>/throughline &lt;id&gt; to open · &lt;project&gt; to switch</Text>
      </Box>
    )
  })
}

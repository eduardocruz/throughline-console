import type { EngineInterface, Register } from 'claude-code'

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
  tracked_customer_id?: number
  triage_status?: string
  open_action_items_count?: number
  summary?: string
  opening?: string
}

type ActionItem = {
  ref?: string
  title?: string
  text?: string
  priority?: string
  owner?: string
  status?: string
  stage?: string
  is_blocked?: boolean
  started_by?: string
}

/** The severities the board shows, shortened to one column's width. */
const PRIORITY: Record<string, { label: string; color?: string }> = {
  high: { label: 'HIGH', color: 'red' },
  medium: { label: 'MED', color: 'yellow' },
  low: { label: 'LOW' },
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
const NOTE_KEY = 'note'
const listKey = (slug: string) => `conversations:${slug}`
const focusKey = (slug: string) => `focus:${slug}`

type List = { slug?: string; conversations: Conversation[]; at: string }
type Focus = { conversation: Conversation; items: ActionItem[]; partial?: boolean; at: string }
type Failure = { message: string; requested: string | null; at: string }
type Note = { text: string; at: string }

/** The conversation's page, which is what /triage takes. */
const pageUrl = (c: Conversation) =>
  `https://eduardocruz.com/eduardocruz/customers/${c.tracked_customer_id ?? 1}/conversations/${c.id}`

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

/** Month-day: the year is the same for nearly every row and never aligns. */
const day = (iso: string | undefined) => (iso ?? '').slice(5, 10)

const call = async (
  $: EngineInterface,
  selected: string | undefined,
  tool: string,
  args: Record<string, unknown>,
) => {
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

const fail = async ($: EngineInterface, cause: unknown, requested: string | null) => {
  const message = cause instanceof Error ? cause.message : String(cause)

  await $.store.set(ERROR_KEY, {
    message,
    requested,
    at: new Date().toISOString(),
  } satisfies Failure)

  return `Throughline: ${message}`
}

/**
 * Each view owns its whole read — the call, the store writes and the failure —
 * because a pressed row cannot be awaited: `onPress` returns void, so a
 * rejection escaping here would be an unhandled one instead of the red pane.
 * The typed command and the click run the same function, so they cannot drift.
 */
const showFocus = async ($: EngineInterface, selected: string | undefined, id: number) => {
  try {
    let partial = false
    let answer: Record<string, unknown>

    try {
      answer = await call($, selected, 'get-action-items', {
        conversation_id: id,
        brief: true,
      })
    } catch (cause) {
      // `brief` keeps this read small, so the fall back below is for the case
      // it still does not fit — a conversation with very many goals, or a
      // server that predates the flag. It shows the open work and says so,
      // which is better than a red pane, but the counts are then partial.
      answer = await call($, selected, 'get-action-items', {
        conversation_id: id,
        status: 'pending',
        brief: true,
      })
      partial = true
    }

    const items = (answer.action_items ?? []) as ActionItem[]
    const slug = (answer.project as { slug?: string } | undefined)?.slug ?? selected

    // The subject is not on the items answer; the list already has it.
    const list = (await $.store.get(listKey(slug ?? ''))) as List | undefined
    const known = list?.conversations.find((c) => c.id === id)

    await $.store.set(focusKey(slug ?? ''), {
      conversation: known ?? { id, subject: (items[0] as { subject?: string })?.subject },
      items,
      partial,
      at: new Date().toISOString(),
    } satisfies Focus)

    if (slug) {
      await $.store.set(SELECTED_KEY, slug)
    }

    await $.store.delete(ERROR_KEY)
    // The note belongs to the view that raised it, not to the next one.
    await $.store.delete(NOTE_KEY)

    const lane = (name: string) => items.filter((i) => (i.stage ?? 'backlog') === name).length

    return (
      `Throughline · ${slug ?? '—'} · #${id} · ` +
      `${lane('doing')} doing · ${lane('todo')} to do · ${lane('backlog')} backlog · ${lane('done')} done` +
      (partial ? ' · open items only' : '')
    )
  } catch (cause) {
    return await fail($, cause, String(id))
  }
}

const showList = async ($: EngineInterface, selected: string | undefined) => {
  try {
    const answer = await call($, selected, 'list-conversations', { limit: CONVERSATION_LIMIT })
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

    await $.store.delete(ERROR_KEY)
    await $.store.delete(NOTE_KEY)

    const open = conversations.reduce((n, c) => n + (c.open_action_items_count ?? 0), 0)

    return `Throughline · ${slug ?? '—'} · ${conversations.length} conversations · ${open} open`
  } catch (cause) {
    return await fail($, cause, selected ?? null)
  }
}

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

    const headline = wantsFocus
      ? await showFocus($, selected, Number(arg))
      : await showList($, selected)

    await $.ui.open({ id: PANE_ID, title: 'Throughline' })

    return { text: headline }
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE_ID) {
      return next(e)
    }

    const { Box, Text, Button, Link } = await $.ui.resolve(e)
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

    /** A press has to ask for the redraw: a store write alone does not draw. */
    const press = (run: Promise<unknown>) => {
      void run.then(() => $.ui.invalidate('ui.render'))
    }

    /**
     * Work the pane cannot do itself — reading a thread and writing about it —
     * is handed to this session as a prompt. It runs once the session is idle,
     * so a press during a turn waits rather than being lost; a refusal comes
     * back as `drop`, and the pane says so instead of looking broken.
     *
     * The text is prose naming the skill, never "/triage ...": submit takes the
     * prompt as it will REACH THE MODEL, past the point where the engine
     * expands a slash command, so a command typed here arrives as plain words
     * and nothing runs.
     *
     * Triage is offered whatever the status, because re-triaging a conversation
     * that has moved on is ordinary work. It reads `re-triage` once the first
     * one has happened: the press APPENDS goals rather than replacing them, and
     * that is worth knowing before pressing, not after.
     */
    const ask = (text: string, said: string) =>
      press(
        // The note is written before the submit, not after: `prompt.submit`
        // resolves only once the prompt has entered the session, so a press
        // while a turn runs would otherwise draw nothing at all and read as a
        // button that does not work.
        $.store
          .set(NOTE_KEY, { text: said, at: new Date().toISOString() } satisfies Note)
          .then(() => $.ui.invalidate('ui.render'))
          .then(() => $.prompt.submit({ text }))
          .then(async (answer) => {
            if (answer.drop) {
              await $.store.set(NOTE_KEY, {
                text: `not submitted: ${answer.drop}`,
                at: new Date().toISOString(),
              } satisfies Note)
            }
          }),
      )

    const note = (await $.store.get(NOTE_KEY)) as Note | undefined

    /**
     * The desktop app can minimize a pane to a small widget, where clicks may
     * not land. It draws a glance instead of the full view: what is waiting,
     * in a few lines, nothing the person has to press. The hook runs again when
     * the seat changes, so expanding the pane brings the full view back.
     */
    if (e.props.placement === 'widget') {
      const widgetList = (await $.store.get(listKey(selected ?? ''))) as List | undefined

      if (focus) {
        const count = (stage: string) =>
          focus.items.filter((i) => (i.stage ?? 'backlog') === stage).length

        return (
          <Box flexDirection="column" padding={1}>
            <Text bold wrap="truncate-end">
              #{String(focus.conversation.id ?? '?')} {focus.conversation.subject ?? ''}
            </Text>
            <Text wrap="truncate-end">
              <Text color="green">{count('doing')} doing</Text> · {count('todo')} to do ·{' '}
              <Text dimColor>{count('backlog')} backlog</Text>
            </Text>
          </Box>
        )
      }

      const all = widgetList?.conversations ?? []
      const untriaged = all.filter((c) => c.triage_status === 'pending')
      const openItems = all.reduce((n, c) => n + (c.open_action_items_count ?? 0), 0)

      return (
        <Box flexDirection="column" padding={1}>
          <Text bold wrap="truncate-end">
            {widgetList?.slug ?? selected ?? 'Throughline'}
          </Text>
          <Text wrap="truncate-end">
            <Text color={untriaged.length > 0 ? 'yellow' : undefined}>{untriaged.length} untriaged</Text>
            {' · '}
            {openItems} open
          </Text>
          {untriaged.slice(0, 2).map((c) => (
            <Text key={String(c.id)} dimColor wrap="truncate-end">
              #{String(c.id ?? '?')} {c.subject ?? '(no subject)'}
            </Text>
          ))}
        </Box>
      )
    }

    if (focus) {
      const items = focus.items
      const refWidth = items.reduce((n, i) => Math.max(n, (i.ref ?? '—').length + 1), 6)

      return (
        <Box flexDirection="column" padding={1} gap={1}>
          <Box justifyContent="space-between">
            <Text bold>#{String(focus.conversation.id ?? '?')}</Text>
            <Text dimColor>{clock(focus.at)}</Text>
          </Box>
          <Text wrap="truncate-end">{focus.conversation.subject ?? '(no subject)'}</Text>
          {(focus.conversation.summary ?? focus.conversation.opening) && (
            <Text dimColor wrap="wrap">
              {focus.conversation.summary ?? focus.conversation.opening}
            </Text>
          )}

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
                {inLane.map((i) => {
                  const severity = PRIORITY[i.priority ?? ''] ?? { label: '' }

                  return (
                    <Box key={i.ref ?? i.title?.slice(0, 16)} gap={1}>
                      <Box width={refWidth} flexShrink={0}>
                        <Text color={i.is_blocked ? 'red' : lane.color} dimColor={lane.color === undefined}>
                          {i.ref ?? '—'}{i.is_blocked ? '!' : ''}
                        </Text>
                      </Box>
                      <Box width={4} flexShrink={0}>
                        <Text color={severity.color} dimColor={!severity.color}>{severity.label}</Text>
                      </Box>
                      <Box flexGrow={1} flexShrink={1} minWidth={0}>
                        <Text wrap="truncate-end" dimColor={lane.stage === 'done'}>
                          {i.title ?? i.text?.split('\n')[0] ?? ''}
                        </Text>
                      </Box>
                    </Box>
                  )
                })}
              </Box>
            )
          })}

          <Box gap={1}>
            <Button
              key="back"
              label="← conversations"
              autoFocus
              onPress={() => press(showList($, selected))}
            />
            <Button
              key="triage"
              label={focus.conversation.triage_status === 'pending' ? 'triage' : 're-triage'}
              onPress={() =>
                ask(
                  `Invoke the \`triage\` skill (the Skill tool, skill name "triage") on the Throughline conversation at ${pageUrl(focus.conversation)}.`,
                  focus.conversation.triage_status === 'pending'
                    ? 'triage asked — it runs when the session is idle'
                    : 're-triage asked — it APPENDS goals to the ones already here',
                )
              }
            />
            {!focus.conversation.summary && (
              <Button
                key="summarize"
                label="summarize"
                onPress={() =>
                  ask(
                    `Read Throughline conversation ${focus.conversation.id} (project ${selected ?? '—'}) at ${pageUrl(focus.conversation)} and write its summary: what was asked, where it stands, what is still open — for someone who has not read the thread. Store it with describe-conversation. Judge the current title too: if it does not tell that reader what the thread is about, pass a better one; if it does, leave title out.`,
                    'summary asked — it runs when the session is idle',
                  )
                }
              />
            )}
            <Text dimColor>/throughline</Text>
          </Box>
          <Link href={pageUrl(focus.conversation)} label="open in Throughline" />
          {note && <Text dimColor wrap="wrap">{note.text}</Text>}
          {focus.partial && (
            <Text dimColor wrap="wrap">
              open items only — the full read exceeds this client's limit
            </Text>
          )}
        </Box>
      )
    }

    const list = (await $.store.get(listKey(selected ?? ''))) as List | undefined
    const conversations = list?.conversations ?? []

    // Fixed column widths, measured off the rows actually drawn: the table only
    // reads as one when every cell starts in the same column, and a row that
    // must shrink has to shrink in the subject, never in the id or the date.
    //
    // The id is padded in its own label rather than boxed to a width, because
    // how much chrome the surface draws around a Button is the surface's call:
    // equal-length labels stay aligned either way, a fixed box would clip.
    const digits = conversations.reduce((n, c) => Math.max(n, String(c.id ?? '?').length), 3)
    const itemsWidth = conversations.reduce(
      (n, c) => Math.max(n, String(c.open_action_items_count ?? 0).length),
      1,
    )

    return (
      <Box flexDirection="column" padding={1} gap={1}>
        <Box justifyContent="space-between">
          <Text bold>{list?.slug ?? selected ?? '—'}</Text>
          <Text dimColor>{clock(list?.at)}</Text>
        </Box>

        <Box flexDirection="column">
          {conversations.length === 0 && <Text dimColor>no conversations</Text>}
          {conversations.map((c, index) => {
            const open = c.open_action_items_count ?? 0

            return (
              <Box key={String(c.id)} gap={1}>
                <Box flexShrink={0}>
                  <Button
                    key={`open:${String(c.id)}`}
                    label={`#${String(c.id ?? '?').padStart(digits)}`}
                    hover={{ bold: true }}
                    {...(index === 0 ? { autoFocus: true as const } : {})}
                    onPress={() => press(showFocus($, selected, Number(c.id)))}
                  />
                </Box>
                <Box width={1} flexShrink={0}>
                  <Text color="yellow">{c.triage_status === 'pending' ? '*' : ' '}</Text>
                </Box>
                <Box width={itemsWidth} flexShrink={0} justifyContent="flex-end">
                  <Text dimColor={open === 0}>{open > 0 ? String(open) : '-'}</Text>
                </Box>
                <Box width={5} flexShrink={0}>
                  <Text dimColor>{day(c.last_message_at)}</Text>
                </Box>
                <Box flexGrow={1} flexShrink={1} minWidth={0}>
                  <Text wrap="truncate-end">{c.subject ?? '(no subject)'}</Text>
                </Box>
              </Box>
            )
          })}
        </Box>

        <Box flexDirection="column">
          <Text dimColor>* untriaged · then open action items, - when none</Text>
          <Text dimColor>click an id · /throughline &lt;project&gt; to switch</Text>
        </Box>
      </Box>
    )
  })
}

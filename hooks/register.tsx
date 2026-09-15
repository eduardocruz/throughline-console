import type { Register } from 'claude-code'

const PANE_ID = 'throughline'
const SERVER = 'throughline'
const TOOL = 'get-pending-work'

type ActionItem = {
  ref?: string
  text?: string
  priority?: string
  owner?: string
  stage?: string
  is_blocked?: boolean
}

type Audit = {
  label?: string
  kind?: string
  status?: string
  cadence?: string
  never_run?: boolean
  last_run_at?: string | null
}

type PendingWork = {
  project?: { slug?: string }
  untriaged_count?: number
  untriaged_conversations?: { conversation_id?: number; source?: string; subject?: string }[]
  open_action_items_count?: number
  open_action_items?: ActionItem[]
  overdue_audits_count?: number
  overdue_audits?: Audit[]
}

/**
 * The last fetch, kept in `$.store` rather than a module variable: a hot
 * reload drops the environment, and a pane that redraws after one would
 * otherwise render an empty queue over a transcript line saying otherwise.
 */
const STORE_KEY = 'pending-work'

type Cached = { work: PendingWork; at: string }

let error: string | null = null

/** The first text block of an MCP result, parsed as JSON. */
const parse = (result: { content: unknown[]; isError: boolean }): PendingWork => {
  const block = result.content.find(
    (c): c is { type: string; text: string } =>
      typeof c === 'object' && c !== null && (c as { type?: string }).type === 'text',
  )

  if (!block) {
    throw new Error('the server answered with no text block')
  }

  return JSON.parse(block.text) as PendingWork
}

/** Local wall-clock HH:MM — slicing the ISO string would read as UTC. */
const clock = (iso: string | undefined) => {
  if (!iso) {
    return ''
  }

  const at = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')

  return `${pad(at.getHours())}:${pad(at.getMinutes())}`
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'throughline',
      description: 'Show the Throughline pending-work queue in a pane',
    })

    return next(e)
  })

  on('command.run', { command: 'throughline' }, async ($) => {
    error = null
    let work: PendingWork | null = null

    try {
      const result = await $.mcp.call(SERVER, TOOL)

      if (result.isError) {
        throw new Error('the server reported the call as failed')
      }

      work = parse(result)
      await $.store.set(STORE_KEY, { work, at: new Date().toISOString() } satisfies Cached)
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
    }

    await $.ui.open({ id: PANE_ID, title: 'Throughline' })

    const text = error
      ? `Throughline: ${error}`
      : `Throughline · ${work?.open_action_items_count ?? 0} open · ${work?.overdue_audits_count ?? 0} audits overdue`

    return { text }
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE_ID) {
      return next(e)
    }

    const { Box, Text } = await $.ui.resolve(e)
    const columns = e.props.bodyColumns
    const cached = (await $.store.get(STORE_KEY)) as Cached | undefined
    const work = cached?.work
    const items = work?.open_action_items ?? []
    const audits = work?.overdue_audits ?? []
    const untriaged = work?.untriaged_conversations ?? []

    if (error) {
      return (
        <Box flexDirection="column" padding={1}>
          <Text color="red">Could not read Throughline</Text>
          <Text dimColor wrap="wrap">{error}</Text>
        </Box>
      )
    }

    return (
      <Box flexDirection="column" padding={1} gap={1}>
        <Box justifyContent="space-between">
          <Text bold>{work?.project?.slug ?? '—'}</Text>
          <Text dimColor>{clock(cached?.at)}</Text>
        </Box>

        {untriaged.length > 0 && (
          <Box flexDirection="column">
            <Text bold color="yellow">UNTRIAGED ({work?.untriaged_count ?? 0})</Text>
            {untriaged.slice(0, 8).map((c) => (
              <Box key={`u${c.conversation_id}`} gap={1}>
                <Text dimColor>#{String(c.conversation_id ?? '?')}</Text>
                <Text wrap="truncate-end">{c.subject ?? '(no subject)'}</Text>
              </Box>
            ))}
          </Box>
        )}

        <Box flexDirection="column">
          <Text bold>OPEN ACTIONS ({work?.open_action_items_count ?? 0})</Text>
          {items.length === 0 && <Text dimColor>nothing open</Text>}
          {items.map((item) => (
            <Box key={item.ref ?? item.text?.slice(0, 12)} flexDirection="column" marginTop={1}>
              <Box gap={1}>
                <Text color="cyan">{item.ref ?? '—'}</Text>
                <Text
                  dimColor={item.priority !== 'high'}
                  color={item.priority === 'high' ? 'yellow' : undefined}
                >
                  {item.priority ?? '—'}
                </Text>
                {item.is_blocked && <Text color="red">blocked</Text>}
              </Box>
              <Text wrap="truncate-end">{(item.text ?? '').split('. ')[0]}</Text>
            </Box>
          ))}
        </Box>

        {audits.length > 0 && (
          <Box flexDirection="column">
            <Text bold color="red">AUDITS OVERDUE ({work?.overdue_audits_count ?? 0})</Text>
            {audits.map((a) => (
              <Box key={a.kind} gap={1}>
                <Text>{a.label ?? a.kind}</Text>
                <Text dimColor>
                  {a.never_run ? 'never run' : `last ${(a.last_run_at ?? '').slice(0, 10)}`}
                </Text>
              </Box>
            ))}
          </Box>
        )}

        <Text dimColor>{columns} cols · /throughline to refresh</Text>
      </Box>
    )
  })
}

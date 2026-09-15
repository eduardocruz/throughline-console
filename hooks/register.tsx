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
 * Everything the pane draws lives in `$.store` rather than in module
 * variables: a hot reload drops the environment, and a pane that redraws
 * after one would otherwise render an empty queue over a transcript line
 * saying otherwise.
 *
 * The queue is keyed by project slug, because the store is shared across
 * every session on this machine. With a single key, switching to `ush` in
 * one directory would redraw the USH queue into an unrelated session's
 * pane, under its own header. Keyed, a fetch can only ever be read back
 * beside the slug it was fetched for.
 */
const SELECTED_KEY = 'project'
const ERROR_KEY = 'error'
const cacheKey = (slug: string) => `pending-work:${slug}`

/**
 * What the pane keeps per project — counts plus the rows it can actually
 * draw, never the whole answer. USH alone returns 140 open items in a
 * 483 KB payload; the store holds 4 MiB across every key, and a pane that
 * mapped all 140 would be hundreds of lines long inside a docked column.
 */
const LIMITS = { untriaged: 8, items: 12 } as const

type View = {
  slug?: string
  untriaged_count: number
  untriaged: { conversation_id?: number; subject?: string }[]
  open_count: number
  items: ActionItem[]
  audits_count: number
  audits: Audit[]
}

const project = (work: PendingWork): View => ({
  slug: work.project?.slug,
  untriaged_count: work.untriaged_count ?? 0,
  untriaged: (work.untriaged_conversations ?? [])
    .slice(0, LIMITS.untriaged)
    .map((c) => ({ conversation_id: c.conversation_id, subject: c.subject })),
  open_count: work.open_action_items_count ?? 0,
  items: (work.open_action_items ?? []).slice(0, LIMITS.items).map((i) => ({
    ref: i.ref,
    text: (i.text ?? '').split('. ')[0],
    priority: i.priority,
    is_blocked: i.is_blocked,
  })),
  audits_count: work.overdue_audits_count ?? 0,
  audits: (work.overdue_audits ?? []).map((a) => ({
    kind: a.kind,
    label: a.label,
    never_run: a.never_run,
    last_run_at: a.last_run_at,
  })),
})

type Cached = { view: View; at: string }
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

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'throughline',
      description: 'Show the Throughline pending-work queue in a pane',
      argumentHint: '[project]',
    })

    return next(e)
  })

  on('command.run', { command: 'throughline' }, async ($, e) => {
    const requested = e.args.trim()

    // No argument keeps the project chosen last; with neither, the server
    // answers for the agent's own default project and names it back.
    const selected = requested || ((await $.store.get(SELECTED_KEY)) as string | undefined)

    let work: PendingWork | null = null
    let failure: string | null = null

    try {
      const result = await $.mcp.call(SERVER, TOOL, selected ? { project: selected } : undefined)

      if (result.isError) {
        // The server's own text names the accessible slugs when the one asked
        // for is not among them — worth far more than a generic failure.
        throw new Error(textOf(result) ?? 'the server reported the call as failed')
      }

      const text = textOf(result)

      if (!text) {
        throw new Error('the server answered with no text block')
      }

      work = JSON.parse(text) as PendingWork

      const slug = work.project?.slug ?? selected

      await $.store.set(cacheKey(slug ?? ''), {
        view: project(work),
        at: new Date().toISOString(),
      } satisfies Cached)

      if (slug) {
        await $.store.set(SELECTED_KEY, slug)
      }

      await $.store.delete(ERROR_KEY)
    } catch (cause) {
      failure = cause instanceof Error ? cause.message : String(cause)
      await $.store.set(ERROR_KEY, {
        message: failure,
        requested: requested || null,
        at: new Date().toISOString(),
      } satisfies Failure)
    }

    await $.ui.open({ id: PANE_ID, title: 'Throughline' })

    const text = failure
      ? `Throughline: ${failure}`
      : `Throughline · ${work?.project?.slug ?? '—'} · ${work?.open_action_items_count ?? 0} open · ${work?.overdue_audits_count ?? 0} audits overdue`

    return { text }
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE_ID) {
      return next(e)
    }

    const { Box, Text } = await $.ui.resolve(e)
    const columns = e.props.bodyColumns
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
    const cached = (await $.store.get(cacheKey(selected ?? ''))) as Cached | undefined
    const view = cached?.view
    const items = view?.items ?? []
    const audits = view?.audits ?? []
    const untriaged = view?.untriaged ?? []
    const hidden = (view?.open_count ?? 0) - items.length

    return (
      <Box flexDirection="column" padding={1} gap={1}>
        <Box justifyContent="space-between">
          <Text bold>{view?.slug ?? selected ?? '—'}</Text>
          <Text dimColor>{clock(cached?.at)}</Text>
        </Box>

        {untriaged.length > 0 && (
          <Box flexDirection="column">
            <Text bold color="yellow">UNTRIAGED ({view?.untriaged_count ?? 0})</Text>
            {untriaged.map((c) => (
              <Box key={`u${c.conversation_id}`} gap={1}>
                <Text dimColor>#{String(c.conversation_id ?? '?')}</Text>
                <Text wrap="truncate-end">{c.subject ?? '(no subject)'}</Text>
              </Box>
            ))}
          </Box>
        )}

        <Box flexDirection="column">
          <Text bold>OPEN ACTIONS ({view?.open_count ?? 0})</Text>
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
              <Text wrap="truncate-end">{item.text ?? ''}</Text>
            </Box>
          ))}
          {hidden > 0 && <Text dimColor>+{hidden} more</Text>}
        </Box>

        {audits.length > 0 && (
          <Box flexDirection="column">
            <Text bold color="red">AUDITS OVERDUE ({view?.audits_count ?? 0})</Text>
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

        <Text dimColor>{columns} cols · /throughline [project] to switch</Text>
      </Box>
    )
  })
}

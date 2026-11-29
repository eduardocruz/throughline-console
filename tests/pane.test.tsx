import { expect, test } from 'claude-code/testing'

const SLUG = 'ush'

const stored: Record<string, unknown> = {
  project: SLUG,
  [`conversations:${SLUG}`]: {
    slug: SLUG,
    at: '2026-11-29T12:00:00Z',
    conversations: [
      { id: 7, subject: 'Checkout is slow', triage_status: 'pending', open_action_items_count: 3 },
      { id: 8, subject: 'Invoice question', triage_status: 'done', open_action_items_count: 1 },
    ],
  },
}

const pane = (placement: 'dock' | 'inline' | 'widget') =>
  ({
    plugin: 'throughline-console',
    component: 'Pane',
    requestId: 'throughline',
    props: {
      title: 'Throughline',
      isFocused: false,
      bodyColumns: 40,
      placement,
      scroll: { offset: 0, bodyRows: 20 },
      view: {},
    },
  }) as const

test('a minimized desktop pane draws a glance, not the list', async ($, on) => {
  on('store.get', (_, e) => ({ value: stored[e.key] }))

  const ui = await $.ui.mount({ ...pane('widget'), surface: 'desktop' })

  expect((await ui.find({ type: 'Text', text: /1 untriaged/ }))?.text).toContain('4 open')
  expect(await ui.find({ type: 'Button' })).toBeUndefined()
  await ui.unmount()
})

test('the full list is drawn when the pane is docked, on every surface', async ($, on) => {
  on('store.get', (_, e) => ({ value: stored[e.key] }))

  for (const surface of ['terminal', 'desktop', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...pane('dock'), surface })

    expect(await ui.find({ type: 'Button' })).toBeDefined()
    await ui.unmount()
  }
})

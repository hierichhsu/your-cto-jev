// DASH-1 probe: records what Orca reports so the SPEC's unverified behaviours can be checked. Replaced by the real worker in DASH-9.1.
import type { OrcaWorkerApi } from 'orca/worker'

const MARKERS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'GEMINI_CLI', 'CURSOR_AGENT']
const KEEP = 60

export default function activate(orca: OrcaWorkerApi): void {
  const record = async (event: string, payload: unknown) => {
    const log = ((await orca.storage.get('events')) as unknown[] | undefined) ?? []
    await orca.storage.set('events', [...log, { event, at: Date.now(), payload }].slice(-KEEP))
  }
  for (const e of ['agent.status.changed', 'workspace.created', 'workspace.changed', 'workspace.removed'] as const) {
    orca.events.on(e, (p) => record(e, p))
  }

  orca.panels.handle('probe', async () => {
    const markers = MARKERS.filter((k) => k in process.env)
    const list = await orca.host.call('workspace.list', { includeStatus: true })
    const workspaces = list.workspaces.filter((w) => w.kind === 'worktree' && !w.hostId?.startsWith('ssh')).slice(0, 12)
    const agents = await Promise.all(workspaces.map(async (w) => {
      try {
        const r = await orca.host.call('agents.list', { workspaceId: w.id })
        return { id: w.id, agents: r.agents.map((a) => ({ terminalId: a.terminalId, title: a.title, agent: a.agent, state: a.state })) }
      } catch (e) {
        return { id: w.id, error: String((e as Error).message ?? e).slice(0, 200) }
      }
    }))
    let context: unknown
    try { context = await orca.host.call('workspace.readContext', {}) } catch (e) { context = 'ERROR ' + String((e as Error).message ?? e) }
    return {
      markers,
      workspaces: workspaces.map((w) => ({ id: w.id, name: w.name, path: w.path, status: w.status?.state })),
      agents,
      context,
      events: (await orca.storage.get('events')) ?? [],
    }
  })
}

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useSettingsStore } from '@/stores/settingsStore'
import { useTeamStore } from '@/stores/teamStore'
import { useTabStore } from '@/stores/tabStore'
import { FindInPageModal } from '@/components/search/FindInPageModal'
import type { TeamWorkbenchSnapshot, TeamWorkbenchTask } from '@/types/team'

import { AgentTeamsWorkbench } from './AgentTeamsWorkbench'
import { REVEAL_PAGE_SIZE } from './useProgressiveReveal'

const { getWorkbenchForSessionMock, getWorkbenchMock, getRuntimeControlMock } = vi.hoisted(() => ({
  getWorkbenchForSessionMock: vi.fn(),
  getWorkbenchMock: vi.fn(),
  getRuntimeControlMock: vi.fn(),
}))

vi.mock('@/api/teams', () => ({
  teamsApi: {
    list: vi.fn(),
    get: vi.fn(),
    getWorkbenchForSession: getWorkbenchForSessionMock,
    getWorkbench: getWorkbenchMock,
    getRuntimeControl: getRuntimeControlMock,
    resumeRuntime: vi.fn(),
    updateMemberRuntime: vi.fn(),
    getMemberTranscript: vi.fn(),
    sendMemberMessage: vi.fn(),
    delete: vi.fn(),
  },
}))

function task(
  id: string,
  status: TeamWorkbenchTask['status'],
  blockedBy: string[] = [],
  owner?: string,
): TeamWorkbenchTask {
  return {
    id,
    subject: `Task ${id}`,
    description: `Task ${id} detail`,
    activeForm: status === 'in_progress' ? `Working on task ${id}` : undefined,
    owner,
    status,
    blocks: [],
    blockedBy,
    taskListId: 'visual-team',
  }
}

function workbench(
  version: string,
  statuses: [TeamWorkbenchTask['status'], TeamWorkbenchTask['status'], TeamWorkbenchTask['status']],
): TeamWorkbenchSnapshot {
  return {
    version,
    generatedAt: `2026-08-08T00:00:0${version.slice(-1)}.000Z`,
    team: {
      name: 'visual-team',
      leadAgentId: 'team-lead@visual-team',
      leadSessionId: 'lead-session',
      members: [
        { agentId: 'team-lead@visual-team', name: 'team-lead', role: 'lead', status: 'running' },
        { agentId: 'builder@visual-team', name: 'builder', role: 'frontend', status: 'running' },
        { agentId: 'reviewer@visual-team', name: 'reviewer', role: 'reviewer', status: 'idle' },
      ],
    },
    tasks: [
      task('1', statuses[0], [], 'builder'),
      task('2', statuses[1], ['1'], 'reviewer'),
      task('3', statuses[2], ['1', '2']),
    ],
    messages: [{
      id: `message-${version}`,
      from: 'builder',
      to: 'reviewer',
      recipients: ['reviewer'],
      kind: 'direct',
      text: `Snapshot ${version} ready`,
      timestamp: `2026-08-08T00:00:0${version.slice(-1)}.000Z`,
    }],
  }
}

describe('AgentTeamsWorkbench', () => {
  beforeEach(() => {
    getWorkbenchMock.mockReset()
    getWorkbenchForSessionMock.mockReset()
    getRuntimeControlMock.mockReset()
    getRuntimeControlMock.mockResolvedValue({ control: null })
    useTeamStore.getState().clearTeam()
    useTabStore.setState({ tabs: [], activeTabId: null })
    useSettingsStore.setState({ locale: 'en' })
  })

  it('offers runtime controls on the current incarnation and removes them during replay', async () => {
    const snapshot = workbench('v1', ['in_progress', 'pending', 'pending'])
    snapshot.team.incarnationId = 'live-incarnation'
    snapshot.team.members = snapshot.team.members.map(member => ({ ...member, sessionId: `${member.name}-cli`, model: 'mock-model' }))
    getWorkbenchMock.mockResolvedValue(snapshot)
    getRuntimeControlMock.mockResolvedValue({ control: {
      schemaVersion: 1, teamName: 'visual-team', leadSessionId: 'lead-session', incarnationId: 'live-incarnation',
      revision: 5, epoch: 2, status: 'paused', updatedAt: 1, resumeEligibleCount: 1,
      members: [{ agentId: 'builder@visual-team', sessionId: 'builder-cli', planId: 'plan', memberId: 'builder', name: 'builder', status: 'paused' }],
    } })
    await act(async () => { await useTeamStore.getState().fetchWorkbench('visual-team') })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    expect(await screen.findByRole('button', { name: 'Resume team (1)' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
    expect(screen.queryByTestId('agent-teams-runtime-controls')).toBeNull()
  })

  it('does not expose active runtime controls for an archived team', () => {
    const snapshot = workbench('v1', ['completed', 'completed', 'completed'])
    snapshot.team.incarnationId = 'archive-incarnation'
    useTeamStore.setState({ workbenchesBySession: { 'lead-session': {
      teamName: 'visual-team', source: 'archive', snapshots: [snapshot], loading: false, error: null,
    } } })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)
    expect(screen.queryByTestId('agent-teams-runtime-controls')).toBeNull()
    expect(getRuntimeControlMock).not.toHaveBeenCalled()
  })

  it('keeps live controls simple, then supports seeking, speed, playback, and returning live', async () => {
    getWorkbenchMock
      .mockResolvedValueOnce(workbench('v1', ['completed', 'in_progress', 'pending']))
      .mockResolvedValueOnce(workbench('v2', ['completed', 'completed', 'in_progress']))
      .mockResolvedValueOnce(workbench('v3', ['completed', 'completed', 'completed']))

    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    render(<AgentTeamsWorkbench sessionId="lead-session" />)

    expect(screen.getByTestId('agent-teams-live-controls')).toBeTruthy()
    expect(screen.queryByTestId('agent-teams-replay-controls')).toBeNull()
    expect(screen.queryByRole('slider', { name: 'Replay timeline · click to seek' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^(Play|Pause|Replay)$/ })).toBeNull()
    expect(screen.getByTestId('agent-teams-communication-pane')).toBeTruthy()

    // A narrow pane wraps the controls onto their own row rather than forcing
    // a fixed-width header that scrolls sideways and squeezes button labels.
    const headerRow = screen.getByTestId('agent-teams-live-controls').parentElement!
    expect(headerRow.className).toContain('flex-wrap')
    const counters = headerRow.children[1] as HTMLElement
    expect(counters.className).toContain('flex-wrap')
    expect(counters.className).toContain('min-w-0')
    expect(headerRow.closest('section')!.className).toContain('min-w-0')
    expect(headerRow.className).not.toMatch(/\bmin-w-\[\d+px\]/)
    expect(headerRow.parentElement!.className).not.toContain('overflow-x-auto')

    fireEvent.click(screen.getByRole('button', { name: 'Review history' }))
    expect(screen.queryByTestId('agent-teams-live-controls')).toBeNull()
    expect(screen.getByTestId('agent-teams-replay-controls')).toBeTruthy()
    for (const name of [/^(Play|Pause|Replay)$/, 'Back to live']) {
      expect(screen.getByRole('button', { name }).className).toMatch(/(?=.*\bshrink-0\b)(?=.*\bwhitespace-nowrap\b)/)
    }

    const timeline = screen.getByRole('slider', { name: 'Replay timeline · click to seek' }) as HTMLInputElement
    expect(timeline.value).toBe('1000')
    fireEvent.change(timeline, { target: { value: '0' } })

    const quadrupleSpeed = screen.getByRole('button', { name: '4×' })
    fireEvent.click(quadrupleSpeed)
    expect(quadrupleSpeed.getAttribute('aria-pressed')).toBe('true')

    await act(async () => {
      await useTeamStore.getState().fetchWorkbench('visual-team')
    })
    expect(timeline.max).toBe('2000')
    expect(timeline.value).toBe('0')

    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Play' }))
      expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy()
      act(() => {
        vi.advanceTimersByTime(251)
      })
      fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    } finally {
      vi.useRealTimers()
    }

    fireEvent.click(screen.getByRole('button', { name: 'Back to live' }))
    expect(screen.getByTestId('agent-teams-live-controls')).toBeTruthy()
  })

  it('positions and plays replay snapshots by their real timestamps', async () => {
    vi.useFakeTimers()
    try {
      const first = workbench('v1', ['in_progress', 'pending', 'pending'])
      const middle = workbench('v2', ['completed', 'in_progress', 'pending'])
      const last = workbench('v3', ['completed', 'completed', 'completed'])
      first.generatedAt = '2026-08-08T00:00:00.000Z'
      middle.generatedAt = '2026-08-08T00:00:01.000Z'
      last.generatedAt = '2026-08-08T00:01:40.000Z'
      middle.messages = [...first.messages, ...middle.messages]
      last.messages = [...middle.messages, ...last.messages]
      getWorkbenchMock
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(middle)
        .mockResolvedValueOnce(last)

      await act(async () => {
        await useTeamStore.getState().fetchWorkbench('visual-team')
        await useTeamStore.getState().fetchWorkbench('visual-team')
        await useTeamStore.getState().fetchWorkbench('visual-team')
      })
      render(<AgentTeamsWorkbench sessionId="lead-session" />)
      fireEvent.click(screen.getByRole('button', { name: 'Review history' }))

      const timeline = screen.getByRole('slider', { name: 'Replay timeline · click to seek' }) as HTMLInputElement
      expect(timeline.max).toBe('100000')
      fireEvent.change(timeline, { target: { value: '1000' } })
      expect(screen.getByTestId('agent-teams-replay-progress').getAttribute('style')).toContain('width: 1%')
      expect(screen.getByTestId('agent-teams-replay-thumb').getAttribute('style')).toContain('left: 1%')

      fireEvent.change(timeline, { target: { value: '0' } })
      fireEvent.click(screen.getByRole('button', { name: 'Play' }))
      act(() => vi.advanceTimersByTime(1001))
      act(() => vi.advanceTimersByTime(98_000))
      act(() => vi.advanceTimersByTime(1001))
    } finally {
      vi.useRealTimers()
    }
  })

  it('finds unmounted messages while the communication panel is open', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
    const highlights = new Map<string, { ranges: Range[] }>()
    vi.stubGlobal('CSS', { highlights })
    vi.stubGlobal('Highlight', class {
      ranges: Range[] = []
      priority?: number
      add(range: Range) { this.ranges.push(range) }
    })
    try {
      const snapshot = workbench('v1', ['completed', 'in_progress', 'pending'])
      const start = Date.parse('2026-08-08T00:00:00.000Z')
      snapshot.messages = Array.from({ length: REVEAL_PAGE_SIZE + 10 }, (_, index) => ({
        id: `m-${index}`,
        from: 'builder',
        to: 'team-lead',
        recipients: ['team-lead'],
        kind: 'direct' as const,
        text: index === 0 ? 'Zebra migration rollout notes' : `Update ${index}`,
        timestamp: new Date(start + index * 1000).toISOString(),
      }))
      useTeamStore.setState({
        workbenchesBySession: {
          'lead-session': { teamName: 'visual-team', snapshots: [snapshot], loading: false, error: null },
        },
      })
      render(<>
        <AgentTeamsWorkbench sessionId="lead-session" />
        <FindInPageModal open onClose={() => {}} />
      </>)
      // Chat is open by default, but progressive reveal keeps the oldest page
      // unmounted until search pulls it in.
      expect(screen.queryByTestId('agent-teams-message-m-0')).toBeNull()

      fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'zebra migration' } })

      const counter = () => document.querySelector('[data-find-bar] span.font-mono')?.textContent
      const active = () => highlights.get('cc-find-active')?.ranges[0]?.startContainer.parentElement
      await waitFor(() => expect(counter()).toMatch(/^1 \/ \d+$/))

      // Messages follow the rest of the page, so wrapping back lands on the oldest one.
      fireEvent.click(screen.getByRole('button', { name: 'Previous match' }))
      expect(screen.getByTestId('agent-teams-message-m-0')).toBeTruthy()
      expect(active()?.closest('[data-find-row]')?.getAttribute('data-find-row')).toBe('m-0')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

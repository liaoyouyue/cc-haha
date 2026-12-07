import { fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useSettingsStore } from '../../stores/settingsStore'
import { useChatStore } from '../../stores/chatStore'
import type { TeamMember, TeamWorkbenchMessage, TeamWorkbenchSnapshot } from '../../types/team'
import { AgentTeamsCommunicationFeed } from './AgentTeamsCommunicationFeed'
import { AgentTeamsMemberSidebar } from './AgentTeamsMemberSidebar'

function message(overrides: Partial<TeamWorkbenchMessage> & { id: string }): TeamWorkbenchMessage {
  return {
    from: 'builder',
    to: 'reviewer',
    recipients: ['reviewer'],
    kind: 'direct',
    text: 'body',
    timestamp: '2026-08-08T07:42:16.666Z',
    ...overrides,
  }
}

const MEMBERS: TeamMember[] = [
  { agentId: 'lead@team-a', name: 'lead', role: 'orchestrator', status: 'running' },
  { agentId: 'builder@team-a', name: 'builder', role: 'server engineer', status: 'running' },
  { agentId: 'reviewer@team-a', name: 'reviewer', role: 'qa engineer', status: 'idle' },
]

function snapshot(messages: TeamWorkbenchMessage[]): TeamWorkbenchSnapshot {
  return {
    version: 'v1',
    generatedAt: '2026-08-08T08:00:00.000Z',
    team: { name: 'team-a', leadAgentId: 'lead@team-a', leadSessionId: 'lead-session', members: MEMBERS },
    tasks: [],
    messages,
  }
}

describe('Pachat-style group chat', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    useChatStore.setState({ sessions: {} })
  })

  it('draws a time separator when a message is over 5 minutes newer than the one before it', () => {
    render(<AgentTeamsCommunicationFeed snapshot={snapshot([
      // Oldest first: 07:40, then a 6-minute jump to 07:46 — a new time group.
      message({ id: 'early', text: 'first beat', timestamp: '2026-08-08T07:40:00.000Z' }),
      message({ id: 'late', text: 'next beat', timestamp: '2026-08-08T07:46:00.000Z' }),
    ])} />)

    // The list renders newest-first: late sits on top with no row above it,
    // and early starts an earlier beat, so early carries the divider.
    expect(screen.getByTestId('agent-teams-message-early-time-group')).toBeInTheDocument()
    expect(screen.queryByTestId('agent-teams-message-late-time-group')).toBeNull()
  })

  it('keeps one time group when messages land within 5 minutes of each other', () => {
    render(<AgentTeamsCommunicationFeed snapshot={snapshot([
      message({ id: 'a', text: 'within', timestamp: '2026-08-08T07:40:00.000Z' }),
      message({ id: 'b', text: 'the same beat', timestamp: '2026-08-08T07:43:00.000Z' }),
    ])} />)
    expect(screen.queryByTestId(/agent-teams-message-\w+-time-group/)).toBeNull()
  })

  it('inserts an @mention into the main composer when a sidebar member is clicked', () => {
    const queueComposerInsertion = vi.fn()
    useChatStore.setState({
      sessions: {},
      queueComposerInsertion,
    } as never)

    render(<AgentTeamsMemberSidebar
      snapshot={snapshot([])}
      onMemberSelect={(member) => queueComposerInsertion('session-1', { text: `@${member.name} ` })}
    />)

    const row = screen.getByTestId('agent-teams-sidebar-member-builder')
    fireEvent.click(within(row).getByText('builder'))

    expect(queueComposerInsertion).toHaveBeenCalledWith('session-1', { text: '@builder ' })
  })

  it('marks the user\'s own group messages with the own-side data attribute', () => {
    render(<AgentTeamsCommunicationFeed snapshot={snapshot([
      message({ id: 'from-user', from: 'user', to: '*', recipients: ['*'], kind: 'broadcast', text: 'mine' }),
      message({ id: 'from-agent', from: 'builder', to: 'lead', recipients: ['lead'], text: 'theirs' }),
    ])} />)

    expect(screen.getByTestId('agent-teams-message-from-user').getAttribute('data-message-own')).toBe('true')
    expect(screen.getByTestId('agent-teams-message-from-agent').getAttribute('data-message-own')).toBe('false')
  })
})

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useSettingsStore } from '../../stores/settingsStore'
import type { TeamMember, TeamWorkbenchSnapshot } from '../../types/team'
import { AgentTeamsCommunicationFeed } from './AgentTeamsCommunicationFeed'

const sendGroupMessage = vi.hoisted(() => vi.fn())
vi.mock('@/api/teams', () => ({
  teamsApi: { sendGroupMessage },
}))

const MEMBERS: TeamMember[] = [
  { agentId: 'lead@team-a', name: 'lead', role: 'orchestrator', status: 'running' },
  { agentId: 'builder@team-a', name: 'builder', role: 'server engineer', status: 'running' },
  { agentId: 'builder-2@team-a', name: 'builder-2', role: 'reviewer', status: 'idle' },
]

function snapshot(members: TeamMember[] = MEMBERS): TeamWorkbenchSnapshot {
  return {
    version: 'v1',
    generatedAt: '2026-08-08T08:00:00.000Z',
    team: { name: 'team-a', leadAgentId: 'lead@team-a', leadSessionId: 'lead-session', members },
    tasks: [],
    messages: [],
  }
}

function composer(): HTMLInputElement {
  return screen.getByPlaceholderText('Message the team, @ to address one member') as HTMLInputElement
}

describe('AgentTeamsCommunicationFeed composer', () => {
  beforeEach(() => {
    sendGroupMessage.mockReset()
    sendGroupMessage.mockResolvedValue({ ok: true })
    useSettingsStore.setState({ locale: 'en' })
  })

  it('sends one group message to the server when nobody is mentioned', async () => {
    render(<AgentTeamsCommunicationFeed snapshot={snapshot()} />)

    fireEvent.change(composer(), { target: { value: 'Wrap up and report' } })
    fireEvent.keyDown(composer(), { key: 'Enter' })

    await waitFor(() => expect(sendGroupMessage).toHaveBeenCalledTimes(1))
    expect(sendGroupMessage).toHaveBeenCalledWith('team-a', 'Wrap up and report', expect.any(String))
    await waitFor(() => expect(composer().value).toBe(''))
  })

  it('opens the @ picker, filters by typed name, and sends only to the picked member', async () => {
    render(<AgentTeamsCommunicationFeed snapshot={snapshot()} />)

    fireEvent.change(composer(), { target: { value: '@bui' } })
    const listbox = screen.getByRole('listbox', { name: 'Team members' })
    expect(within(listbox).getByText('builder')).toBeTruthy()
    expect(within(listbox).queryByText('lead')).toBeNull()

    fireEvent.keyDown(composer(), { key: 'Enter' })
    expect(composer().value).toBe('@builder ')

    fireEvent.change(composer(), { target: { value: '@builder please review' } })
    fireEvent.keyDown(composer(), { key: 'Enter' })

    await waitFor(() => expect(sendGroupMessage).toHaveBeenCalledTimes(1))
    expect(sendGroupMessage).toHaveBeenCalledWith('team-a', '@builder please review', expect.any(String))
  })

  it('prefers the longest matching mention so @builder-2 does not hit @builder', async () => {
    render(<AgentTeamsCommunicationFeed snapshot={snapshot()} />)

    fireEvent.change(composer(), { target: { value: '@builder-2 take task 3' } })
    fireEvent.keyDown(composer(), { key: 'Enter' })

    await waitFor(() => expect(sendGroupMessage).toHaveBeenCalledTimes(1))
    expect(sendGroupMessage).toHaveBeenCalledWith('team-a', '@builder-2 take task 3', expect.any(String))
  })

  it('keeps the draft and shows an error when delivery fails', async () => {
    sendGroupMessage.mockRejectedValue(new Error('mailbox unavailable'))
    render(<AgentTeamsCommunicationFeed snapshot={snapshot()} />)

    fireEvent.change(composer(), { target: { value: 'status?' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))

    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toBe('Could not deliver the message. Try again.')
    expect(composer().value).toBe('status?')
  })

  it('hides the composer for an archived team', () => {
    render(<AgentTeamsCommunicationFeed snapshot={{ ...snapshot(), deletedAt: '2026-08-09T00:00:00.000Z' }} />)
    expect(screen.queryByPlaceholderText('Message the team, @ to address one member')).toBeNull()
  })
})

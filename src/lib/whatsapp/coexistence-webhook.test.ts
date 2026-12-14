import { describe, expect, it } from 'vitest'
import { isCoexistenceField, parseMessageEchoes, summarizeCoexistenceEvent } from './coexistence-webhook'

describe('isCoexistenceField', () => {
  it('recognises the Coexistence webhook fields only', () => {
    for (const f of ['smb_message_echoes', 'smb_app_state_sync', 'history', 'account_update']) {
      expect(isCoexistenceField(f)).toBe(true)
    }
    for (const f of ['messages', 'message_template_status_update', '', null, 42]) {
      expect(isCoexistenceField(f)).toBe(false)
    }
  })
})

describe('parseMessageEchoes', () => {
  it('parses a phone-sent text echo', () => {
    const echoes = parseMessageEchoes({
      messaging_product: 'whatsapp',
      metadata: { display_phone_number: '15550000000', phone_number_id: 'PN' },
      message_echoes: [
        {
          from: '15550000000',
          to: '212600000001',
          id: 'wamid.ECHO1',
          timestamp: '1765713600',
          type: 'text',
          text: { body: 'Bonjour, depuis le téléphone' },
        },
      ],
    })
    expect(echoes).toHaveLength(1)
    expect(echoes[0]).toMatchObject({
      from: '15550000000',
      to: '212600000001',
      toUserId: null,
      id: 'wamid.ECHO1',
      type: 'text',
    })
    expect((echoes[0].raw.text as { body: string }).body).toBe('Bonjour, depuis le téléphone')
  })

  it('keeps a username-only recipient (BSUID) and drops malformed entries', () => {
    const echoes = parseMessageEchoes({
      message_echoes: [
        { from: '1', to_user_id: 'MA.abc123', id: 'wamid.2', timestamp: '1', type: 'image', image: { id: 'm1' } },
        { from: '1', to: '2', timestamp: '1', type: 'text' }, // no id
        { from: '1', to: '2', id: 'wamid.3', type: 'text' }, // no timestamp
        { from: '1', to: '2', id: 'wamid.4', timestamp: '1' }, // no type
        null,
        'junk',
      ],
    })
    expect(echoes).toHaveLength(1)
    expect(echoes[0]).toMatchObject({ to: null, toUserId: 'MA.abc123', id: 'wamid.2', type: 'image' })
  })

  it('returns [] for anything that is not an echo payload', () => {
    expect(parseMessageEchoes(null)).toEqual([])
    expect(parseMessageEchoes({})).toEqual([])
    expect(parseMessageEchoes({ message_echoes: 'x' })).toEqual([])
  })
})

describe('summarizeCoexistenceEvent', () => {
  it('summarises without echoing message content', () => {
    expect(summarizeCoexistenceEvent('account_update', { event: 'PARTNER_REMOVED' })).toBe(
      'account_update event=PARTNER_REMOVED',
    )
    expect(
      summarizeCoexistenceEvent('history', {
        history: [{ metadata: { phase: 0, chunk_order: 1, progress: 50 }, threads: [{ messages: [{ text: 'secret' }] }] }],
      }),
    ).toBe('history chunks=1 phase=0 progress=50')
    expect(summarizeCoexistenceEvent('smb_app_state_sync', { state_sync: [{}, {}] })).toBe('smb_app_state_sync items=2')
  })
})

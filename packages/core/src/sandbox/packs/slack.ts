import type { VendorPack } from './types.js'

// Slack's Web API: posting, updating and deleting messages, reading a channel's history and
// threads, and looking up users and channels, the calls the n8n Slack node (2.x) makes in common
// use. Shapes from Slack's public method reference, https://api.slack.com/methods (for example
// https://api.slack.com/methods/chat.postMessage). Every answer carries `ok: true`, which the node
// checks, and an empty `response_metadata.next_cursor`, so a paged read stops after one page.
// The ids are made up, in Slack's formats.

const CHANNEL = 'C0NEATSTUB1'
const USER = 'U0NEATSTUB1'
const TS = '1700000000.000100'
const MESSAGE = { type: 'message', user: USER, text: 'NEAT stand-in message', ts: TS, team: 'T0NEATSTUB1' }
const DONE = { next_cursor: '' }
const USER_OBJECT = {
  id: USER,
  team_id: 'T0NEATSTUB1',
  name: 'neat-stand-in',
  deleted: false,
  real_name: 'NEAT Stand-in',
  tz: 'Etc/UTC',
  is_admin: false,
  is_bot: false,
  profile: { real_name: 'NEAT Stand-in', display_name: 'neat-stand-in', email: 'stand-in@example.com' },
}
const CHANNEL_OBJECT = {
  id: CHANNEL,
  name: 'general',
  is_channel: true,
  is_private: false,
  is_archived: false,
  is_member: true,
  created: 1700000000,
  topic: { value: '', creator: '', last_set: 0 },
  purpose: { value: '', creator: '', last_set: 0 },
  num_members: 2,
}

const api = (method: 'GET' | 'POST', name: string, body: Record<string, unknown>) => ({
  host: 'slack.com',
  method,
  path: `/api/${name}`,
  status: 200,
  body: { ok: true, ...body },
})

export const SLACK_PACK: VendorPack = {
  name: 'slack',
  vendor: 'Slack',
  version: 1,
  nodes: ['n8n-nodes-base.slack'],
  fixtures: [
    api('POST', 'chat.postMessage', { channel: CHANNEL, ts: TS, message: MESSAGE }),
    api('POST', 'chat.postEphemeral', { message_ts: TS }),
    api('POST', 'chat.update', { channel: CHANNEL, ts: TS, text: MESSAGE.text, message: MESSAGE }),
    api('POST', 'chat.delete', { channel: CHANNEL, ts: TS }),
    api('GET', 'chat.getPermalink', { channel: CHANNEL, permalink: `https://example.slack.com/archives/${CHANNEL}/p1700000000000100` }),
    api('GET', 'conversations.history', { messages: [MESSAGE], has_more: false, pin_count: 0, response_metadata: DONE }),
    api('GET', 'conversations.replies', { messages: [MESSAGE], has_more: false, response_metadata: DONE }),
    api('GET', 'conversations.list', { channels: [CHANNEL_OBJECT], response_metadata: DONE }),
    api('POST', 'conversations.info', { channel: CHANNEL_OBJECT }),
    api('GET', 'users.info', { user: USER_OBJECT }),
    api('GET', 'users.list', { members: [USER_OBJECT], cache_ts: 1700000000, response_metadata: DONE }),
    api('GET', 'users.lookupByEmail', { user: USER_OBJECT }),
    api('POST', 'reactions.add', {}),
  ],
}

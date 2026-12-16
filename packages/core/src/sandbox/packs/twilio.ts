import type { VendorPack } from './types.js'

// Twilio's Programmable Messaging and Voice: sending a message and making a call, the two
// operations of the n8n Twilio node. Shapes from Twilio's public reference:
//   https://www.twilio.com/docs/messaging/api/message-resource#create-a-message-resource
//   https://www.twilio.com/docs/voice/api/call-resource#create-a-call-resource
// Made-up SIDs in Twilio's formats, and Twilio's documented test numbers.

const ACCOUNT = 'AC00000000000000000000000000000000'
const MESSAGE = {
  account_sid: ACCOUNT,
  api_version: '2010-04-01',
  body: 'NEAT stand-in message',
  date_created: 'Tue, 14 Nov 2023 22:13:20 +0000',
  date_sent: null,
  date_updated: 'Tue, 14 Nov 2023 22:13:20 +0000',
  direction: 'outbound-api',
  error_code: null,
  error_message: null,
  from: '+15005550006',
  messaging_service_sid: null,
  num_media: '0',
  num_segments: '1',
  price: null,
  price_unit: 'USD',
  sid: 'SM00000000000000000000000000000000',
  status: 'queued',
  subresource_uris: { media: `/2010-04-01/Accounts/${ACCOUNT}/Messages/SM00000000000000000000000000000000/Media.json` },
  to: '+15005550010',
  uri: `/2010-04-01/Accounts/${ACCOUNT}/Messages/SM00000000000000000000000000000000.json`,
}
const CALL = {
  account_sid: ACCOUNT,
  answered_by: null,
  api_version: '2010-04-01',
  caller_name: null,
  date_created: 'Tue, 14 Nov 2023 22:13:20 +0000',
  date_updated: 'Tue, 14 Nov 2023 22:13:20 +0000',
  direction: 'outbound-api',
  duration: null,
  end_time: null,
  from: '+15005550006',
  parent_call_sid: null,
  price: null,
  price_unit: 'USD',
  sid: 'CA00000000000000000000000000000000',
  start_time: null,
  status: 'queued',
  to: '+15005550010',
  uri: `/2010-04-01/Accounts/${ACCOUNT}/Calls/CA00000000000000000000000000000000.json`,
}

export const TWILIO_PACK: VendorPack = {
  name: 'twilio',
  vendor: 'Twilio',
  version: 1,
  nodes: ['n8n-nodes-base.twilio'],
  fixtures: [
    { host: 'api.twilio.com', method: 'POST', path: '/2010-04-01/Accounts/{AccountSid}/Messages.json', status: 201, body: MESSAGE },
    { host: 'api.twilio.com', method: 'POST', path: '/2010-04-01/Accounts/{AccountSid}/Calls.json', status: 201, body: CALL },
  ],
}

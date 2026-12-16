import type { VendorPack } from './types.js'

// Google's shared hosts: the OAuth 2.0 token endpoint and the Drive files calls the Sheets node
// makes. Shapes from Google's public references:
//   https://developers.google.com/identity/protocols/oauth2/service-account#httprest
//   https://developers.google.com/identity/protocols/oauth2/web-server#offline
//   https://developers.google.com/drive/api/reference/rest/v3/files
// The token answers one JWT-bearer exchange (a service account) and one refresh-token exchange
// (an OAuth2 credential after a 401) alike, since both POST the same path.

const STAND_IN_FILE = {
  kind: 'drive#file',
  id: '1NeatStandInSpreadsheetId0000000000000000000',
  name: 'NEAT stand-in spreadsheet',
  mimeType: 'application/vnd.google-apps.spreadsheet',
}

export const GOOGLE_PACK: VendorPack = {
  name: 'google',
  vendor: 'Google',
  version: 1,
  nodes: ['n8n-nodes-base.googleSheets'],
  fixtures: [
    {
      host: 'oauth2.googleapis.com',
      method: 'POST',
      path: '/token',
      status: 200,
      body: {
        access_token: 'neat-stand-in-access-token',
        expires_in: 3599,
        scope: 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file',
        token_type: 'Bearer',
      },
    },
    {
      host: 'www.googleapis.com',
      method: 'GET',
      path: '/drive/v3/files',
      status: 200,
      body: { kind: 'drive#fileList', incompleteSearch: false, files: [STAND_IN_FILE] },
    },
    { host: 'www.googleapis.com', method: 'GET', path: '/drive/v3/files/{fileId}', status: 200, body: STAND_IN_FILE },
    // files.delete answers 204 with an empty body.
    { host: 'www.googleapis.com', method: 'DELETE', path: '/drive/v3/files/{fileId}', status: 204, body: '' },
  ],
}

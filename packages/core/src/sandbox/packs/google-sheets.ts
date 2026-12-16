import type { VendorPack } from './types.js'

// Google Sheets API v4: reading and appending rows, the calls the n8n Google Sheets node (4.x)
// makes in common use. Shapes from Google's public reference:
//   https://developers.google.com/sheets/api/reference/rest/v4/spreadsheets/get
//   https://developers.google.com/sheets/api/reference/rest/v4/spreadsheets.values/get
//   https://developers.google.com/sheets/api/reference/rest/v4/spreadsheets.values/append
//   https://developers.google.com/sheets/api/reference/rest/v4/spreadsheets.values/batchUpdate
//   https://developers.google.com/sheets/api/reference/rest/v4/spreadsheets/batchUpdate
//
// The spreadsheet holds one sheet, `Sheet1` with id 0, the first sheet of a new spreadsheet and
// what n8n's editor picks by default. A workflow naming another sheet gets "not found" from the
// node, which reads as unknown, never as a fail (sandbox-qa.md section 10). The rows are made up.
// n8n sends the range as one path segment (`Sheet1!A:Z`, `Sheet1!A:Z:append`), so `{range}` answers
// it, and the method tells a read, an append and an update apart.

const ID = '1NeatStandInSpreadsheetId0000000000000000000'
const VALUES = [
  ['id', 'name', 'email', 'status'],
  ['1', 'Ada Example', 'ada@example.com', 'active'],
  ['2', 'Grace Example', 'grace@example.com', 'active'],
]
const UPDATE = { spreadsheetId: ID, updatedRange: 'Sheet1!A4:D4', updatedRows: 1, updatedColumns: 4, updatedCells: 4 }

export const GOOGLE_SHEETS_PACK: VendorPack = {
  name: 'google-sheets',
  vendor: 'Google Sheets',
  version: 1,
  nodes: ['n8n-nodes-base.googleSheets'],
  fixtures: [
    {
      host: 'sheets.googleapis.com',
      method: 'GET',
      path: '/v4/spreadsheets/{spreadsheetId}',
      status: 200,
      body: {
        spreadsheetId: ID,
        properties: { title: 'NEAT stand-in spreadsheet', locale: 'en_US', autoRecalc: 'ON_CHANGE', timeZone: 'Etc/GMT' },
        sheets: [{ properties: { sheetId: 0, title: 'Sheet1', index: 0, sheetType: 'GRID', gridProperties: { rowCount: 1000, columnCount: 26 } } }],
        spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${ID}/edit`,
      },
    },
    {
      host: 'sheets.googleapis.com',
      method: 'GET',
      path: '/v4/spreadsheets/{spreadsheetId}/values/{range}',
      status: 200,
      body: { range: 'Sheet1!A1:Z1000', majorDimension: 'ROWS', values: VALUES },
    },
    {
      host: 'sheets.googleapis.com',
      method: 'POST',
      path: '/v4/spreadsheets/{spreadsheetId}/values/{range}',
      status: 200,
      body: { spreadsheetId: ID, tableRange: 'Sheet1!A1:D3', updates: UPDATE },
    },
    {
      host: 'sheets.googleapis.com',
      method: 'PUT',
      path: '/v4/spreadsheets/{spreadsheetId}/values/{range}',
      status: 200,
      body: UPDATE,
    },
    {
      host: 'sheets.googleapis.com',
      method: 'POST',
      path: '/v4/spreadsheets/{spreadsheetId}/values:batchUpdate',
      status: 200,
      body: { spreadsheetId: ID, totalUpdatedRows: 1, totalUpdatedColumns: 4, totalUpdatedCells: 4, totalUpdatedSheets: 1, responses: [UPDATE] },
    },
    {
      host: 'sheets.googleapis.com',
      method: 'POST',
      path: '/v4/spreadsheets/{spreadsheetId}/values:batchGet',
      status: 200,
      body: { spreadsheetId: ID, valueRanges: [{ range: 'Sheet1!A1:Z1000', majorDimension: 'ROWS', values: VALUES }] },
    },
    {
      host: 'sheets.googleapis.com',
      method: 'POST',
      path: '/v4/spreadsheets/{spreadsheetIdBatchUpdate}',
      status: 200,
      body: { spreadsheetId: ID, replies: [{}] },
    },
  ],
}

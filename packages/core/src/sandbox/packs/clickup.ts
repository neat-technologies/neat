import type { VendorPack } from './types.js'

// ClickUp's API v2: tasks, task comments and the workspace lookups, the calls the n8n ClickUp
// node (1.x) makes in common use. Shapes from ClickUp's public reference,
// https://developer.clickup.com/reference (Create Task, Get Task, Update Task, Get Tasks,
// Create Task Comment, Get Task Comments, Get Authorized Workspaces, Get Spaces). Made-up ids.
//
// Get Tasks answers an empty page. The node reads every list of tasks page by page until a page
// comes back empty, whatever its limit, and a fixed answer can't change with the page asked for,
// so a non-empty page would never end the loop.

const TASK = {
  id: '86neatstub',
  custom_id: null,
  name: 'NEAT stand-in task',
  text_content: '',
  description: '',
  status: { status: 'to do', color: '#d3d3d3', type: 'open', orderindex: 0 },
  orderindex: '1.00000000000000000000000000000000',
  date_created: '1700000000000',
  date_updated: '1700000000000',
  date_closed: null,
  archived: false,
  creator: { id: 1, username: 'neat-stand-in', color: '#7b68ee', email: 'stand-in@example.com' },
  assignees: [],
  watchers: [],
  checklists: [],
  tags: [],
  parent: null,
  priority: null,
  due_date: null,
  start_date: null,
  time_estimate: null,
  custom_fields: [],
  list: { id: '901', name: 'NEAT stand-in list', access: true },
  folder: { id: '456', name: 'hidden', hidden: true, access: true },
  space: { id: '789' },
  url: 'https://app.clickup.com/t/86neatstub',
}
const COMMENT = {
  id: '90000000001',
  comment: [{ text: 'NEAT stand-in comment' }],
  comment_text: 'NEAT stand-in comment',
  user: TASK.creator,
  resolved: false,
  assignee: null,
  reactions: [],
  date: '1700000000000',
}
const at = (method: string, path: string, body: unknown) => ({ host: 'api.clickup.com', method, path, status: 200, body })

export const CLICKUP_PACK: VendorPack = {
  name: 'clickup',
  vendor: 'ClickUp',
  version: 1,
  nodes: ['n8n-nodes-base.clickUp'],
  fixtures: [
    at('POST', '/api/v2/list/{list_id}/task', TASK),
    at('GET', '/api/v2/list/{list_id}/task', { tasks: [], last_page: true }),
    at('GET', '/api/v2/task/{task_id}', TASK),
    at('PUT', '/api/v2/task/{task_id}', TASK),
    at('DELETE', '/api/v2/task/{task_id}', {}),
    at('POST', '/api/v2/task/{task_id}/comment', { id: 90000000001, hist_id: '26508', date: 1700000000000 }),
    at('GET', '/api/v2/task/{task_id}/comment', { comments: [COMMENT] }),
    at('GET', '/api/v2/team', { teams: [{ id: '1', name: 'NEAT stand-in workspace', color: '#7b68ee', avatar: null, members: [] }] }),
    at('GET', '/api/v2/team/{team_id}/space', { spaces: [{ id: '789', name: 'NEAT stand-in space', private: false, statuses: [], multiple_assignees: true, features: {} }] }),
  ],
}

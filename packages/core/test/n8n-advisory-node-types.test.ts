import { describe, expect, it } from 'vitest'
import { N8N_ADVISORY_NODE_TYPES, coversStep, n8nAdvisoryNodes } from '../src/extract/n8n/advisory-node-types.js'

// The curated map from n8n advisories to node types (security-card.md §2f, ADR-293
// decision 10). The whole map is pinned, so a change to it is a change someone reads.

describe('the n8n advisory node map', () => {
  it('holds exactly these advisories and node types', () => {
    const lines = Object.entries(N8N_ADVISORY_NODE_TYPES)
      .map(([id, e]) => {
        const types = e.types.map((t) => t.replace('n8n-nodes-base.', 'b.').replace('@n8n/n8n-nodes-langchain.', 'lc.') + (e.typeVersions?.[t] ? `@${e.typeVersions[t]!.join('+')}` : ''))
        return `${id} ${types.join(' ')}`
      })
      .sort()
    expect(lines).toMatchInlineSnapshot(`
      [
        "GHSA-2p9h-rqjw-gm92 b.formTrigger lc.chatTrigger b.webhook lc.chat lc.chatTool",
        "GHSA-2vx9-7wpg-88jq b.executeWorkflow",
        "GHSA-2x35-3fw4-9jr4 b.emailSend b.emailSendTool",
        "GHSA-2xcx-75h9-vr9h b.httpRequest b.httpRequestTool",
        "GHSA-34ff-336r-5q23 lc.lmChatOpenAi",
        "GHSA-365g-vjw2-grx8 b.executeCommand b.executeCommandTool",
        "GHSA-38c7-23hj-2wgq b.zendeskTrigger",
        "GHSA-3c7f-5hgj-h279 lc.chatTrigger",
        "GHSA-42h7-m79w-wvg5 lc.chatTrigger",
        "GHSA-44v6-jhgm-p3m4 b.code",
        "GHSA-57g9-58c2-xjg3 b.git b.gitTool",
        "GHSA-58jc-rcg5-95f3 b.respondToWebhook",
        "GHSA-58qr-rcgv-642v b.merge",
        "GHSA-5m98-cgcr-xx3q b.githubTrigger",
        "GHSA-5xp3-2w67-427v b.git b.gitTool",
        "GHSA-62r4-hw23-cc8v b.code",
        "GHSA-652q-gvq3-74qv b.snowflake b.snowflakeTool",
        "GHSA-6qc9-mqvw-jg7x b.httpRequest b.httpRequestTool",
        "GHSA-75g8-rv7v-32f7 b.form b.formTrigger",
        "GHSA-8398-gmmx-564h b.code",
        "GHSA-89gh-3pgc-v5h2 lc.lmChatOpenAi lc.lmChatAnthropic lc.lmChatLemonade lc.lmLemonade",
        "GHSA-98c2-4cr3-4jc3 b.dataTable b.dataTableTool",
        "GHSA-9c38-2mcm-q7f7 b.merge",
        "GHSA-9g95-qf3f-ggrw b.git b.gitTool",
        "GHSA-9pq8-m8gp-4p53 b.code",
        "GHSA-c37g-w77q-m4vp b.postgres@1 b.timescaleDb b.timescaleDbTool",
        "GHSA-c8xv-5998-g76h b.httpRequest b.httpRequestTool",
        "GHSA-f2cp-m7mv-8jpv b.elasticsearch b.elasticsearchTool b.elasticSecurity b.elasticSecurityTool",
        "GHSA-f3f2-mcxc-pwjx b.mySql b.mySqlTool b.postgres b.postgresTool b.microsoftSql b.microsoftSqlTool",
        "GHSA-f77h-j2v7-g6mw lc.chatTrigger",
        "GHSA-fvfv-ppw4-7h2w lc.guardrails",
        "GHSA-g3r5-9h93-4j2c b.git b.gitTool",
        "GHSA-gf29-4f56-r2jf b.git b.gitTool",
        "GHSA-ggjm-f3g4-rwmm b.readWriteFile",
        "GHSA-gq66-9cw5-j5jm b.graphql b.graphqlTool",
        "GHSA-h86q-fx34-gfjr b.facebookTrigger b.facebookLeadAdsTrigger b.whatsAppTrigger b.microsoftTeamsTrigger",
        "GHSA-hfmv-hhh3-43f2 b.formTrigger",
        "GHSA-hp3c-vfpm-q4f7 b.snowflake b.snowflakeTool b.mySql@1",
        "GHSA-hqr4-h3xv-9m3r b.xml",
        "GHSA-hv53-3329-vmrm b.merge",
        "GHSA-hwmj-qg4v-cvg9 b.mySql@1",
        "GHSA-j4p8-h8mh-rh8q b.code",
        "GHSA-j535-v25q-vx3q b.git b.gitTool",
        "GHSA-jf52-3f2h-h9j5 b.stripeTrigger",
        "GHSA-jh8h-6c9q-7gmw lc.chatTrigger",
        "GHSA-jpq7-226w-6cxx b.mongoDb b.mongoDbTool",
        "GHSA-jqpw-qww5-cj4c b.compression b.compressionTool",
        "GHSA-jqwr-vx3p-r266 b.postgresTrigger",
        "GHSA-jvc7-762p-3743 lc.microsoftAgent365Trigger b.stripeTrigger",
        "GHSA-jwm3-qcfw-c5pp b.code",
        "GHSA-m82q-59gv-mcr9 b.ssh",
        "GHSA-mmgg-m5j7-f83h b.code",
        "GHSA-mp4j-h6gh-f6mp b.seaTable b.seaTableTool",
        "GHSA-mqpr-49jj-32rc b.githubTrigger",
        "GHSA-mvh4-2cm2-6hpg lc.chatTrigger",
        "GHSA-mxrg-77hm-89hv b.xml b.gSuiteAdmin b.gSuiteAdminTool",
        "GHSA-q3j5-8vrg-4p9q b.httpRequest b.httpRequestTool",
        "GHSA-q4fm-pjq6-m63g b.formTrigger",
        "GHSA-qgpw-8g46-w95v b.git b.gitTool",
        "GHSA-r6jc-mpqw-m755 b.oracleDatabase b.oracleDatabaseTool",
        "GHSA-rcv6-pvrj-4xcg b.git b.gitTool",
        "GHSA-rm2v-h48j-895m b.securityScorecard b.securityScorecardTool",
        "GHSA-v2x8-97xq-8xrr lc.chatTrigger",
        "GHSA-v733-mwr6-fgcm b.respondToWebhook",
        "GHSA-vhf8-cg2h-cg3p lc.mcpClient",
        "GHSA-w673-8fjw-457c b.form b.formTrigger",
        "GHSA-w83q-mcmx-mh42 b.ldap b.ldapTool",
        "GHSA-w96v-gf22-crwp b.webhook",
        "GHSA-wpqc-h9wp-chmq b.git b.gitTool",
        "GHSA-wrwr-h859-xh2r b.xml",
        "GHSA-wxx7-mcgf-j869 b.merge",
        "GHSA-x2mw-7j39-93xq b.readWriteFile",
        "GHSA-x6p3-m6h9-fx7r b.microsoftSql b.microsoftSqlTool",
        "GHSA-xgp7-7qjq-vg47 b.git b.gitTool",
        "GHSA-xmc9-4f2h-jf9c b.editImage",
        "GHSA-xwx6-jjhv-84p8 b.set",
      ]
    `)
  })

  it('spells every node type as an export does, once, with a quote and a version only for a type it lists', () => {
    for (const [id, e] of Object.entries(N8N_ADVISORY_NODE_TYPES)) {
      expect(id).toMatch(/^GHSA(-[2-9cfghjmpqrvwx]{4}){3}$/)
      expect(e.types.length, id).toBeGreaterThan(0)
      expect(new Set(e.types).size, id).toBe(e.types.length)
      for (const t of e.types) expect(t, id).toMatch(/^(n8n-nodes-base|@n8n\/n8n-nodes-langchain)\.[a-z][A-Za-z0-9]*$/)
      expect(e.says.trim().length, id).toBeGreaterThan(20)
      for (const [t, versions] of Object.entries(e.typeVersions ?? {})) {
        expect(e.types, id).toContain(t)
        expect(versions.length, id).toBeGreaterThan(0)
      }
    }
  })

  it('leaves out platform flaws, a node named only in a workaround, "several" nodes, and withdrawn duplicates', () => {
    for (const id of [
      'GHSA-v98v-ff95-f3cp', // the expression engine
      'GHSA-v4pr-fm98-w9pg', // webhook request handling
      'GHSA-v364-rw7m-3263', // the Git node only as something to turn off
      'GHSA-gfvg-qv54-r4pc',
      'GHSA-jjpj-p2wh-qf23', // the JavaScript task runner
      'GHSA-49mx-fj45-q3p6',
      'GHSA-q5f4-99jv-pgg5', // the webhook XML parser, chained to the Git node
      'GHSA-cj9h-qx8g-pq2g', // the credential check
      'GHSA-q5xf-xhwf-cwqf', // the OAuth consent flow
      'GHSA-64xh-79j6-r5v8', // "Several AI/LLM nodes"
      'GHSA-725q-c4vp-q4cg', // withdrawn duplicate of GHSA-g3r5-9h93-4j2c
      'GHSA-2qp2-6frj-p9pq', // withdrawn duplicate of GHSA-hwmj-qg4v-cvg9
    ]) {
      expect(n8nAdvisoryNodes([id]), id).toEqual([])
    }
  })

  it('looks up every id it is given, and nothing that is only a property of the object', () => {
    expect(n8nAdvisoryNodes(['CVE-2099-0001', 'GHSA-g3r5-9h93-4j2c'])).toEqual([N8N_ADVISORY_NODE_TYPES['GHSA-g3r5-9h93-4j2c']])
    expect(n8nAdvisoryNodes(['constructor', 'toString', '__proto__'])).toEqual([])
  })

  it('covers a step by its exact type, and by version only where the advisory names one', () => {
    const mysqlV1 = N8N_ADVISORY_NODE_TYPES['GHSA-hwmj-qg4v-cvg9']!
    expect(coversStep(mysqlV1, 'n8n-nodes-base.mySql', 1)).toBe(true)
    expect(coversStep(mysqlV1, 'n8n-nodes-base.mySql', 2.4)).toBe(false)
    expect(coversStep(mysqlV1, 'n8n-nodes-base.mySql', undefined)).toBe(false)
    const git = N8N_ADVISORY_NODE_TYPES['GHSA-g3r5-9h93-4j2c']!
    expect(coversStep(git, 'n8n-nodes-base.git', 1.1)).toBe(true)
    expect(coversStep(git, 'n8n-nodes-base.gitTool', 1.1)).toBe(true)
    expect(coversStep(git, 'n8n-nodes-base.github', 1)).toBe(false)
    expect(coversStep(git, 'acme-nodes.git', 1)).toBe(false)
    // One entry can limit one type and not another.
    const both = N8N_ADVISORY_NODE_TYPES['GHSA-hp3c-vfpm-q4f7']!
    expect(coversStep(both, 'n8n-nodes-base.snowflake', 1)).toBe(true)
    expect(coversStep(both, 'n8n-nodes-base.mySql', 2)).toBe(false)
  })
})

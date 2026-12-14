import { describe, expect, it } from 'vitest'
import { redactPhoneNumbers, redactSecretValues } from '../src/credential-scrub.js'

// redactPhoneNumbers is the last step of the record scrub a connector runs on a
// value before it stores it (ADR-295, #1913): credentials, then emails, then
// phone numbers. The numbers below are drawn from the ranges set aside for
// fiction and documentation (555-01xx in the NANP, Ofcom's 07700 900xxx and
// 020 7946 0xxx), so none is anyone's real line.

describe('redactPhoneNumbers: numbers it replaces', () => {
  const cases: Array<[string, string, string]> = [
    // International, E.164 and spaced.
    ['E.164 bare', 'call +14155550123 now', 'call [phone] now'],
    ['E.164 UK', '+442079460958', '[phone]'],
    ['international spaced', 'office: +44 20 7946 0958', 'office: [phone]'],
    ['international hyphenated', '+1-415-555-0123', '[phone]'],
    ['international dotted', '+1.415.555.0123', '[phone]'],
    ['international with bracketed area code', '+1 (415) 555-0123', '[phone]'],
    ['international with (0) trunk', '+44 (0)20 7946 0958', '[phone]'],
    ['international, bracket glued', '+1(415)555-0123', '[phone]'],
    ['German international', '+49 30 1234567', '[phone]'],
    ['French international', '+33 1 23 45 67 89', '[phone]'],
    ['Indian mobile', '+91 98765 43210', '[phone]'],
    ['Australian mobile', '+61 412 345 678', '[phone]'],
    ['short-numbered territory', '+683 4002', '[phone]'],
    ['tel URI', '<a href="tel:+14155550123">', '<a href="tel:[phone]">'],
    // National formats.
    ['NANP bracketed', 'Phone (415) 555-0123', 'Phone [phone]'],
    ['NANP bracketed, no space', '(415)555-0123', '[phone]'],
    ['NANP hyphenated', '415-555-0123', '[phone]'],
    ['NANP dotted', '415.555.0123', '[phone]'],
    ['NANP spaced', '415 555 0123', '[phone]'],
    ['NANP with trunk 1', '1-800-555-0199', '[phone]'],
    ['NANP spaced with trunk 1', '1 800 555 0199', '[phone]'],
    ['NANP local seven digits', 'dial 555-0123', 'dial [phone]'],
    ['UK London', '020 7946 0958', '[phone]'],
    ['UK mobile', 'mob 07700 900123', 'mob [phone]'],
    ['UK bracketed', '(020) 7946 0958', '[phone]'],
    ['French national', '01 23 45 67 89', '[phone]'],
    ['French dotted', '01.23.45.67.89', '[phone]'],
    ['German national', '030 1234567', '[phone]'],
    ['German hyphenated', '030-12345678', '[phone]'],
    ['00 exit code', '0044 20 7946 0958', '[phone]'],
    // Extensions go with the number.
    ['extension x', '415-555-0123 x204', '[phone]'],
    ['extension glued x', '415-555-0123x204', '[phone]'],
    ['extension ext.', '(415) 555-0123 ext. 12', '[phone]'],
    ['extension ext', '+44 20 7946 0958 ext 3', '[phone]'],
    ['extension word', '415-555-0123 extension 7', '[phone]'],
    // Where it sits in text.
    ['in a sentence with punctuation', 'Reach me at 415-555-0123, or later.', 'Reach me at [phone], or later.'],
    ['end of sentence', 'My number is +1 415 555 0123.', 'My number is [phone].'],
    ['quoted JSON value', '{"phone":"+1 415-555-0123"}', '{"phone":"[phone]"}'],
    ['after an equals sign', 'phone=415-555-0123&x=1', 'phone=[phone]&x=1'],
    ['after a colon with no space', 'mobile:07700 900123', 'mobile:[phone]'],
    ['in brackets', 'Bob (415-555-0123)', 'Bob ([phone])'],
    ['two numbers', '+1 415 555 0123 / 020 7946 0958', '[phone] / [phone]'],
    ['newline separated', 'a\n415-555-0123\nb', 'a\n[phone]\nb'],
    // Separators beyond ASCII, and wider ones (#1929 review).
    ['no-break space before the last group', '+1 415 555\u00A00123', '[phone]'],
    ['no-break spaces in a UK number', '+44\u00A020\u00A07946\u00A00958', '[phone]'],
    ['two ASCII spaces', '+44 20 7946  0958', '[phone]'],
    ['no-break space after the bracket', '(415)\u00A0555-0123', '[phone]'],
    ['French with no-break spaces', '01\u00A023\u00A045\u00A067\u00A089', '[phone]'],
    ['French with narrow no-break spaces', '06\u202F12\u202F34\u202F56\u202F78', '[phone]'],
    ['thin spaces', '020\u20097946\u20090958', '[phone]'],
    ['figure spaces', '020\u20077946\u20070958', '[phone]'],
    ['non-breaking hyphens', '415\u2011555\u20110123', '[phone]'],
    ['en dashes', '415\u2013555\u20130123', '[phone]'],
    ['minus signs', '415\u2212555\u22120123', '[phone]'],
    ['spaced hyphens', '415 - 555 - 0123', '[phone]'],
    ['two numbers joined by a spaced hyphen', '415-555-0123 - 020 7946 0958', '[phone] - [phone]'],
    ['two numbers joined by two spaces', '+1 415 555 0123  020 7946 0958', '[phone]  [phone]'],
    ['mixed NANP', '415 555-0123', '[phone]'],
    ['mixed NANP with trunk 1', '1 415 555-0123', '[phone]'],
    ['German slash', '030/1234567', '[phone]'],
    ['German slash, international', '+49 30/1234567', '[phone]'],
    ['German mobile slash', 'Handy: 0171/1234567', 'Handy: [phone]'],
    // Redacted on purpose: a dotted figure of three or more groups can be a
    // 9-digit number, and a missed number costs more than a lost amount.
    ['dotted thousands', 'amount: 12.345.678', 'amount: [phone]'],
    // Redacted on purpose, pinned: postal codes shaped like a national number.
    ['ZIP+4 with a leading 0', '02134-5678', '[phone]'],
    ['Japanese postal code', '100-0001', '[phone]'],
    // #1929 re-review: a slash elsewhere in the text doesn't join the run (N1).
    ['after 24/7', 'Open 24/7 415-555-0123', 'Open 24/7 [phone]'],
    ['after a slashed date', '01/15/2024 415-555-0123', '01/15/2024 [phone]'],
    ['before 24/7', '+1 415 555 0123 24/7', '[phone] 24/7'],
    ['before a fraction', '020 7946 0958 1/2', '[phone] 1/2'],
    ['Swiss slash', '+41 44/123 45 67', '[phone]'],
    // Bracketed pieces of a wide-separated run are judged too (N2).
    ['two bracketed numbers, two spaces', '(415) 555-0123  (650) 555-0199', '[phone]  [phone]'],
    ['a zip, two spaces, a bracketed number', '94105  (415) 555-0123', '94105  [phone]'],
    ['a bracketed number, a spaced hyphen, a digit', '(415) 555-0123 - 2', '[phone] - 2'],
    // A letter glued to the end ends the run whole (N3).
    ['glued Fax label', 'Tel: 020 7946 0958Fax: 020 7946 0959', 'Tel: [phone]Fax: [phone]'],
    ['glued city', '+33 1 23 45 67 89Paris', '[phone]Paris'],
    ['glued word', 'Call +44 20 7946 0958or email', 'Call [phone]or email'],
  ]
  for (const [name, input, expected] of cases) {
    it(name, () => {
      expect(redactPhoneNumbers(input)).toBe(expected)
    })
  }

  it('is idempotent', () => {
    for (const [, input] of cases) {
      const once = redactPhoneNumbers(input)
      expect(redactPhoneNumbers(once)).toBe(once)
    }
  })
})

describe('redactPhoneNumbers: things that are not phone numbers', () => {
  const cases: Array<[string, string]> = [
    // Versions.
    ['semver', 'upgraded to 1.2.3'],
    ['semver with v', 'release v10.15.7'],
    ['semver prerelease', '2.0.0-beta.1'],
    ['semver with a dated build', '1.2.3-20240115'],
    ['four-part version', 'build 10.0.19045.1234'],
    ['version with 2-digit parts', 'node 20.11.1'],
    ['dotted version, two-digit groups', 'v12.34.56'],
    // Dates and times.
    ['ISO date', 'on 2024-01-15'],
    ['ISO datetime', '2024-01-15T10:30:00Z'],
    ['ISO datetime with space', '2024-01-15 10:30:00'],
    ['ISO datetime with fraction', '2024-01-15 10:30:00.123456'],
    ['European dotted date', 'am 15.01.2024'],
    ['US slashed date', '01/15/2024'],
    ['US hyphenated date', '01-15-2024'],
    ['spaced date', '2024 01 15'],
    ['time', 'at 10:30:45'],
    ['timezone offset', '2024-01-15T10:30:00+05:30'],
    ['compact timezone', 'Date: Mon, 15 Jan 2024 10:30:00 +0000'],
    ['year range', '2019-2024'],
    // Ids, uuids, hex.
    ['UUID', '123e4567-e89b-12d3-a456-426614174000'],
    ['all-digit UUID shape', '12345678-1234-1234-1234-123456789012'],
    ['hex literal', 'addr 0x7ffde4a2b3c0'],
    ['hex digest', 'sha 3f786850e387550fdab836ed7e6dc881de23001b'],
    ['git short sha', 'commit 1a2b3c4'],
    ['long numeric id', 'user 123456789012345'],
    ['bare ten digits', 'id 4155550123'],
    ['epoch seconds', 'ts=1701907200'],
    ['epoch millis', '1701907200123'],
    ['snowflake id', '1182345678901234567'],
    ['MAC address', '00:1A:2B:3C:4D:5E'],
    ['digit-only MAC with hyphens', '00-11-22-33-44-55'],
    // Network.
    ['port', 'localhost:8080'],
    ['IPv4', 'host 192.168.10.20'],
    ['IPv4 small octets', '10.10.10.10'],
    ['IPv4 with port', '10.0.0.1:5432'],
    ['IPv6', 'fe80::1ff:fe23:4567:890a'],
    ['IPv6 with digits', '2001:db8:85a3::8a2e:370:7334'],
    ['CIDR', '172.16.254.1/24'],
    ['port list', 'ports 8080 8081 8082'],
    ['two ports', 'ports 8080 8081'],
    // Ids in obvious contexts.
    ['order number', 'Order #415-555-0123 shipped'],
    ['order no.', 'Order No. 415-555-0123'],
    ['invoice', 'Invoice: 2024-0001-5523'],
    ['invoice number', 'invoice number 415-555-0123'],
    ['ticket', 'ticket 415-555-0123'],
    ['ref', 'Ref: 020 7946 0958'],
    ['tracking', 'tracking no 1-800-555-0199'],
    ['sku', 'SKU 415-555-0123'],
    ['account', 'acct 415.555.0123'],
    ['issue hash', 'see #555-0123'],
    ['url path id', 'GET /orders/415-555-0123'],
    ['slug', 'post-415-555-0123'],
    // Numbers that are just numbers.
    ['money', 'total $1,234,567.89'],
    ['money with spaced thousands', 'prix 1 234 567 EUR'],
    ['decimal', 'pi is 3.14159265'],
    ['coordinates', '37.7749 -122.4194'],
    ['percentage', '+5.2% growth'],
    ['plus count', '+100 points'],
    ['plus small', '+1 to that'],
    ['range', 'pages 1000-2000'],
    ['credit card', '4111 1111 1111 1111'],
    ['credit card hyphenated', '4111-1111-1111-1111'],
    ['spaced digits', '1 2 3 4 5 6 7'],
    ['arithmetic', 'x+12345678'],
    ['short', '555-012'],
    ['too long national', '415-555-0123-4567'],
    ['bracketed year', 'Smith (2019) found'],
    ['function call', 'f(415) 555-0123'],
    ['already redacted', 'call [phone] now'],
    ['plain text', 'Refactor the token refresh loop'],
    ['two slashes', '030/123/4567'],
    ['slash after a non-zero head', '30/1234567'],
    ['short slash', '0800/12'],
    ['dates joined by a spaced hyphen', '01/15/2024 - 02/15/2024'],
    ['coordinates with a spaced minus', '37.7749 \u2212122.4194'],
    ['user_id', 'user_id: 415-555-0123'],
    // Known misses, pinned (#1929 re-review N4): a number one space from another digit
    // group reads as one run that is no number.
    ['known miss: two numbers one space apart', 'Phones: 415-555-0123 650-555-0199'],
    ['known miss: after a zip code', 'San Francisco, CA 94105 415-555-0123'],
    ['known miss: after a single digit', '2 415-555-0123'],
    ['an IBAN stays', 'DE89 3704 0044 0532 0130 00'],
    // Pinned as it behaves: a 00-led run reads as an exit code, which needs 9 digits,
    // so an 8-digit id with letters glued on is left alone.
    ['00-led id with letters glued on', '0012-3456ab'],
  ]
  for (const [name, input] of cases) {
    it(name, () => {
      expect(redactPhoneNumbers(input)).toBe(input)
    })
  }
})

describe('redactPhoneNumbers: behaviour', () => {
  it('leaves credentials to redactSecretValues and runs after it', () => {
    const raw = 'Bearer abc123def456ghi789 from +1 415 555 0123'
    expect(redactPhoneNumbers(redactSecretValues(raw))).toBe('Bearer [REDACTED] from [phone]')
  })

  it('does not run inside redactSecretValues', () => {
    expect(redactSecretValues('call +1 415 555 0123')).toBe('call +1 415 555 0123')
  })

  it('stays linear on long digit-and-separator input', () => {
    const long = '1.2 '.repeat(25_000) + '1a' + ' 12-34'.repeat(25_000)
    const start = Date.now()
    redactPhoneNumbers(long)
    expect(Date.now() - start).toBeLessThan(2000)
  })
})

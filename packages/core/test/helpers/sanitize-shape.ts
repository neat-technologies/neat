import { parseCommitPatch } from '../../src/advisories/fixdiff.js'

// ADR-292 tier 2, modelled on sanitize-html GHSA-jxwj: the changed branch runs when a
// local helper says the tag is allowed and a sibling conjunct pins the tag.
export const sanitizeSrc = [
  'function sanitize(html, options) {',
  '  options = Object.assign({}, sanitize.defaults, options);',
  '  const tagAllowed = function (name) {',
  '    return options.allowedTags === false || (options.allowedTags || []).indexOf(name) > -1;',
  '  };',
  '  let out = "";',
  '  const tag = html.tag;',
  "  if (tag && tagAllowed(tag) && (options.disallowedTagsMode === 'discard' || options.disallowedTagsMode === 'completelyDiscard') && (tag === 'textarea' || tag === 'xmp')) {",
  '    out += html.text;',
  '  }',
  '  return out;',
  '}',
  'sanitize.defaults = {',
  "  allowedTags: ['b', 'i', 'p'],",
  "  disallowedTagsMode: 'discard'",
  '};',
  'module.exports = sanitize;',
  '',
].join('\n')
export const sanitizePatch = (file = 'index.js') =>
  parseCommitPatch(
    `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n` +
      ["@@ -8,3 +8,3 @@", "   if (tag && tagAllowed(tag) && (options.disallowedTagsMode === 'discard' || options.disallowedTagsMode === 'completelyDiscard') && (tag === 'textarea' || tag === 'xmp')) {", '-    out += html.text;', '+    out += escape(html.text);', '   }'].join('\n') +
      '\n',
  )

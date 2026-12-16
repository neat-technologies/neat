// An app's own redaction for NEAT_OTEL_REDACT_MODULE (#1978): collapse Supabase
// storage paths, which carry document file names, to a template.
module.exports = function redact(span) {
  const a = span.attributes
  if (!a) return
  for (const key of ['http.target', 'url.path', 'http.url', 'url.full']) {
    if (typeof a[key] === 'string') a[key] = a[key].replace(/\/storage\/v1\/object\/.*$/, '/storage/v1/:object')
  }
}

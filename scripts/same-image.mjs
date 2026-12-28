#!/usr/bin/env node
// Fails unless a pushed image has the same files as a local one, layer by layer (publish-system.md, "Image check"):
//   node scripts/same-image.mjs <local image> <pushed image>
// image-build.yml checks an image and then pushes it from the same builder's cache. If the cache was dropped in
// between, the push would be a new build that nobody checked.
import { execFileSync } from 'node:child_process'

const [local, pushed] = process.argv.slice(2)
if (!local || !pushed) {
  console.error('usage: node scripts/same-image.mjs <local image> <pushed image>')
  process.exit(2)
}
const docker = (...args) => JSON.parse(execFileSync('docker', args, { encoding: 'utf8' }))

const checked = docker('image', 'inspect', '--format', '{{json .RootFS.Layers}}', local)
const out = docker('buildx', 'imagetools', 'inspect', '--format', '{{json .Image}}', pushed)
// One image, or one per platform keyed by its name.
const images = out.rootfs ? [out] : Object.values(out).filter((i) => i?.rootfs)
const layers = images.length === 1 ? images[0].rootfs.diff_ids : []
if (layers.length === 0 || layers.join() !== checked.join()) {
  console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}${pushed} is not the image that was checked.`)
  console.error(`checked: ${checked.join('\n         ')}\npushed:  ${layers.join('\n         ') || `${images.length} images`}`)
  process.exit(1)
}
console.log(`The pushed image is the checked one (${layers.length} layers).`)

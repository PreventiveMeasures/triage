// Which of a workspace's files it can upload (ui/view/sync-scope.js): its
// members that this device has.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { syncableMembers } from '../ui/view/sync-scope.js'

describe('syncableMembers — what a workspace can upload', () => {
  for (const { name, members, stored, loaded, expected } of [
    { name: 'offers every member whose bytes are on this device',
      members: ['a.json', 'b.md', 'c.json'], stored: ['a.json', 'b.md', 'c.json'], loaded: ['a.json', 'b.md', 'c.json'], expected: ['a.json', 'b.md', 'c.json'] },
    // Such as a links file: with no findings it is never loaded, and from the
    // loaded reports alone it would silently stay on this device.
    { name: 'offers a member that is on disk but not a loaded report',
      members: ['a.json', 'dupes.json'], stored: ['a.json', 'dupes.json'], loaded: ['a.json'], expected: ['a.json', 'dupes.json'] },
    { name: 'skips a member with no bytes on this device',
      members: ['here.json', 'evicted.json'], stored: ['here.json'], loaded: ['here.json'], expected: ['here.json'] },
    // A paint can come before the first listing of the disk, which a loaded
    // report was read from.
    { name: 'still offers the loaded reports when the listing has not landed',
      members: ['a.json', 'dupes.json'], stored: [], loaded: ['a.json'], expected: ['a.json'] },
    { name: 'keeps membership order', members: ['z.json', 'a.json'], stored: ['a.json', 'z.json'], loaded: [], expected: ['z.json', 'a.json'] },
    { name: 'holds up on an empty workspace', members: [], stored: ['a.json'], loaded: [], expected: [] },
  ]) {
    it(name, () => { assert.deepEqual(syncableMembers(members, stored, loaded), expected) })
  }
})

import assert from 'node:assert/strict'

// `handler` given requests it is to answer without reading their body.
export const unread = handler => (req, res) => handler({ ...req, [Symbol.asyncIterator]() { assert.fail(`${req.method} ${req.url} read its body`) } }, res)

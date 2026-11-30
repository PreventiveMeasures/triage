// The files a view hides whitespace changes in, their lines' indentation
// alone (changeBlocks' `leading`): JS/TS, JSON, CSS, HTML/XML, PHP, shell and
// the brace languages, where indentation means nothing outside a string or
// text that runs over lines, which is not read (a template's, a heredoc's,
// `<pre>`). Anything else (Python's or YAML's indentation, a Makefile's tabs)
// shows all of it. Told by the format a stasis bundle records, else by
// extension, or by a whole #! line known to run Node, Deno, Bun or a shell.
const INSENSITIVE_FORMATS = new Set(['module', 'commonjs', 'module-typescript', 'commonjs-typescript', 'json', 'xml', 'php', 'shell', 'gradle', 'cmake',
  'solidity', 'rust', 'java', 'kotlin', 'objc', 'objcpp', 'swift', 'c', 'cpp', 'c-header', 'cpp-header', 'pbxproj'])
const INSENSITIVE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx|json5?|jsonc|css|scss|less|html?|xhtml|xml|svg|php|sh|bash|zsh|c|h|cc|cpp|cxx|hh|hpp|hxx|java|kts?|go|rs|cs|swift)$/u
const INSENSITIVE_SCRIPTS = new Set([
  '#!/usr/bin/env node', '#! /usr/bin/env node', '#!/usr/bin/node', '#!/usr/local/bin/node', '#!/usr/bin/env nodejs', '#!/usr/bin/env deno', '#!/usr/bin/env bun',
  '#!/bin/sh', '#! /bin/sh', '#!/bin/sh -e', '#!/usr/bin/env sh', '#!/bin/bash', '#! /bin/bash', '#!/bin/bash -e', '#!/usr/bin/env bash',
  '#!/bin/zsh', '#!/usr/bin/env zsh', '#!/bin/dash',
])
export function whitespaceInsensitive(path, text = '', format = undefined) {
  if (typeof format === 'string') return INSENSITIVE_FORMATS.has(format)
  return INSENSITIVE.test(path.toLowerCase()) || (typeof text === 'string' && INSENSITIVE_SCRIPTS.has(text.split('\n', 1)[0]))
}

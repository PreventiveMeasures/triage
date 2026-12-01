import assert from 'node:assert/strict'
import { test } from 'node:test'
import { langForPath } from '../common/code-language.js'
import { fileIconFormat, sourceFileType } from '../ui/view/source-file-icon.js'
import { highlight } from '../ui/prism.js'

test('Stasis formats drive syntax and icons even without or despite a filename extension', () => {
  for (const [format, lang, icon] of [
    ['commonjs', 'javascript', 'js'], ['module', 'javascript', 'js'],
    ['commonjs-typescript', 'typescript', 'ts'], ['module-typescript', 'typescript', 'ts'],
    ['json', 'json', 'json'], ['solidity', 'solidity', 'solidity'],
    ['php', 'php', 'php'], ['rust', 'rust', 'rust'], ['shell', 'bash', 'shell'],
    ['java', 'java', 'java'], ['swift', 'swift', 'swift'], ['objc', 'objectivec', 'objc'], ['objcpp', 'objectivec', 'objc'],
    ['c', 'c', 'c'], ['c-header', 'c', 'c'], ['cpp', 'cpp', 'cpp'], ['cpp-header', 'cpp', 'cpp'],
    ['ruby', 'ruby', 'ruby'], ['podfile', 'ruby', 'ruby'], ['podspec', 'ruby', 'ruby'],
    ['fastlane', 'ruby', 'ruby'], ['podfile-lock', 'yaml', 'yaml'], ['xml', 'markup', 'markup'],
  ]) {
    for (const path of ['bin/example', 'misleading.py']) {
      assert.equal(langForPath(path, format), lang, `${format}: ${path}`)
      assert.equal(sourceFileType(path, format), icon, `${format}: ${path}`)
    }
  }
  assert.match(highlight('const value = require("example");', langForPath('bin/example', 'commonjs')), /class="token keyword">const/u)
})

test('missing and unrecognized formats fall back to filename detection', () => {
  for (const format of [undefined, null, '', 'future-format', 'constructor', '__proto__']) {
    for (const [path, lang, icon] of [['file.CJS', 'javascript', 'js'], ['file.tsx', 'tsx', 'ts'], ['file.py', 'python', 'python'], ['file.phtml', 'php', 'php'], ['README.md', 'markdown', 'markdown'], ['styles/theme.CSS', 'css', 'css'], ['.github/ci.YML', 'yaml', 'yaml'], ['config.yaml', 'yaml', 'yaml'], ['scripts/install.sh', 'bash', 'shell'], ['index.html', 'markup', 'markup'], ['AndroidManifest.xml', 'markup', 'markup'], ['logo.svg', 'markup', 'markup'], ['docs/GUIDE.MARKDOWN', 'markdown', 'markdown'], ['bin/example', null, 'generic']]) {
      assert.equal(langForPath(path, format), lang)
      assert.equal(sourceFileType(path, format), icon)
    }
  }
  for (const path of ['lib/index.js.map', 'dist/style.CSS.MAP']) assert.equal(sourceFileType(path), 'map', `${path}: a source map's own icon`)
  assert.equal(sourceFileType('lib/index.js.map', 'json'), 'json', 'a format names it first')
  for (const path of ['dir.js/example', 'dir/.js', 'file.constructor']) {
    assert.equal(langForPath(path), null)
    assert.equal(sourceFileType(path), 'generic')
  }
})

test('a .map file is JSON when its text is an object, whitespace aside', () => {
  for (const content of ['{"version":3,"sources":[]}', '\n  {\n  "mappings": ""\n}\n', '\uFEFF{}']) {
    assert.equal(langForPath('dist/index.js.map', undefined, content), 'json', JSON.stringify(content))
    assert.equal(langForPath('DIST/INDEX.JS.MAP', undefined, content), 'json')
  }
  for (const content of [undefined, null, '', '{', '}', ' { ', '[1, 2]', 'export default {}', '{"a": 1}\n// tail', 'not json']) {
    assert.equal(langForPath('dist/index.js.map', undefined, content), null, JSON.stringify(content))
  }
  assert.equal(langForPath('dist/index.map.js', undefined, '{}'), 'javascript', 'only the last extension counts')
  assert.equal(langForPath('dist/index.js.map', 'commonjs', '{}'), 'javascript', 'a recorded format still wins')
})

test('license files wear the license icon by name, when they are text', () => {
  for (const path of ['LICENSE', 'LICENSE-MIT', 'LICENSE-APACHE', 'LICENSE.md', 'LICENSE.txt', 'LICENSE.BSD', 'license', 'Licence', 'node_modules/pkg/LICENSE-MIT',
    'COPYING', 'COPYING.LESSER', 'copying.txt', 'UNLICENSE', 'Unlicense.md', 'COPYING.LIB', 'LICENSE.Apache-2.0', 'LICENSE.APACHE2', 'LICENSE.GPLv3',
    'LICENSE.BSD-3-Clause', 'LICENSE.0BSD', 'LICENSE.2.0', 'LICENSE-2.0.txt', 'LICENSE-MIT.txt', 'LICENSE.mit.md']) {
    assert.equal(sourceFileType(path), 'license', path)
  }
  for (const [path, icon] of [['lib/license.js', 'js'], ['license.ts', 'ts'], ['LICENSE.json', 'json'], ['copying.py', 'python'], ['licensed.txt', 'generic'],
    ['LICENSES/MIT.txt', 'generic'], ['LICENSES', 'generic'], ['my-license', 'generic'], ['copyright', 'generic'], ['license.svg', 'markup'],
    ['LICENSE.pdf', 'generic'], ['docs/license.PNG', 'generic'], ['COPYING.gz', 'generic'], ['UNLICENSE.docx', 'generic'],
    ['lib/license.js.map', 'map'], ['LICENSE.map', 'map'], ['COPYING.MAP', 'map'],
    ['license.go', 'generic'], ['COPYING.cs', 'generic'], ['license.swift', 'swift'], ['pkg/license-checker.go', 'generic'], ['license.libsonnet', 'generic'],
    ['LICENSE.asc', 'generic'], ['LICENSE-MIT.sig', 'generic']]) {
    assert.equal(sourceFileType(path), icon, path)
  }
  assert.equal(sourceFileType('LICENSE', 'commonjs'), 'js', 'a recorded format still wins')
  assert.equal(sourceFileType('LICENSE', 'resource'), 'license', 'a Stasis resource stored as text')
  for (const format of ['resource:base64', 'directory', 'binary']) assert.equal(sourceFileType('LICENSE', format), 'generic', `not text: ${format}`)
})

test('a file\'s icon format comes from its bundle: what Stasis records, or `binary` for an npm file that is not text', () => {
  const stasis = { kind: 'stasis', bundle: { formats: new Map([['LICENSE', 'resource:base64'], ['index.js', 'commonjs']]) } }
  const npm = { kind: 'sourcemap', npmBinaries: new Map([['LICENSE', { size: 4, digest: 'sha512-x' }]]) }
  assert.equal(fileIconFormat(stasis, 'LICENSE'), 'resource:base64')
  assert.equal(fileIconFormat(stasis, 'index.js'), 'commonjs')
  assert.equal(fileIconFormat(npm, 'LICENSE'), 'binary')
  for (const [details, path] of [[stasis, 'README.md'], [npm, 'index.js'], [null, 'LICENSE'], [{ kind: 'sourcemap' }, 'LICENSE']]) assert.equal(fileIconFormat(details, path), undefined)
  assert.equal(sourceFileType('LICENSE', fileIconFormat(npm, 'LICENSE')), 'generic')
})

test('compiled code wears its own icon by extension: WebAssembly, and native addons and the libraries they load', () => {
  for (const path of ['dist/module.wasm', 'pkg/OPT.WASM']) assert.equal(sourceFileType(path), 'wasm', path)
  for (const path of ['build/Release/binding.node', 'prebuilds/linux-x64/libvips.so', 'lib/libfoo.dylib', 'win32/addon.DLL']) assert.equal(sourceFileType(path), 'native', path)
  assert.equal(sourceFileType('binding.node', 'resource:base64'), 'native', 'stored as base64, as its bytes are no text')
  for (const path of ['node', 'bin/so', 'wasm.js', 'notes.node.md']) assert.notEqual(sourceFileType(path), 'native', path)
})

test('native mobile code wears its language\'s icon by name, a .h a header\'s whichever language reads it', () => {
  for (const [path, icon] of [['android/app/src/main/java/Main.java', 'java'], ['ios/AppDelegate.m', 'objc'], ['ios/Bridge.mm', 'objc'],
    ['src/main.c', 'c'], ['src/view.cpp', 'cpp'], ['src/util.cc', 'cpp'], ['include/view.hpp', 'cpp'], ['ios/RCTBridge.h', 'header'], ['lib/app.rb', 'ruby']]) {
    assert.equal(sourceFileType(path), icon, path)
  }
  for (const format of ['c-header', 'cpp-header', 'objc']) assert.equal(sourceFileType('ios/RCTBridge.h', format), 'header', format)
  assert.equal(sourceFileType('ios/Podfile', 'podfile'), 'ruby', 'a Podfile by the format Stasis records')
  assert.equal(sourceFileType('ios/Podfile'), 'generic', 'and only by it: the name alone says nothing')
})

test('a podspec is Ruby by its extension alone, as an npm package ships it with no format recorded', () => {
  for (const path of ['RNScreens.podspec', 'packages/react-native/React-Core.podspec', 'ios/Example.PODSPEC']) {
    assert.equal(langForPath(path), 'ruby', path)
    assert.equal(sourceFileType(path), 'ruby', path)
  }
  assert.equal(langForPath('Example.podspec.json'), 'json', 'a JSON podspec is JSON: only the last extension counts')
  assert.match(highlight("Pod::Spec.new do |s|\n  s.name = 'Example'\nend\n", langForPath('Example.podspec')), /class="token keyword">do/u)
})

test('Bundler\'s Gemfile and its lock, and .ruby-version, wear Ruby\'s gem by name', () => {
  for (const path of ['Gemfile', 'Gemfile.lock', '.ruby-version', 'apps/api/Gemfile', 'apps/api/Gemfile.lock', 'gemfile']) assert.equal(sourceFileType(path), 'ruby', path)
  for (const [path, icon] of [['Gemfile.json', 'json'], ['my-Gemfile', 'generic'], ['Gemfile.lock.bak', 'generic'], ['.ruby-version.txt', 'generic'], ['Gemfile/README.md', 'markdown']]) {
    assert.equal(sourceFileType(path), icon, path)
  }
})

test('CODEOWNERS wears its owners\' icon by name, wherever GitHub reads it from', () => {
  for (const path of ['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS']) assert.equal(sourceFileType(path), 'owners', path)
  for (const path of ['CODEOWNERS.md', 'MY_CODEOWNERS', 'CODEOWNERS/notes.txt']) assert.notEqual(sourceFileType(path), 'owners', path)
})

test('Swift wears its bird by extension, or by the format Stasis records', () => {
  for (const path of ['ios/App/AppDelegate.swift', 'Package.swift', 'Sources/Main.SWIFT']) assert.equal(sourceFileType(path), 'swift', path)
  assert.equal(sourceFileType('ios/bin/example', 'swift'), 'swift', 'a recorded format, whatever the name')
  for (const [path, icon] of [['swift.js', 'js'], ['.swiftlint.yml', 'yaml'], ['swift', 'generic']]) assert.equal(sourceFileType(path), icon, path)
})

test('Swift highlights by extension and by the format Stasis records, interpolation coloured as code', () => {
  for (const [path, format] of [['ios/AppDelegate.swift', undefined], ['Sources/App/MAIN.SWIFT', undefined], ['bin/example', 'swift']]) {
    assert.equal(langForPath(path, format), 'swift', `${format}: ${path}`)
  }
  const html = highlight('import UIKit\n@objc func greet(_ name: String) -> String? {\n  return "Hello, \\(name.uppercased())!" // nil if empty\n}', 'swift')
  assert.match(html, /class="token keyword">import/u)
  assert.match(html, /class="token attribute atrule">@objc/u)
  assert.match(html, /class="token function-definition function">greet/u)
  assert.match(html, /class="token class-name">String/u)
  assert.match(html, /class="token comment">\/\/ nil if empty/u)
  // Inside the string, the interpolated expression is Swift again.
  assert.match(html, /class="token interpolation">name<span class="token punctuation">\.<\/span><span class="token function">uppercased<\/span>/u)
})

test('a Swift string a bundle resolves links to its source; an interpolated one stays text', () => {
  // Any Resources/ path resolves, so only the token rules keep the
  // interpolated string's pieces from linking.
  const resolve = value => value.startsWith('Resources/') ? `ios/${value}` : null
  const html = highlight('let a = Bundle.main.path(forResource: "Resources/config.json")\nlet b = "Resources/\\(name).json"', 'swift', resolve)
  assert.match(html, /data-bundle-source-link="ios\/Resources\/config.json"><span class="token string">"Resources\/config.json"<\/span><\/button>/u)
  assert.equal(html.match(/data-bundle-source-link=/gu).length, 1)
})

test('files YAML by name alone highlight and wear its icon, wherever they sit and however cased', () => {
  for (const path of ['ios/Podfile.lock', 'app/pubspec.lock', '.clang-format', 'native/.clang-tidy', '.clangd', '.yamllint', '.gemrc', 'CITATION.cff', 'docs/citation.CFF', 'IOS/PODFILE.LOCK']) {
    assert.equal(langForPath(path), 'yaml', path)
    assert.equal(sourceFileType(path), 'yaml', path)
  }
  for (const path of ['ios/Podfile', 'Podfile.lock.bak', 'my.clang-format', '.clang-format/README', 'pubspec.lock/x', 'clang-format', 'Gemfile.lock']) {
    assert.notEqual(langForPath(path), 'yaml', path)
  }
  assert.equal(langForPath('.clang-format', 'json'), 'json', 'a recorded format still wins')
  const html = highlight('BasedOnStyle: Google\nIndentWidth: 2 # spaces\n', langForPath('.clang-format'))
  assert.match(html, /class="token key atrule">BasedOnStyle<\/span>/u)
  assert.match(html, /class="token number">2<\/span>/u)
  assert.match(html, /class="token comment"># spaces<\/span>/u)
  assert.match(highlight('PODFILE CHECKSUM: 0a1b\n\nCOCOAPODS: 1.16.2\n', langForPath('ios/Podfile.lock')), /class="token key atrule">COCOAPODS<\/span>/u)
})

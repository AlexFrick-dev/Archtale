import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

function runCheck(t: TestContext, model: string, ...options: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "archtale-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "a.md"), "```model\n" + model + "\n```\n");

  return spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "check", dir, ...options], {
    encoding: "utf8",
  });
}

test("check --fail-on-error показывает предупреждение и завершается успешно", (t) => {
  const result = runCheck(t, 'site "Сайт" [app]', "--fail-on-error");

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /упомянут один раз «site»/);
});

test("check --fail-on-error возвращает код 1 при ошибке среди предупреждений", (t) => {
  const model = 'db "База" [database]\nsite "Сайт" [app]\nsite "Витрина" [app]';
  const result = runCheck(t, model, "--fail-on-error");

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /warning: упомянут один раз «db»/);
  assert.match(result.stdout, /error: разные имена у «site»/);
});

test("check --github указывает строки предупреждения и обе стороны конфликта", (t) => {
  const model = 'db "База" [database]\nsite "Сайт 100%" [app]\nsite "Витрина" [app]';
  const result = runCheck(t, model, "--fail-on-error", "--github");

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^::warning file=.+\/a\.md,line=2::упомянут один раз «db»$/m);
  assert.match(result.stdout, /^::error file=.+\/a\.md,line=3::разные имена у «site» — Сайт 100%25$/m);
  assert.match(result.stdout, /^::error file=.+\/a\.md,line=4::разные имена у «site» — Витрина$/m);
});

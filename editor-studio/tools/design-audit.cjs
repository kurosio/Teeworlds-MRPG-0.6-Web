/* Отчёт по дизайн-токенам: контраст, полнота тем, висячие ссылки.

   Запуск: npm run audit:design            — таблица и вердикт
           npm run audit:design -- --json  — то же машинно
           npm run audit:design -- --worst — только худшие пары

   Проверки те же, что у tests/design-system.test.cjs: смотреть глазами
   удобнее здесь, а падать в CI — там. */
'use strict';

const { audit, AA } = require('./design-tokens.cjs');

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const worstOnly = args.includes('--worst');

const report = audit();
const worst = (rows, key) => rows.slice().sort((a, b) => key(a) - key(b));

if (asJson) {
  console.log(JSON.stringify({
    tokens: report.tokens,
    parity: report.parity,
    dangling: report.dangling,
    issues: report.issues,
    worstContrast: worst(report.rows, (r) => r.ratio).slice(0, 12).map((r) => ({
      theme: r.theme, token: r.token, surface: r.surface, ratio: Number(r.ratio.toFixed(2)),
    })),
  }, null, 2));
  process.exit(report.issues.length || report.dangling.length || report.parity.missingInLight.length ? 1 : 0);
}

const pad = (text, width) => String(text).padEnd(width);
console.log(`\nДизайн-токены Editor Studio`);
console.log(`  тёмная тема: ${report.tokens.dark} токенов · светлая: ${report.tokens.light}`);
console.log(`  цветовых токенов только в тёмной: ${report.parity.missingInLight.length}`);
console.log(`  цветовых токенов только в светлой: ${report.parity.onlyInLight.length}`);
console.log(`  висячих ссылок var(--editor-*): ${report.dangling.length}`);

const themes = ['dark', 'light'];
for (const theme of themes) {
  const rows = report.rows.filter((r) => r.theme === theme);
  if (!rows.length) continue;
  console.log(`\n ${theme === 'dark' ? 'Тёмная тема' : 'Светлая тема'} — контраст текста (AA ≥ ${AA}:1)`);
  if (!worstOnly) {
    for (const token of [...new Set(rows.map((r) => r.token))]) {
      const own = rows.filter((r) => r.token === token);
      const min = own.reduce((a, b) => (a.ratio <= b.ratio ? a : b));
      console.log(`   ${pad(token, 30)} ${pad(min.value, 12)} ${min.ratio.toFixed(2)}  (худшая пара: ${min.surface})`);
    }
  } else {
    for (const row of worst(rows, (r) => r.ratio).slice(0, 8)) {
      console.log(`   ${pad(row.token, 30)} ${pad(row.value, 12)} ${row.ratio.toFixed(2)}  на ${row.surface}`);
    }
  }
}

console.log('\n Акцентные пресеты (текст на панели / подпись на заливке)');
for (const theme of themes) {
  const rows = report.presetRows.filter((r) => r.theme === theme);
  if (!rows.length) continue;
  console.log(`   ${theme}: ` + rows.map((r) => `${r.preset} ${Math.min(r.onInk, r.onPanel).toFixed(2)}`).join(' · '));
}

if (report.issues.length) {
  console.log(`\nПРОБЛЕМЫ (${report.issues.length}):`);
  for (const issue of report.issues) console.log('  ', JSON.stringify(issue));
} else {
  console.log('\nОК: контраст и полнота токенов в порядке.');
}
if (report.dangling.length) {
  console.log('\nВисячие ссылки:');
  for (const item of report.dangling) console.log(`   ${item.token} → ${item.files.join(', ')}`);
}

const failed = report.issues.length > 0
  || report.dangling.length > 0
  || report.parity.missingInLight.length > 0
  || report.parity.onlyInLight.length > 0;
process.exit(failed ? 1 : 0);

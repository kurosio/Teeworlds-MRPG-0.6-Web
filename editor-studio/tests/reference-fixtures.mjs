// Фикстуры паритета PHP ↔ JavaScript живут в одном файле
// (`reference-fixtures.cjs`): CommonJS-версию читают обычные тесты через
// `require`, а этот ESM-модуль нужен `tests/php-harness.mjs` (он грузит
// фикстуры через `await import`). Раньше рядом лежала полная копия данных —
// любая правка IDs или ожидаемых значений требовала двух одинаковых изменений.
import referenceFixtures from './reference-fixtures.cjs';

const { I, W, B, Q, idMap, fixtures } = referenceFixtures;

export { I, W, B, Q, idMap, fixtures };

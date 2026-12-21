// A reworded query is named against the rows suite's list (scripts/listed-queries.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { rewordedIn } from "../../scripts/listed-queries.ts";

const LISTED = [
  "RepoDomain sort: SELECT r.state FROM reviews r JOIN acts a ON a.id = r.act WHERE ((a.role IS NULL AND a.account_id IS NOT NULL) OR a.role IN ('write','admin')) ORDER BY r.id",
  "RepoDomain scan: SELECT name FROM labels ORDER BY name",
];
const query = (counts: string): string =>
  `const COUNTS = \`${counts} IN (\${ROLES.join()}))\`;
   sql.exec(\`SELECT r.state FROM reviews r JOIN acts a ON a.id = r.act
     WHERE \${COUNTS} ORDER BY r.id\`);`;

void test("a piece kept in a constant names the query it's put into", () => {
  // api-green's verdict change, ec54b9f6ca: the query's own text stayed as it was.
  const found = rewordedIn(
    query("((a.role IS NULL AND a.account_id IS NOT NULL) OR a.role"),
    query("(coalesce(a.role, '')"),
    LISTED,
  );
  assert.deepEqual([...found.keys()], [LISTED[0]]);
});

void test("a query laid out differently, or a comment reworded, names nothing", () => {
  const was = `// SELECT name FROM labels, as before\nsql.exec("SELECT name FROM labels ORDER BY name")`;
  const now = `sql.exec(\`SELECT name\n  FROM labels\n  ORDER BY name\`)`;
  assert.equal(rewordedIn(was, now, LISTED).size, 0);
});

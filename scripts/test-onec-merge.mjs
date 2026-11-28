/**
 * Merge rules: no max price, no sum on conflicting warehouse qty.
 * Run: npx tsx scripts/test-onec-merge.mjs
 */
import { mergeOnecItems } from "../lib/onec-catalog.ts";

const sample = [
  {
    Id: "RZ1",
    Name: "Test",
    Price: 100,
    Склады: [{ Id: "A", Sklad: "Склад Алмагул", Ostatok: 2 }],
  },
  {
    Id: "RZ1",
    Name: "Test",
    Price: 250,
    Склады: [{ Id: "A", Sklad: "Склад Алмагул", Ostatok: 3 }],
  },
  {
    Id: "RZ2",
    Name: "Other",
    Price: 50,
    Склады: [{ Id: "B", Sklad: "Склад Нурсая", Ostatok: 1 }],
  },
];

const out = mergeOnecItems(sample);
const rz1 = out.find((p) => p.externalId === "RZ1");
const rz2 = out.find((p) => p.externalId === "RZ2");

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    failed += 1;
  } else {
    console.log("OK:", msg);
  }
}

assert(out.length === 2, "unique count 2");
assert(rz1?.priceConflict === true, "RZ1 price conflict");
assert(rz1?.price === null, "RZ1 no auto price");
assert(
  rz1?.priceCandidates?.includes(100) && rz1?.priceCandidates?.includes(250),
  "RZ1 candidates 100/250"
);
assert(rz1?.warehouses?.[0]?.conflict === true, "RZ1 warehouse conflict");
assert(rz1?.stock === 0, "RZ1 stock excludes conflict cell");
assert(rz1?.duplicateRows === 1, "duplicateRows 1");
assert(rz2?.stock === 1, "rz2 stock 1");
assert(rz2?.price === 50, "rz2 price 50");

if (failed) {
  console.error(`\n${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("\nAll merge assertions passed");

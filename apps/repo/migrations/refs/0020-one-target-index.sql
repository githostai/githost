-- The refs aspect, version 20: refs_target goes. What a ref points at (its tag peeled) is found with
-- refs_oid and refs_peeled, asked `peeled = ? OR (peeled IS NULL AND oid = ?)` (refs-sql.ts
-- branchesAt, wasTip, isTip), so every ref write keeps two indexes on what it points at, not three.
-- Drops an index, no stored data.
DROP INDEX refs_target;

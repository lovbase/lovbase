---
name: import-spreadsheet
description: The user uploaded a CSV / spreadsheet or pasted tabular data and wants a table created and the rows imported. Once loaded, follow the flow — infer the structure → create the table → batch insert → verify the row count.
---
# Importing data from a spreadsheet

The user has handed over a table (CSV text, a pasted grid, an Excel export). The goal is a real table with the data loaded into it.

Flow:
1. **Look at the data before modeling**: read the header and the first 5 rows and infer each column's type. Pure numbers → NUMERIC (INTEGER for counts), date-like values → DATE, yes/no → BOOLEAN, a small repeating set of values (≤8 distinct) → TEXT with options in `_lovbase_meta`, everything else TEXT.
2. **Confirm before acting**: if a column's meaning is unclear or it looks like several tables are mixed together, ask the user one question rather than guessing.
3. **Create the table**: one CREATE TABLE through query, starting with the standard `id` and `created_at` columns. The table name comes from the file name or the user's description; column names are English snake_case, and each header text as written becomes that column's label in `_lovbase_meta` (the table gets a label too).
4. **Import**: multi-row INSERT with query, using `$1,$2…` parameters with at most 100 parameters per statement (rows × columns ≤ 100) — never string concatenation. Leave `id` and `created_at` to their defaults. Empty cells become null, yes/no becomes 1/0, dates are normalised to ISO-8601 text.
5. **Verify**: after the import, `SELECT count(*)` and compare with the original row count; tell the user the result and list any rows that failed.
6. **Do not**: do not make every column text just to get the import through; do not ask more than one question before importing.

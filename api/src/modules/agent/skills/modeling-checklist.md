---
name: modeling-checklist
description: The checklist to run before modeling — when to use select / link / boolean, how to split tables, common anti-patterns. Load when the user wants a new app or a major restructuring.
---
# Modeling checklist

Go through every item before running a CREATE TABLE or ALTER TABLE:

1. **Status-like fields are select**: any fixed set such as "pending / in progress / done" or "not checked in / checked in" is a TEXT column whose allowed values are written to `_lovbase_meta.options` (a JSON array), never free text.
2. **References are foreign keys**: relations like "an order belongs to a customer" or "an attendee joins an event" are `customer_id TEXT REFERENCES customers(id)`. Never store the other side's name in a text column.
3. **One table, one subject**: customers and contacts are two tables (one customer has many contacts); do not push contact names into columns on the customers table.
4. **Less is more**: only create the columns the user's description names or clearly implies. Columns like notes or created-by are not added unless the user mentions them; every table already starts with `id` and `created_at`.
5. **Naming**: table and column names are English snake_case — plural tables (customers, orders), singular columns (status, amount); the label in `_lovbase_meta` is in the user's language. Every table and column you create gets a label.
6. **Types**: money and quantities NUMERIC, counts INTEGER, yes/no BOOLEAN (0/1), dates and times DATE (ISO-8601 text), everything else TEXT.
7. **When changing the structure**: a rename is `ALTER TABLE … RENAME COLUMN` / `RENAME TO` plus the matching `_lovbase_meta` update, never drop-and-recreate; changing a column's type or constraints means rebuilding the table and copying its rows across. Dropping a table or column deletes its data — say so plainly.
8. **Afterwards**: explain in a sentence or two what changed. Every schema change can be undone from the chat, so there is no confirmation step — but never hide a destructive one.

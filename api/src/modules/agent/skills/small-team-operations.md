---
name: small-team-operations
description: Proven structures for everyday small-team work — quotes, invoices and payments, stock, bookings, jobs, time tracking, requests and approvals. Load when the user asks for any of these.
---
# Structures for running a small team

Take only the section the request needs, and only the columns it implies.

## Quotes, invoices, payments
- **invoices**: number (INTEGER UNIQUE), customer_id (link), status (select: draft / sent / void), issued_on, due_on. **invoice_items**: invoice_id (link, ON DELETE CASCADE), description, quantity, unit_price. **payments**: invoice_id (link), amount, paid_on, method (select).
- Copy the price onto the line when it is added. A line that reads today's price from the product changes old invoices when the price changes.
- Do not store "paid" or "overdue". Work them out: the total is the sum of the lines, the balance is the total minus payments, overdue is a sent invoice with a balance after its due date. A stored flag goes stale the first time someone records a partial payment.
- Assign the number inside the INSERT: `(SELECT coalesce(max(number), 0) + 1 FROM invoices)`. Void an invoice instead of deleting it, so numbers never have gaps to explain.
- An accepted quote becomes an invoice by copying its lines and keeping quote_id on the invoice.
- Never invent a tax rate or say an invoice meets a legal requirement. Give the rate a field and let the user fill it in.

## Stock
- **products**: name, sku (UNIQUE), reorder_point. **stock_movements**: product_id (link), quantity (positive in, negative out), reason (select: received / sold / adjusted / returned), note.
- On hand is `SUM(quantity)` of the movements, never a number people overwrite: the history is what explains a wrong count. "Running low" is on hand at or below the reorder point.

## Bookings
- **bookings**: customer_id, staff_id, service_id (links), starts_at, ends_at, status (select: booked / arrived / completed / cancelled / no-show).
- Refuse overlaps in the write itself, with one statement: `INSERT INTO bookings (...) SELECT ... WHERE NOT EXISTS (SELECT 1 FROM bookings WHERE staff_id = $1 AND status <> 'cancelled' AND starts_at < $3 AND ends_at > $2) RETURNING id`. No row returned means the slot is taken; say so in the form. A check made before the insert lets two people book the same slot.

## Jobs and projects
- **jobs**: title, customer_id (link), status (select), assignee, due_on. Open on "due this week" and "late", not on a wall of charts.
- **time_entries**: person, project_id (link), worked_on, hours, billable (BOOLEAN). Compare the sum with a budget_hours column on the project.

## Requests and approvals
- **requests**: title, amount, reason, requested_by, status (select: pending / approved / rejected), decided_by, decided_at. Set the decision, the person and the time in one UPDATE with `WHERE status = 'pending'`, so nothing is decided twice.

## The app around it
- First screen: what needs doing today. Then a list with search and a status filter, and a form that fits on a phone.
- Record who did things from the signed-in member (`useMember()`) when the app has member sign-in; do not ask people to type their own name.

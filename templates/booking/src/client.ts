import { bookingData, readStatements, statementFor, type BookingClient } from '@lovbase/core/booking'
import { schema, sql } from '@/lib/lovbase'

/**
 * Reads and writes through the workspace SQL API, one statement per call. The SQL lives in
 * domain.ts, the same text the template's own tests run against the project's SQLite database.
 * Overlaps, end times and booked prices are the database's job (the bookings triggers), not this
 * file's.
 */
export const bookingClient: BookingClient = {
  async read() {
    const [project, resources, services, customers, bookings, opening_hours] = await Promise.all([
      schema(),
      sql(readStatements.resources),
      sql(readStatements.services),
      sql(readStatements.customers),
      sql(readStatements.bookings),
      sql(readStatements.opening_hours),
    ])
    // Timestamps arrive as ISO strings; bookingData turns SQLite's 0/1 flags into booleans.
    return bookingData({ readOnly: project.readOnly, resources, services, customers, bookings, opening_hours })
  },
  async run(action) {
    const statement = statementFor(action)
    await sql(statement.sql, statement.params)
  },
}

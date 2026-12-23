/** The data API is called from generated apps on other origins; the token is the boundary, not CORS. */
export const DATA_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
} as const

/**
 * A page being left sends its last event with `sendBeacon`, which always includes credentials, and
 * browsers refuse `*` for those. Naming the origin is no wider: the endpoint reads no cookie.
 */
export const eventCors = (req: Request) => ({
  'Access-Control-Allow-Origin': req.headers.get('origin') ?? '*',
  'Access-Control-Allow-Credentials': 'true',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  Vary: 'Origin',
})

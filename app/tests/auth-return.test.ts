import { expect, test } from 'bun:test'
import { safeReturnTo } from '../src/lib/return-to'
import { authReturn, authSearch } from '../src/lib/auth-return'
test('login preserves Pro billing choice while stripping other redirect inputs', () => {
  expect(authReturn('/pricing?plan=pro&billing=yearly&origin=https://evil.test')).toBe('/pricing?plan=pro&billing=yearly')
  expect(authReturn('/pricing?plan=pro&billing=unknown')).toBe('/pricing?plan=pro&billing=monthly')
  expect(authReturn('https://evil.test/pricing?plan=pro')).toBeUndefined()
})
test('login preserves the template remix destination and nothing else',() => {
  expect(authReturn('/templates?template=inventory')).toBe('/templates/inventory?remix=true')
  expect(authReturn('/templates/crm?remix=true')).toBe('/templates/crm?remix=true')
  expect(authReturn('/templates/nope')).toBeUndefined()
  expect(authSearch({returnTo:'/templates/crm?remix=true',error:'denied'})).toEqual({returnTo:'/templates/crm?remix=true',error:'denied'})
  for (const value of ['https://evil.test','//evil.test','/settings','/api/auth/sign-out'])
    expect(authReturn(value)).toBeUndefined()
})
test('login return URLs cannot escape the current origin',() => {
  for (const value of ['https://evil.test','//evil.test','/\\evil.test','/\nevil.test',null]) expect(safeReturnTo(value)).toBe('/home')
  expect(safeReturnTo('/projects/abc?app=1')).toBe('/projects/abc?app=1')
})
test('login leads back to a workspace invitation', () => {
  const invite = `/invite/${'aB3_-'.repeat(6)}xy`
  expect(authReturn(invite)).toBe(invite)
  expect(authReturn(`${invite}?next=https://evil.test`)).toBe(invite)
  for (const value of ['/invite/short', `${invite}/more`, `https://evil.test${invite}`]) expect(authReturn(value)).toBeUndefined()
})

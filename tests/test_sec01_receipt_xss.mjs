import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const modalPath = path.resolve('components/settings/PaymentDetailsModal.tsx')
const receiptPath = path.resolve('components/settings/PrintableReceipt.tsx')

const modalSource = fs.readFileSync(modalPath, 'utf8')
const receiptSource = fs.readFileSync(receiptPath, 'utf8')

function loadPrintableReceiptComponent() {
  const transpiled = ts.transpileModule(receiptSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText

  const mod = { exports: {} }
  const fn = new Function('require', 'module', 'exports', transpiled)
  fn(
    (specifier) => {
      if (specifier === 'react') return React
      throw new Error(`Unexpected import in PrintableReceipt.tsx: ${specifier}`)
    },
    mod,
    mod.exports
  )
  return mod.exports.PrintableReceipt
}

let passed = 0
function test(name, run) {
  run()
  passed += 1
  console.log(`PASS: ${name}`)
}

console.log('====================================================')
console.log('FILEMIND SEC-01 — RECEIPT PRINT XSS REGRESSION SUITE')
console.log('====================================================\n')

test('1. Static check: unsafe HTML/DOM sinks removed from PaymentDetailsModal and PrintableReceipt', () => {
  for (const [label, src] of [
    ['PaymentDetailsModal.tsx', modalSource],
    ['PrintableReceipt.tsx', receiptSource],
  ]) {
    assert.ok(!src.includes('document.write'), `${label} must not call document.write`)
    assert.ok(!src.includes('innerHTML'), `${label} must not use innerHTML`)
    assert.ok(!src.includes('outerHTML'), `${label} must not use outerHTML`)
    assert.ok(!src.includes('dangerouslySetInnerHTML'), `${label} must not use dangerouslySetInnerHTML`)
    assert.ok(!src.includes('window.open'), `${label} must not open an unescaped print popup`)
  }
  assert.ok(modalSource.includes('createPortal'), 'PaymentDetailsModal must mount print view via React createPortal')
  assert.ok(modalSource.includes('PrintableReceipt'), 'PaymentDetailsModal must render declarative PrintableReceipt')
  assert.ok(modalSource.includes('window.print()'), 'PaymentDetailsModal must still invoke window.print()')
  assert.ok(modalSource.includes('filemind-receipt-print-root'), 'Print root container ID must be present')
})

const PrintableReceipt = loadPrintableReceiptComponent()

test('2. XSS payload: <script>alert(1)</script> is rendered as escaped text, never as an element', () => {
  const html = renderToStaticMarkup(
    React.createElement(PrintableReceipt, {
      invoiceNumber: 'RCPT-202612-SCRIPT',
      formattedDate: '28 Dec 2026',
      formattedTime: '01:50 pm',
      userName: '<script>alert(1)</script>',
      userEmail: '<script>alert("email")</script>@example.com',
      paymentId: 'pay_test123',
      orderId: 'order_test123',
      itemName: '<script>alert("item")</script>',
      categoryLabel: 'Plan Tier Entitlement',
      amount: 249,
    })
  )

  assert.ok(!/<script\b/i.test(html), 'Rendered receipt must never contain a raw <script> tag')
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'userName payload must be HTML-escaped text')
  assert.ok(html.includes('&lt;script&gt;alert(&quot;item&quot;)&lt;/script&gt;'), 'itemName payload must be HTML-escaped text')
})

test('3. XSS payload: <img src=x onerror=alert(1)> cannot inject an element or handler', () => {
  const html = renderToStaticMarkup(
    React.createElement(PrintableReceipt, {
      invoiceNumber: 'RCPT-202612-IMGXSS',
      formattedDate: '28 Dec 2026',
      formattedTime: '01:50 pm',
      userName: '<img src=x onerror=alert(1)>',
      userEmail: 'user@example.com',
      paymentId: '<img src=x onerror=alert(2)>',
      orderId: '<img src=x onerror=alert(3)>',
      itemName: 'Pro Intelligence Subscription',
      categoryLabel: 'Plan Tier Entitlement',
      amount: 249,
    })
  )

  assert.ok(!/<img\b/i.test(html), 'Rendered receipt must never contain an injected <img> tag')
  assert.ok(!/<[^>]*\sonerror=/i.test(html), 'Rendered receipt must never contain an HTML tag with an onerror attribute')
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'userName img payload must remain escaped text')
  assert.ok(html.includes('&lt;img src=x onerror=alert(2)&gt;'), 'paymentId img payload must remain escaped text')
  assert.ok(html.includes('&lt;img src=x onerror=alert(3)&gt;'), 'orderId img payload must remain escaped text')
})

test('4. XSS payload: HTML attribute breakout quotes cannot break out of text nodes', () => {
  const html = renderToStaticMarkup(
    React.createElement(PrintableReceipt, {
      invoiceNumber: 'RCPT-"><div onclick="alert(1)">',
      formattedDate: '28 Dec 2026',
      formattedTime: '01:50 pm',
      userName: '" onclick="alert(1)" data-evil=\'x\'',
      userEmail: 'attacker"@example.com',
      paymentId: 'pay_123"><svg onload=alert(1)>',
      orderId: 'order_456" autofocus onfocus="alert(2)',
      itemName: 'Pack " onload="alert(3)',
      categoryLabel: 'Vault Storage Capacity',
      amount: 49,
    })
  )

  assert.ok(!/<svg\b/i.test(html), 'Rendered receipt must never contain an injected <svg> tag')
  assert.ok(!/<[^>]*\sonclick=/i.test(html), 'Rendered receipt must never contain an HTML tag with an onclick attribute')
  assert.ok(!/<[^>]*\sonload=/i.test(html), 'Rendered receipt must never contain an HTML tag with an onload attribute')
  assert.ok(!/<[^>]*\sonfocus=/i.test(html), 'Rendered receipt must never contain an HTML tag with an onfocus attribute')
  assert.ok(html.includes('&quot; onclick=&quot;alert(1)&quot;'), 'Quotes must be escaped as &quot;')
  assert.ok(html.includes('&#x27;x&#x27;'), 'Single quotes must be escaped')
  assert.ok(html.includes('pay_123&quot;&gt;&lt;svg onload=alert(1)&gt;'), 'Malicious paymentId must be escaped text')
})

test('5. Normal receipt rendering preserves complete layout, branding, and values', () => {
  const html = renderToStaticMarkup(
    React.createElement(PrintableReceipt, {
      invoiceNumber: 'RCPT-202612-XC8GTV',
      formattedDate: '20 Nov 2026',
      formattedTime: '05:30 pm',
      userName: 'Jitendar Swami',
      userEmail: 'customer@example.com',
      paymentId: 'pay_U2WI1jwVXc8gTv',
      orderId: 'order_TEST999',
      itemName: 'Additional 1 GB Storage Pack',
      categoryLabel: 'Vault Storage Capacity',
      amount: 49,
    })
  )

  assert.ok(html.includes('id="filemind-printable-receipt"'), 'Receipt root id preserved')
  assert.ok(html.includes('FILEMIND'), 'Brand title preserved')
  assert.ok(html.includes('www.filemindhub.xyz'), 'Domain preserved')
  assert.ok(html.includes('Payment Paid &amp; Verified'), 'Status badge preserved')
  assert.ok(html.includes('RCPT-202612-XC8GTV'), 'Invoice reference preserved')
  assert.ok(html.includes('Jitendar Swami'), 'Customer name preserved')
  assert.ok(html.includes('customer@example.com'), 'Customer email preserved')
  assert.ok(html.includes('pay_U2WI1jwVXc8gTv'), 'Payment ID preserved')
  assert.ok(html.includes('order_TEST999'), 'Order ID preserved')
  assert.ok(html.includes('Additional 1 GB Storage Pack'), 'Item name preserved')
  assert.ok(html.includes('Vault Storage Capacity'), 'Category label preserved')
  assert.ok(html.includes('₹49.00'), 'Amount preserved')
  assert.ok(html.includes('Total Paid'), 'Total Paid row preserved')
  assert.ok(html.includes('Razorpay Secure Gateway'), 'Gateway footer preserved')
})

test('6. Missing optional fields fall back safely without undefined/null text', () => {
  const html = renderToStaticMarkup(
    React.createElement(PrintableReceipt, {
      invoiceNumber: 'RCPT-202612-TX',
      formattedDate: '28 Dec 2026',
      formattedTime: '01:50 pm',
      itemName: 'Pro Intelligence Subscription',
      categoryLabel: 'Plan Tier Entitlement',
      amount: 249,
    })
  )

  assert.ok(html.includes('FileMind User'), 'Default customer name rendered')
  assert.ok(html.includes('N/A'), 'Default N/A rendered for missing fields')
  assert.ok(!html.includes('undefined'), 'No literal undefined text rendered')
})

console.log(`\nSummary: ${passed} / 6 passed`)

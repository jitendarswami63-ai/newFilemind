import React from 'react'

export interface PrintableReceiptProps {
  invoiceNumber: string
  formattedDate: string
  formattedTime: string
  userName?: string
  userEmail?: string
  paymentId?: string
  orderId?: string
  itemName: string
  categoryLabel: string
  amount: number
}

export function PrintableReceipt({
  invoiceNumber,
  formattedDate,
  formattedTime,
  userName,
  userEmail,
  paymentId,
  orderId,
  itemName,
  categoryLabel,
  amount,
}: PrintableReceiptProps) {
  return (
    <div
      id="filemind-printable-receipt"
      style={{
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        padding: '40px',
        color: '#292720',
        background: '#ffffff',
        margin: 0,
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          borderBottom: '2px solid #E5DED1',
          paddingBottom: '20px',
          marginBottom: '24px',
        }}
      >
        <div>
          <div
            style={{
              fontSize: '24px',
              fontWeight: 800,
              color: '#9C7D47',
              letterSpacing: '-0.5px',
            }}
          >
            FILEMIND
          </div>
          <div style={{ fontSize: '12px', color: '#777064', marginTop: '4px' }}>
            AI-Powered Document &amp; File Management Platform
          </div>
          <div style={{ fontSize: '12px', color: '#777064', marginTop: '6px' }}>
            www.filemindhub.xyz
          </div>
        </div>
        <div style={{ textAlign: 'right' }}>
          <div
            style={{
              display: 'inline-block',
              padding: '4px 12px',
              background: '#EBF7EE',
              color: '#1E7E34',
              border: '1px solid #C3E6CB',
              borderRadius: '9999px',
              fontSize: '11px',
              fontWeight: 700,
              textTransform: 'uppercase',
            }}
          >
            Payment Paid &amp; Verified
          </div>
          <div
            style={{
              fontSize: '12px',
              color: '#777064',
              marginTop: '6px',
              fontWeight: 600,
            }}
          >
            Receipt Ref: {invoiceNumber}
          </div>
          <div style={{ fontSize: '11px', color: '#777064', marginTop: '2px' }}>
            Date: {formattedDate} {formattedTime}
          </div>
        </div>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: '16px',
          margin: '24px 0',
        }}
      >
        <div
          style={{
            background: '#FAF5EC',
            border: '1px solid #E5DED1',
            borderRadius: '8px',
            padding: '12px 14px',
          }}
        >
          <div
            style={{
              fontSize: '11px',
              color: '#777064',
              fontWeight: 600,
              textTransform: 'uppercase',
              marginBottom: '4px',
            }}
          >
            Billed To
          </div>
          <div style={{ fontWeight: 700, color: '#292720', wordBreak: 'break-word' }}>
            {userName || 'FileMind User'}
          </div>
          <div style={{ fontSize: '12px', color: '#777064', wordBreak: 'break-all' }}>
            {userEmail || 'N/A'}
          </div>
        </div>

        <div
          style={{
            background: '#FAF5EC',
            border: '1px solid #E5DED1',
            borderRadius: '8px',
            padding: '12px 14px',
          }}
        >
          <div
            style={{
              fontSize: '11px',
              color: '#777064',
              fontWeight: 600,
              textTransform: 'uppercase',
              marginBottom: '4px',
            }}
          >
            Payment Processing
          </div>
          <div style={{ fontWeight: 700, color: '#292720' }}>
            Razorpay Secure Gateway
          </div>
          <div style={{ fontSize: '12px', color: '#777064' }}>
            256-bit SSL Encrypted • PCI-DSS Level 1
          </div>
        </div>

        <div
          style={{
            background: '#FAF5EC',
            border: '1px solid #E5DED1',
            borderRadius: '8px',
            padding: '12px 14px',
          }}
        >
          <div
            style={{
              fontSize: '11px',
              color: '#777064',
              fontWeight: 600,
              textTransform: 'uppercase',
              marginBottom: '4px',
            }}
          >
            Payment ID
          </div>
          <div
            style={{
              fontSize: '13px',
              fontWeight: 700,
              color: '#292720',
              fontFamily: 'monospace',
              wordBreak: 'break-all',
            }}
          >
            {paymentId || 'N/A'}
          </div>
        </div>

        <div
          style={{
            background: '#FAF5EC',
            border: '1px solid #E5DED1',
            borderRadius: '8px',
            padding: '12px 14px',
          }}
        >
          <div
            style={{
              fontSize: '11px',
              color: '#777064',
              fontWeight: 600,
              textTransform: 'uppercase',
              marginBottom: '4px',
            }}
          >
            Order Reference
          </div>
          <div
            style={{
              fontSize: '13px',
              fontWeight: 700,
              color: '#292720',
              fontFamily: 'monospace',
              wordBreak: 'break-all',
            }}
          >
            {orderId || 'N/A'}
          </div>
        </div>
      </div>

      <table
        style={{
          width: '100%',
          borderCollapse: 'collapse',
          marginTop: '24px',
        }}
      >
        <thead>
          <tr>
            <th
              style={{
                textAlign: 'left',
                padding: '10px',
                borderBottom: '1px solid #E5DED1',
                fontSize: '11px',
                color: '#777064',
                textTransform: 'uppercase',
              }}
            >
              Item Description
            </th>
            <th
              style={{
                textAlign: 'left',
                padding: '10px',
                borderBottom: '1px solid #E5DED1',
                fontSize: '11px',
                color: '#777064',
                textTransform: 'uppercase',
              }}
            >
              Category
            </th>
            <th
              style={{
                textAlign: 'right',
                padding: '10px',
                borderBottom: '1px solid #E5DED1',
                fontSize: '11px',
                color: '#777064',
                textTransform: 'uppercase',
              }}
            >
              Amount
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td
              style={{
                padding: '12px 10px',
                borderBottom: '1px solid #FAF5EC',
                fontSize: '13px',
                fontWeight: 600,
              }}
            >
              {itemName}
            </td>
            <td
              style={{
                padding: '12px 10px',
                borderBottom: '1px solid #FAF5EC',
                fontSize: '13px',
              }}
            >
              {categoryLabel}
            </td>
            <td
              style={{
                padding: '12px 10px',
                borderBottom: '1px solid #FAF5EC',
                fontSize: '13px',
                textAlign: 'right',
                fontWeight: 700,
              }}
            >
              ₹{amount.toFixed(2)}
            </td>
          </tr>
          <tr
            style={{
              fontSize: '15px',
              fontWeight: 800,
              borderTop: '2px solid #292720',
            }}
          >
            <td style={{ padding: '12px 10px' }}>Total Paid</td>
            <td style={{ padding: '12px 10px' }}>Verified Settlement</td>
            <td
              style={{
                padding: '12px 10px',
                textAlign: 'right',
                color: '#9C7D47',
              }}
            >
              ₹{amount.toFixed(2)}
            </td>
          </tr>
        </tbody>
      </table>

      <div
        style={{
          marginTop: '40px',
          borderTop: '1px solid #E5DED1',
          paddingTop: '16px',
          fontSize: '11px',
          color: '#777064',
          textAlign: 'center',
        }}
      >
        Thank you for choosing FileMind. This is a computer-generated payment receipt for your records.
      </div>
    </div>
  )
}
